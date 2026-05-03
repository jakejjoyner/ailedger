# Elegance Review

## Summary

`proxy/src/index.ts` is a 778-line single-file Cloudflare Worker that mixes
five unrelated responsibilities behind one `fetch` handler: AI-provider proxy
(audit log + usage gate), Stripe checkout/portal/webhook endpoints, and a
Supabase signup hook. The audit-pipeline core (key resolution → upstream
fetch → hash + log via `waitUntil`) is genuinely well factored — the
intent reads clearly, the JCS canonical-hashing module is well-commented, and
the use of `ctx.waitUntil` for write paths is correct. The surrounding
billing/auth code, however, is held together by copy-paste rather than
composition. Six near-identical Supabase REST calls, two HMAC-SHA-256
verifiers, two JWT-bearer validation blocks, and three Stripe-event metadata
plucks all repeat their plumbing inline. None of it is broken; all of it is
the kind of duplication that mutates inconsistently as the system grows.

The most consequential design issue is **identifier confusion**: the variable
`customerId` is sourced from `api_keys.customer_id` but used as a
`supabase_user_id` against the `subscriptions` table. They appear to be the
same value today, but the names disagree, and a future schema split would
silently break billing. This is the one finding worth fixing before the next
billing-table change lands.

## Critical Issues

(None — nothing here blocks merge on correctness grounds.)

## Major Issues

### `customerId` vs `supabase_user_id` are treated as interchangeable but named differently — `proxy/src/index.ts:547`, `:641`, `:666`

`resolveApiKey` returns `customerId: rows[0].customer_id` (field from the
`api_keys` table). That value is then passed unchanged to:

- `checkUsageLimit`, which queries `subscriptions?supabase_user_id=eq.${customerId}` (line 641)
- `logInference`, which writes it to `inference_logs.customer_id` (line 747)
- `inference_logs?customer_id=eq.${customerId}` for the free-tier count (line 666)

So one variable is simultaneously the `customer_id` column on two tables and
the `supabase_user_id` column on a third. They evidently hold the same value
today, but the naming asserts otherwise. A reader cannot tell from this file
whether `api_keys.customer_id` is canonically a Supabase user UUID or
something the writer hopes is one.

**Impact:** If `subscriptions.supabase_user_id` ever diverges from
`api_keys.customer_id` (e.g., service accounts, org-level keys, or a
`customers` table inserted between the two), `checkUsageLimit` will silently
return "no active sub" for paying customers and rate-limit them. This is the
exact kind of bug that ships, sits dormant, and gets discovered only when an
enterprise customer hits the cap.

**Suggested fix:** Either (a) rename `customerId` to `supabaseUserId`
throughout the file if that is the actual semantics, and add a schema
comment that `api_keys.customer_id` *is* `auth.users.id`; or (b) make
`resolveApiKey` return both fields explicitly and have callers pick the one
they need. The cost is a 30-line rename; the benefit is closing a category
of future bug.

### The `fetch` handler is a router, a proxy, and an auth gate in one function — `proxy/src/index.ts:39-169`

Lines 39-169 do six conceptually distinct things in linear flow: health
check, four URL-prefix dispatches, regex-based provider extraction, header
auth, usage limiting, header rewriting, upstream fetch, response cloning,
and async logging. The non-proxy branches each early-return into a separate
function; the proxy branch is inlined. The asymmetry obscures the structure:
on first read it looks like one giant proxy, and the billing routes feel
like edge cases bolted on.

**Suggested fix:** Pull the proxy body into `handleProxy(request, env, ctx,
providerKey, upstreamPath)` so `fetch` becomes a flat router that does
nothing but dispatch. The existing extracted handlers (`handleStripeWebhook`,
etc.) already establish the pattern; the proxy path is the holdout.

### Six Supabase REST calls duplicate identical header plumbing — `proxy/src/index.ts:198-203`, `:266-271`, `:278-287`, `:417-425`, `:531-540`, `:552-562`, `:640-649`, `:665-677`, `:762-771`

Every Supabase REST call repeats some subset of:

```
apikey: env.SUPABASE_SERVICE_KEY,
Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}`,
'Accept-Profile': 'ledger',           // for reads
'Content-Profile': 'ledger',          // for writes
'Content-Type': 'application/json',
Prefer: 'return=minimal',             // varies
```

That's eight call sites, each independently maintained. When the schema
moves out of the `ledger` profile, or when service-key auth gets rotated to
a row-level scheme, every site has to be edited in lockstep. The
`Authorization: Bearer ${SERVICE_KEY}` pattern in particular is suspicious —
PostgREST accepts the service key as `apikey` alone; the Bearer form is
redundant on most calls and may be there only by ritual.

**Suggested fix:** A small helper, e.g.
`supabaseFetch(env, path, { method, body, profile, prefer })`, would
collapse all eight sites into one-liners and make the schema profile
explicit per call. This is the highest-leverage refactor in the file.

### Stripe-event metadata extraction repeats three times — `proxy/src/index.ts:378-406`

`processStripeEvent` has three branches (`checkout.session.completed`,
`customer.subscription.updated`, `customer.subscription.deleted`) that all
do the same plucking dance — `customer`, `subscription` id, `metadata`,
`supabase_user_id`, `plan` — with subtle variation (some use
`data['subscription']`, others `data['id']`). The pattern is begging for:

```ts
const { customerId, subscriptionId, supabaseUserId, plan } =
  extractSubscriptionFields(data, type);
```

**Suggested fix:** Extract a single helper that returns a typed record;
the branch then collapses to status mapping plus one `upsertSubscription`
call. Bonus: the extracted helper is the natural place to sanity-check
that `supabase_user_id` metadata is propagated on `subscription.updated`
events (Stripe does not always carry it forward — worth being explicit).

## Minor Issues

### Magic numbers without names — `:366`, `:550`, `:655`, `:683`

- `300` appears three times: webhook freshness window (`verifyStripeSignature:366`),
  KV cache TTL for api keys (`resolveApiKey:550`), and KV cache TTL for paid
  status (`checkUsageLimit:655`). Three different policies happen to share a
  value. Naming them (`STRIPE_WEBHOOK_MAX_AGE_S`, `API_KEY_CACHE_TTL_S`,
  `PAID_STATUS_CACHE_TTL_S`) would let each be tuned independently and
  document intent.
- `10_000` (`checkUsageLimit:683`) is the free-tier monthly cap — name it
  `FREE_TIER_MONTHLY_LIMIT`.

### `PRICE_IDS` hardcoded in source — `:174-179`

Stripe price IDs are baked into the binary. They are not secrets, but they
are environment-coupled (a staging Stripe account would have different IDs).
The same Worker code can no longer ship to staging unmodified. Move to env
or a separate `prices.staging.ts` / `prices.prod.ts` with build-time
selection.

### Two HMAC-SHA-256 verifiers duplicate the crypto dance — `:339-372`, `:568-590`

`verifyStripeSignature` and `verifyStandardWebhook` both: import a key,
build a signed-content string, sign, hex/base64-encode, compare. The schemes
differ (Stripe: `t=...,v1=hex`; Standard Webhooks: `webhook-id`+
`webhook-timestamp`, base64 sig list), but the inner crypto is identical.
A shared `hmacSha256(secret: string|Uint8Array, content: string):
Promise<ArrayBuffer>` would leave each verifier as 5 lines of scheme-specific
parsing.

### Two JWT-bearer auth blocks duplicated — `:192-207` (`handleCreateCheckoutSession`), `:260-275` (`handleBillingPortal`)

The CORS preflight + Bearer extraction + `${SUPABASE_URL}/auth/v1/user`
verification block is copy-pasted between the two handlers. Extract
`requireSupabaseUser(request, env, cors): Promise<User | Response>` (returns
the `Response` on failure for early-return at the call site).

### Inconsistent error response content-type — `:72`, `:78`, `:84`, `:324`

Errors are sometimes plain text (`'Not Found'`, `'Unknown provider: ...'`,
`'Missing stripe-signature'`) and sometimes JSON
(`{error: 'Missing x-ailedger-key header'}`). For a service whose contract
is "JSON request → JSON response," 4xx responses should also be JSON for
client parser stability. Either standardize on JSON throughout or document
the distinction.

### `upsertSubscription` takes 6 positional params — `:409-440`

Six positional args with two `string | null` interleaved is a
foot-gun: nothing prevents a caller from swapping `supabaseUserId` and
`plan`. A single `params` object — or even just naming the `null`s at the
call site — would help. Three call sites, all in `processStripeEvent`,
would benefit.

### `logInference` parses the request body twice — `:506` (inside `sha256jcs`) and `:730` (model extraction)

For JSON requests, the body is decoded + `JSON.parse`'d once for canonical
hashing and again for `parsed.model` extraction. On large payloads this
duplicates non-trivial work in the hot path (still inside `waitUntil` so
not user-visible, but it costs CPU time). Parse once at the top of
`logInference`, pass the parsed object to both consumers.

### `filterHeaders` mixes a drop-list and a prefix rule — `:444-453`

Half the rule is data (`drop[]` array passed in), half is hardcoded
(`startsWith('x-stainless-')`). Either move the prefix into the array as a
sentinel (`'x-stainless-*'`) or accept the inconsistency with a comment
explaining why `x-stainless-` is structural rather than configurable. As
written it reads like an oversight.

### Empty `scheduled` handler is dead code — `:33-37`

Now a no-op stub with a comment about future Gmail-API reintroduction. If
the cron is still configured in `wrangler.toml`, this fires on schedule and
does literally nothing. Either remove the cron trigger from `wrangler.toml`
and delete the handler, or keep both with a comment explaining why the
empty handler is intentional (e.g., "trigger retained so reintroduction
doesn't require re-deploy").

## Observations

- **Audit-pipeline core is genuinely good.** The `sha256jcs` /
  `isJsonContentType` block (`:489-520`) and the comment block above it
  (`:467-488`) are the high point of the file: a hard contract is named
  ("HARD CONTRACT — changing these rules invalidates the chain going
  forward"), the alternatives are weighed (raw bytes vs JCS), the library
  choice is justified (provenance + bundle size). New-team-member test:
  a reviewer landing here understands not just *what* but *why-not-the-
  obvious-thing*. This standard is worth pulling into the rest of the
  file.
- **`waitUntil` discipline is correct throughout** (`:145`, `:332`, `:550`,
  `:551`, `:655`). Never blocking on logging or cache writes is the
  right call for a low-latency proxy; the consistency is appreciated.
- **Tamper-evident chain comment** (`:742-745`) is exemplary — it
  documents the race that motivates server-side trigger ownership of
  `chain_prev_hash`. Without this comment, a future reader would
  reasonably try to compute the hash worker-side. Keep this style.
- **Provider list `PROVIDERS`** (`:26-30`) is the right shape — small,
  closed set, table-driven dispatch. No criticism.
- **`isJsonContentType` is `export`ed** (`:489`) but no other helper is —
  presumably for unit tests. Worth a `// exported for tests` comment, or
  move helpers to a `lib/` module that the test imports from naturally.
- **Free-tier "fail open"** in `checkUsageLimit:679` (`if (!countRes.ok)
  return false`) is a deliberate availability-over-revenue tradeoff, and
  deserves a one-line comment ("// fail open: don't block paying users
  if Supabase is degraded"). The behavior is right; the rationale is
  invisible.
- **Single-file structure is fine for now.** At 778 lines this is on the
  cusp but not over. If billing endpoints grow further, the natural split
  is `proxy.ts` (audit pipeline), `billing.ts` (Stripe), `auth.ts` (key
  resolution + Supabase user verify), and `index.ts` as a thin router.
  Until then, section dividers are doing acceptable work.
