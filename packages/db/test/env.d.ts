/**
 * Type augmentation for the `cloudflare:test` module. The `DB` binding is
 * declared in `vitest.config.ts` (`miniflare.d1Databases: ["DB"]`); this tells
 * TypeScript its shape so `env.DB` is a typed `D1Database` in tests.
 */
declare module "cloudflare:test" {
	interface ProvidedEnv {
		DB: D1Database;
	}
}
