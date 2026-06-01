/**
 * Declare the D1 binding on the Workers runtime env. `@cloudflare/workers-types/
 * experimental` (in this package's tsconfig `types`) declares `module
 * "cloudflare:workers"` with `env: Cloudflare.Env`; merging here gives `env.DB`
 * a real `D1Database` type so the plugin needs no cast.
 */
import type { D1Database } from "@cloudflare/workers-types/experimental";
declare global {
  namespace Cloudflare {
    interface Env {
      DB: D1Database;
    }
  }
}
export {};
