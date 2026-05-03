// Tests for verifyStandardWebhook — see docs/ailedger-test-plan.md §T2.
// Surface: proxy/src/index.ts:568-590 (private function), exercised here via
// the POST /auth/signup-hook route which calls it on every request.
//
// Uses unit-style worker.fetch() (not SELF.fetch) so we can pass a custom env
// containing the deterministic test secret — mutating the env exported from
// `cloudflare:test` does not propagate to SELF's runtime.
//
// 401 ⇒ verifier returned false. 200 with {ok:true} ⇒ verifier returned true
// (handler then short-circuits because the body has no email).
import {
	env,
	createExecutionContext,
	waitOnExecutionContext,
} from "cloudflare:test";
import { describe, it, expect } from "vitest";
import worker, { type Env } from "../src";

// ─── Fixed test secret (deterministic — tests must not depend on env) ──────
// 32 bytes of "k" base64-encoded; format matches how prod stores it.
const SECRET_B64 = btoa("k".repeat(32));
const TEST_SECRET = `v1,whsec_${SECRET_B64}`;

// Cast away the ProvidedEnv ↔ Env mismatch (`@cloudflare/vitest-pool-workers`
// types don't fully narrow ProvidedEnv); same shape as test/index.spec.ts
// already relies on at runtime.
function envWith(secret: string): Env {
	return { ...(env as unknown as Env), SUPABASE_HOOK_SECRET: secret };
}

// ─── Helpers ────────────────────────────────────────────────────────────────

function bytesToBase64(bytes: Uint8Array): string {
	let s = "";
	for (const b of bytes) s += String.fromCharCode(b);
	return btoa(s);
}

async function signStandardWebhook(
	secret: string,
	msgId: string,
	msgTimestamp: string,
	body: string,
): Promise<string> {
	const base64Secret = secret.replace(/^v1,whsec_/, "");
	const secretBytes = Uint8Array.from(atob(base64Secret), (c) =>
		c.charCodeAt(0),
	);
	const key = await crypto.subtle.importKey(
		"raw",
		secretBytes,
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"],
	);
	const sig = await crypto.subtle.sign(
		"HMAC",
		key,
		new TextEncoder().encode(`${msgId}.${msgTimestamp}.${body}`),
	);
	return "v1," + bytesToBase64(new Uint8Array(sig));
}

interface BuildOpts {
	body?: string;
	msgId?: string;
	msgTimestamp?: string;
	signatureHeader?: string;
	omit?: ("webhook-id" | "webhook-timestamp" | "webhook-signature")[];
	envSecret?: string; // override env.SUPABASE_HOOK_SECRET for this call
}

async function callSignupHook(opts: BuildOpts = {}): Promise<Response> {
	const body = opts.body ?? JSON.stringify({ user: {} });
	const msgId = opts.msgId ?? "msg_2abc123";
	const msgTimestamp =
		opts.msgTimestamp ?? Math.floor(Date.now() / 1000).toString();

	const headers: Record<string, string> = {
		"content-type": "application/json",
		"webhook-id": msgId,
		"webhook-timestamp": msgTimestamp,
		"webhook-signature":
			opts.signatureHeader ??
			(await signStandardWebhook(TEST_SECRET, msgId, msgTimestamp, body)),
	};
	for (const h of opts.omit ?? []) delete headers[h];

	const request = new Request<unknown, IncomingRequestCfProperties>(
		"http://example.com/auth/signup-hook",
		{ method: "POST", headers, body },
	);
	const ctx = createExecutionContext();
	const response = await worker.fetch(
		request,
		envWith(opts.envSecret ?? TEST_SECRET),
		ctx,
	);
	await waitOnExecutionContext(ctx);
	return response;
}

// ─── Suite ──────────────────────────────────────────────────────────────────

describe("verifyStandardWebhook (via POST /auth/signup-hook)", () => {
	it("accepts a valid single signature -> returns true", async () => {
		const res = await callSignupHook();
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ ok: true });
	});

	it("accepts a valid signature among multiple space-separated -> true", async () => {
		const body = JSON.stringify({ user: {} });
		const msgId = "msg_multi";
		const msgTimestamp = Math.floor(Date.now() / 1000).toString();
		const validSig = await signStandardWebhook(
			TEST_SECRET,
			msgId,
			msgTimestamp,
			body,
		);
		// Two bogus sigs flanking the valid one.
		const signatureHeader = `v1,AAAA ${validSig} v1,BBBB`;
		const res = await callSignupHook({
			body,
			msgId,
			msgTimestamp,
			signatureHeader,
		});
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ ok: true });
	});

	it("rejects tampered body -> false", async () => {
		const body = JSON.stringify({ user: { email: "a@b.com" } });
		const msgId = "msg_tamper";
		const msgTimestamp = Math.floor(Date.now() / 1000).toString();
		const sig = await signStandardWebhook(
			TEST_SECRET,
			msgId,
			msgTimestamp,
			body,
		);
		// Send a different body with the signature for the original body.
		const tamperedBody = JSON.stringify({ user: { email: "evil@b.com" } });
		const request = new Request<unknown, IncomingRequestCfProperties>(
			"http://example.com/auth/signup-hook",
			{
				method: "POST",
				headers: {
					"content-type": "application/json",
					"webhook-id": msgId,
					"webhook-timestamp": msgTimestamp,
					"webhook-signature": sig,
				},
				body: tamperedBody,
			},
		);
		const ctx = createExecutionContext();
		const res = await worker.fetch(request, envWith(TEST_SECRET), ctx);
		await waitOnExecutionContext(ctx);
		expect(res.status).toBe(401);
	});

	it("rejects missing webhook-id -> false", async () => {
		const res = await callSignupHook({ omit: ["webhook-id"] });
		expect(res.status).toBe(401);
	});

	it("rejects missing webhook-timestamp -> false", async () => {
		const res = await callSignupHook({ omit: ["webhook-timestamp"] });
		expect(res.status).toBe(401);
	});

	it("rejects missing webhook-signature -> false", async () => {
		const res = await callSignupHook({ omit: ["webhook-signature"] });
		expect(res.status).toBe(401);
	});

	it("rejects malformed base64 secret -> false (catch branch)", async () => {
		// atob() throws on '!' chars -> verifier hits its `catch` and returns false.
		const res = await callSignupHook({
			envSecret: "v1,whsec_!!!not-valid-base64!!!",
			signatureHeader: "v1,AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
		});
		expect(res.status).toBe(401);
	});

	// Latent-bug-discovery test (T2 plan): replay protection is missing today.
	// `verifyStandardWebhook` does not check `webhook-timestamp` freshness, so a
	// signature captured weeks ago still verifies. Marked `.fails` so the suite
	// stays green; once the freshness check lands the assertion will pass and
	// this annotation must be removed (which is the signal the fix worked).
	it.fails(
		"rejects replay of an old timestamp (LATENT BUG: no freshness check)",
		async () => {
			const body = JSON.stringify({ user: {} });
			const msgId = "msg_replay";
			// 1 hour in the past — well outside any reasonable freshness window.
			const oldTs = (Math.floor(Date.now() / 1000) - 3600).toString();
			const sig = await signStandardWebhook(TEST_SECRET, msgId, oldTs, body);
			const res = await callSignupHook({
				body,
				msgId,
				msgTimestamp: oldTs,
				signatureHeader: sig,
			});
			expect(res.status).toBe(401);
		},
	);
});
