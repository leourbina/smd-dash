import cloudflare from "@astrojs/cloudflare";
import react from "@astrojs/react";
import { d1, r2 } from "@emdash-cms/cloudflare";
import { defineConfig } from "astro/config";
import emdash from "emdash/astro";
// Build-time descriptor only — importing from "@smb/scheduling/descriptor"
// (not the "/plugin" runtime entrypoint) keeps `cloudflare:workers` out of the
// Node/Vite config load. EmDash imports the descriptor's `entrypoint`
// (@smb/scheduling/plugin -> createPlugin) at request time.
import { schedulingPlugin } from "@smb/scheduling/descriptor";

export default defineConfig({
	output: "server",
	adapter: cloudflare(),
	integrations: [
		// EmDash's admin UI is a React SPA; the React renderer must be registered.
		react(),
		emdash({
			database: d1({ binding: "DB" }),
			storage: r2({ binding: "MEDIA" }),
			plugins: [schedulingPlugin()],
		}),
	],
});
