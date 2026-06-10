import { defineWorkersConfig } from "@cloudflare/vitest-pool-workers/config";

// Mirrors packages/db/vitest.config.ts: the integration test runs against a
// real (miniflare) D1 binding, the same proven setup as the other DB-backed
// suites.
export default defineWorkersConfig({
	test: {
		poolOptions: {
			workers: {
				miniflare: {
					compatibilityDate: "2026-02-24",
					compatibilityFlags: ["nodejs_compat"],
					d1Databases: ["DB"],
				},
			},
		},
	},
});
