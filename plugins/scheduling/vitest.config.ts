import { fileURLToPath } from "node:url";
import { defineWorkersConfig } from "@cloudflare/vitest-pool-workers/config";

export default defineWorkersConfig({
	resolve: {
		alias: {
			// plugin.ts imports `definePlugin` from the `emdash` root barrel, which
			// eagerly pulls emdash's better-sqlite3 dev-DB adapter — a native Node
			// module that can't load inside the workerd test isolate. The scheduling
			// plugin never touches it (D1 is the real binding), so stub it out so the
			// barrel (and `createPlugin`) load under the workers pool.
			"better-sqlite3": fileURLToPath(
				new URL("./test/__better-sqlite3-stub.mjs", import.meta.url),
			),
		},
	},
	test: {
		poolOptions: {
			workers: {
				miniflare: {
					compatibilityDate: "2026-02-24",
					compatibilityFlags: ["nodejs_compat"],
					d1Databases: ["DB"],
					// TENANT_ID is a deploy-time wrangler var in production
					// (apps/site/wrangler.jsonc); mirror it here so the handler's
					// env-sourced tenant id is exercised under test.
					bindings: { TENANT_ID: "default" },
				},
			},
		},
	},
});
