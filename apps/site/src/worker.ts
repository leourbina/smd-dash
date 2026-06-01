/// <reference types="@cloudflare/workers-types/experimental" />
/**
 * Custom Worker entrypoint.
 *
 * Composes EmDash's Astro fetch handler with a Workers Cron Trigger
 * `scheduled()` handler that runs the hold-expiry sweep. Pointing wrangler's
 * `main` at this file (alongside the kept `cloudflare()` adapter) mirrors
 * reference/emdash/demos/cloudflare/src/worker.ts — except those demos only
 * re-export the Astro handler; we additionally add `scheduled()`.
 *
 * `@astrojs/cloudflare/entrypoints/server` default-exports an OBJECT shaped
 * `{ fetch }` (verified: node_modules/@astrojs/cloudflare/dist/entrypoints/
 * server.d.ts -> `{ fetch: typeof handle }`), NOT a bare function. So we spread
 * it to keep its `fetch` and layer `scheduled` on top.
 *
 * `ensureSchema` runs before `runSweep` so the cron can fire and find/create
 * the `_smb_migrations`-tracked tables even if it triggers before any HTTP
 * request has touched the DB.
 *
 * The `@cloudflare/workers-types/experimental` triple-slash reference makes
 * `ExportedHandler`/`ScheduledController`/`ExecutionContext` available — the
 * site tsconfig sets `types: ["node"]`, which otherwise suppresses the
 * automatic inclusion of workers-types.
 */
import astroHandler from "@astrojs/cloudflare/entrypoints/server";
import { ensureSchema } from "@smb/db";
import { runSweep } from "@smb/sweep";

interface Env {
	DB: D1Database;
}

export default {
	...astroHandler,
	async scheduled(
		_controller: ScheduledController,
		env: Env,
		ctx: ExecutionContext,
	): Promise<void> {
		ctx.waitUntil(
			(async () => {
				await ensureSchema(env.DB);
				await runSweep(env.DB);
			})(),
		);
	},
} satisfies ExportedHandler<Env>;
