import { defineWorkersConfig } from '@cloudflare/vitest-pool-workers/config';

export default defineWorkersConfig({
	test: {
		poolOptions: {
			workers: {
				wrangler: { configPath: './wrangler.jsonc' },
				miniflare: {
					// Test-only env: real values are injected via `wrangler secret put`
					// in production. Tests stub all outbound fetches via fetchMock,
					// so these just need to be valid URLs/strings.
					bindings: {
						SUPABASE_URL: 'https://supabase-test.local',
						SUPABASE_SERVICE_KEY: 'test-service-key',
						STRIPE_SECRET_KEY: 'sk_test_dummy',
						STRIPE_WEBHOOK_SECRET: 'whsec_test_dummy',
						SUPABASE_HOOK_SECRET: 'v1,whsec_dGVzdA==',
					},
				},
			},
		},
	},
});
