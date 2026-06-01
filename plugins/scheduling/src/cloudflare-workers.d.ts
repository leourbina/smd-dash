/**
 * Ambient declaration for the Cloudflare Workers runtime virtual module.
 *
 * `cloudflare:workers` is provided by the Workers runtime at execution time
 * (and by wrangler/Astro at build time) but ships no standalone types that
 * `tsc --noEmit` can resolve for this package in isolation. We declare only the
 * binding we touch — `env` — as an opaque record; the plugin narrows `env.DB`
 * to `D1Database` at the use site. Mirrors EmDash's own
 * packages/cloudflare/src/cloudflare.d.ts.
 */
declare module "cloudflare:workers" {
  export const env: Record<string, unknown>;
}
