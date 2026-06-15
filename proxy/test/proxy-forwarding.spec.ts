// End-to-end proxy forwarding tests — covers docs/ailedger-test-plan.md §T5.
//
// Exercises the `/proxy/<provider>/<path>` hot path of the worker:
//   key auth → usage-limit gate → header filtering → path normalization →
//   upstream forward → async (ctx.waitUntil) audit log.
//
// Per the §T5 OUTPUT POLICY, every outbound `fetch()` is stubbed via the
// vitest-pool-workers `fetchMock` (an undici MockAgent): the OpenAI upstream
// and all Supabase REST calls. No real Postgres is required here — the
// tamper-evident chain against a live DB is covered by T3/T4.

import { env, createExecutionContext, waitOnExecutionContext, fetchMock } from 'cloudflare:test';
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import worker, { sha256jcs } from '../src';

const SUPABASE_ORIGIN = 'https://supabase-test.local'; // matches vitest.config.mts SUPABASE_URL
const OPENAI_ORIGIN = 'https://api.openai.com';
const CUSTOMER_ID = 'c0ffee00-0000-4000-8000-000000000001';
const SYSTEM_ID = 'sys-001';
const API_KEY = 'agl_sk_live_abc123';

beforeAll(() => {
	// Mock all outbound fetches; throw on anything not explicitly intercepted so
	// an accidental real network call (e.g. a forward that should've been gated)
	// fails the test loudly instead of silently escaping.
	fetchMock.activate();
	fetchMock.disableNetConnect();
});

// fetchMock only resets per test *file*, so clear interceptors between tests —
// otherwise a persisted interceptor from an earlier test (e.g. the 429 cap)
// would shadow a later test's stub for the same path. `cleanMocks` exists on the
// underlying MockPool but isn't on the public `Interceptable` type.
function resetMocks(origin: string) {
	(fetchMock.get(origin) as unknown as { cleanMocks(): void }).cleanMocks();
}
beforeEach(() => {
	resetMocks(SUPABASE_ORIGIN);
	resetMocks(OPENAI_ORIGIN);
});

// ─── Helpers ────────────────────────────────────────────────────────────────

/** Normalize undici reply-callback headers (object or [k,v,...] array) to a
 *  lowercase-keyed map for case-insensitive assertions. */
function lowerHeaders(headers: unknown): Record<string, string> {
	const out: Record<string, string> = {};
	if (!headers) return out;
	if (Array.isArray(headers)) {
		for (let i = 0; i < headers.length; i += 2) {
			out[String(headers[i]).toLowerCase()] = String(headers[i + 1]);
		}
	} else if (typeof headers === 'object') {
		for (const [k, v] of Object.entries(headers as Record<string, unknown>)) {
			out[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : String(v);
		}
	}
	return out;
}

interface SupabaseCapture {
	logFired: boolean;
	logBody: any;
	logHeaders: Record<string, string>;
}

/** Stub every Supabase REST call the proxy hot path makes:
 *  api_keys lookup + last_used_at PATCH, subscription lookup, monthly-count
 *  read, and the inference_logs insert. Returns a capture of the audit insert. */
function mockSupabaseInfra({ subscriptions = [] as unknown[], inferenceCount = 0 } = {}): SupabaseCapture {
	const pool = fetchMock.get(SUPABASE_ORIGIN);
	const capture: SupabaseCapture = { logFired: false, logBody: undefined, logHeaders: {} };

	// resolveApiKey: key_hash → customer_id/system_id
	pool
		.intercept({ path: /^\/rest\/v1\/api_keys/, method: 'GET' })
		.reply(200, [{ customer_id: CUSTOMER_ID, system_id: SYSTEM_ID }])
		.persist();
	// resolveApiKey: fire-and-forget last_used_at PATCH (dispatched via waitUntil)
	pool
		.intercept({ path: /^\/rest\/v1\/api_keys/, method: 'PATCH' })
		.reply(204, '')
		.persist();
	// checkUsageLimit: subscription lookup
	pool
		.intercept({ path: /^\/rest\/v1\/subscriptions/, method: 'GET' })
		.reply(200, subscriptions)
		.persist();
	// checkUsageLimit: free-tier monthly count — worker reads the content-range
	// header total, not the body.
	pool
		.intercept({ path: /^\/rest\/v1\/inference_logs/, method: 'GET' })
		.reply(200, '[]', { headers: { 'content-range': `0-0/${inferenceCount}` } })
		.persist();
	// logInference: the audit row insert
	pool
		.intercept({ path: /^\/rest\/v1\/inference_logs/, method: 'POST' })
		.reply(201, (opts) => {
			capture.logFired = true;
			capture.logHeaders = lowerHeaders(opts.headers);
			capture.logBody = typeof opts.body === 'string' ? JSON.parse(opts.body) : opts.body;
			return '';
		})
		.persist();

	return capture;
}

interface UpstreamCapture {
	called: boolean;
	method: string;
	path: string;
	headers: Record<string, string>;
	body: string;
}

/** Stub the OpenAI upstream (any POST under /v1/...) and capture the forwarded
 *  request. Returns the capture plus the exact response body bytes the worker
 *  will receive (for output-hash assertions). */
function mockOpenAiUpstream(responseObj: Record<string, unknown> = { id: 'chatcmpl-test', object: 'chat.completion' }) {
	const pool = fetchMock.get(OPENAI_ORIGIN);
	const capture: UpstreamCapture = { called: false, method: '', path: '', headers: {}, body: '' };
	const responseBody = JSON.stringify(responseObj);

	pool
		.intercept({ path: /^\/v1\//, method: 'POST' })
		.reply(
			200,
			(opts) => {
				capture.called = true;
				capture.method = String(opts.method);
				capture.path = String(opts.path);
				capture.headers = lowerHeaders(opts.headers);
				capture.body = typeof opts.body === 'string' ? opts.body : '';
				return responseBody;
			},
			{ headers: { 'content-type': 'application/json' } },
		)
		.persist();

	return { capture, responseBody };
}

function proxyRequest(
	path: string,
	{ method = 'POST', headers = {}, body }: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Request {
	return new Request<unknown, IncomingRequestCfProperties>(`http://proxy.ailedger.dev${path}`, { method, headers, body });
}

/** Encode a string to a standalone ArrayBuffer (TextEncoder's `.buffer` is the
 *  wider ArrayBufferLike, which sha256jcs's ArrayBuffer param rejects). */
function utf8(s: string): ArrayBuffer {
	const bytes = new TextEncoder().encode(s);
	return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

const JSON_KEY_HEADERS = { 'x-ailedger-key': API_KEY, 'content-type': 'application/json' };

// ─── §T5 ────────────────────────────────────────────────────────────────────

describe('T5 proxy forwarding', () => {
	it('forwards a valid x-ailedger-key request upstream, preserving method and body', async () => {
		mockSupabaseInfra();
		const { capture } = mockOpenAiUpstream();
		const reqBody = JSON.stringify({ model: 'gpt-4o', messages: [{ role: 'user', content: 'hi' }] });

		const request = proxyRequest('/proxy/openai/chat/completions', {
			method: 'POST',
			headers: { ...JSON_KEY_HEADERS, authorization: 'Bearer sk-real-openai' },
			body: reqBody,
		});
		const ctx = createExecutionContext();
		const res = await worker.fetch(request, env, ctx);
		await waitOnExecutionContext(ctx);

		expect(res.status).toBe(200);
		expect(capture.called).toBe(true);
		expect(capture.method).toBe('POST');
		expect(JSON.parse(capture.body)).toEqual(JSON.parse(reqBody));
		// The customer's real upstream credential is forwarded untouched.
		expect(capture.headers['authorization']).toBe('Bearer sk-real-openai');
	});

	it('filterHeaders strips x-ailedger-key, cf-*, user-agent and every x-stainless-* header', async () => {
		mockSupabaseInfra();
		const { capture } = mockOpenAiUpstream();

		const request = proxyRequest('/proxy/openai/chat/completions', {
			headers: {
				...JSON_KEY_HEADERS,
				authorization: 'Bearer sk-real-openai',
				'cf-connecting-ip': '1.2.3.4',
				'cf-ray': '8abc-DFW',
				'x-forwarded-for': '5.6.7.8',
				'user-agent': 'OpenAI/Python 1.99',
				'x-stainless-lang': 'python',
				'x-stainless-package-version': '1.2.3',
				'x-stainless-runtime': 'cpython',
				'x-stainless-os': 'Linux',
				'x-stainless-arch': 'x64',
			},
			body: JSON.stringify({ model: 'gpt-4o' }),
		});
		const ctx = createExecutionContext();
		await worker.fetch(request, env, ctx);
		await waitOnExecutionContext(ctx);

		const h = capture.headers;
		expect(capture.called).toBe(true);

		// Auth + SDK telemetry must never reach the upstream.
		expect(h['x-ailedger-key']).toBeUndefined();
		expect(h['cf-connecting-ip']).toBeUndefined();
		expect(h['cf-ray']).toBeUndefined();
		for (const k of Object.keys(h)) {
			expect(k.startsWith('x-stainless-')).toBe(false);
		}
		// x-forwarded-for / user-agent may be re-populated by the runtime on the
		// outbound hop; the contract is that OUR injected values don't leak.
		expect(h['x-forwarded-for']).not.toBe('5.6.7.8');
		expect(h['user-agent']).not.toBe('OpenAI/Python 1.99');

		// Non-listed headers pass through untouched.
		expect(h['authorization']).toBe('Bearer sk-real-openai');
		expect(h['content-type']).toContain('application/json');
	});

	it('normalizes the OpenAI path by adding /v1 when the SDK omits it', async () => {
		mockSupabaseInfra();
		const { capture } = mockOpenAiUpstream();

		const request = proxyRequest('/proxy/openai/chat/completions?stream=false', {
			headers: JSON_KEY_HEADERS,
			body: JSON.stringify({ model: 'gpt-4o' }),
		});
		const ctx = createExecutionContext();
		await worker.fetch(request, env, ctx);
		await waitOnExecutionContext(ctx);

		// /v1 prepended; query string preserved.
		expect(capture.path).toBe('/v1/chat/completions?stream=false');
	});

	it('does not double the /v1 prefix when the caller already includes it', async () => {
		mockSupabaseInfra();
		const { capture } = mockOpenAiUpstream();

		const request = proxyRequest('/proxy/openai/v1/chat/completions', {
			headers: JSON_KEY_HEADERS,
			body: JSON.stringify({ model: 'gpt-4o' }),
		});
		const ctx = createExecutionContext();
		await worker.fetch(request, env, ctx);
		await waitOnExecutionContext(ctx);

		expect(capture.path).toBe('/v1/chat/completions');
	});

	it('returns 429 (and does not forward upstream) when the monthly limit is reached', async () => {
		// Free tier, no active subscription, and the month's count is at the cap.
		// Deliberately no upstream mock: a forward would hit disableNetConnect and fail.
		mockSupabaseInfra({ subscriptions: [], inferenceCount: 10_000 });

		const request = proxyRequest('/proxy/openai/chat/completions', {
			headers: JSON_KEY_HEADERS,
			body: JSON.stringify({ model: 'gpt-4o' }),
		});
		const ctx = createExecutionContext();
		const res = await worker.fetch(request, env, ctx);
		await waitOnExecutionContext(ctx);

		expect(res.status).toBe(429);
		const json = (await res.json()) as { error: string };
		expect(json.error).toMatch(/limit reached/i);
	});

	it('dispatches the audit log via ctx.waitUntil (non-blocking write)', async () => {
		const capture = mockSupabaseInfra();
		mockOpenAiUpstream();

		const ctx = createExecutionContext();
		const waitUntilSpy = vi.spyOn(ctx, 'waitUntil');
		const request = proxyRequest('/proxy/openai/chat/completions', {
			headers: JSON_KEY_HEADERS,
			body: JSON.stringify({ model: 'gpt-4o' }),
		});
		const res = await worker.fetch(request, env, ctx);

		// Response returns before the audit write is awaited.
		expect(res.status).toBe(200);
		expect(waitUntilSpy).toHaveBeenCalled();

		// Draining waitUntil lets the logInference promise resolve → audit POST fires.
		await waitOnExecutionContext(ctx);
		expect(capture.logFired).toBe(true);
	});

	it('writes an inference_logs entry with computed input_hash and output_hash', async () => {
		const capture = mockSupabaseInfra();
		const upstreamResponse = { id: 'chatcmpl-xyz', choices: [{ message: { role: 'assistant', content: 'hello' } }] };
		const { responseBody } = mockOpenAiUpstream(upstreamResponse);
		const reqBodyStr = JSON.stringify({ model: 'gpt-4o', messages: [{ role: 'user', content: 'hi' }] });

		const request = proxyRequest('/proxy/openai/chat/completions', {
			headers: JSON_KEY_HEADERS,
			body: reqBodyStr,
		});
		const ctx = createExecutionContext();
		const res = await worker.fetch(request, env, ctx);
		await waitOnExecutionContext(ctx);

		expect(res.status).toBe(200);
		expect(capture.logFired).toBe(true);

		const entry = capture.logBody;
		const expectedInput = await sha256jcs(utf8(reqBodyStr), 'application/json');
		const expectedOutput = await sha256jcs(utf8(responseBody), 'application/json');

		expect(entry.input_hash).not.toBeNull();
		expect(entry.output_hash).not.toBeNull();
		expect(entry.input_hash).toBe(expectedInput);
		expect(entry.output_hash).toBe(expectedOutput);

		// Surrounding row fields the worker is responsible for.
		expect(entry.customer_id).toBe(CUSTOMER_ID);
		expect(entry.system_id).toBe(SYSTEM_ID);
		expect(entry.provider).toBe('openai');
		expect(entry.model_name).toBe('gpt-4o');
		expect(entry.method).toBe('POST');
		expect(entry.status_code).toBe(200);

		// chain_prev_hash is populated server-side by the BEFORE INSERT trigger
		// (migrations tamper-evident chain) under a per-customer advisory lock —
		// NOT by the worker, which intentionally omits it so the DB can serialize
		// chain links without racing concurrent inserts. The non-null chain_prev_hash
		// guarantee is verified against real Postgres in T3/T4; here we assert the
		// worker does not pre-empt the trigger.
		expect(entry.chain_prev_hash).toBeUndefined();
	});
});
