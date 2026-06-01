/**
 * Build-time descriptor for the scheduling plugin.
 *
 * EmDash 0.15 consumes native plugins as a `PluginDescriptor` (imported by
 * `astro.config.mjs` at build/config-load time), NOT as a default-exported
 * `ResolvedPlugin`. The descriptor is a plain object whose `entrypoint` is a
 * module specifier that EmDash's generated runtime virtual module imports as
 * `import { createPlugin } from "<entrypoint>"` and calls (see
 * reference/emdash/packages/core/src/astro/integration/virtual-modules.ts
 * l.194-235). This split is what keeps the runtime-only `cloudflare:workers`
 * import (in ./plugin) out of the Node/Vite config load — this file MUST stay
 * free of any top-level `cloudflare:workers`/`env` import.
 *
 * Mirrors @emdash-cms/plugin-embeds
 * (reference/emdash/packages/plugins/embeds/src/index.ts l.136-180): a
 * descriptor factory for astro.config + a `createPlugin` runtime export.
 *
 * `PluginDescriptor` requires `{ id, version, entrypoint }`; `format` defaults
 * to "native" (the format our `createPlugin` export uses). Verified against the
 * installed emdash types (dist/index-Bv1Wf1zB.d.mts, `interface
 * PluginDescriptor`). `id`/`version` are duplicated on the `definePlugin` call
 * in ./plugin and must match.
 */
import type { PluginDescriptor } from "emdash";

/** Descriptor for astro.config — points EmDash at the runtime entrypoint. */
export function schedulingPlugin(): PluginDescriptor {
  return {
    id: "scheduling",
    version: "0.1.0",
    // Resolves to src/plugin.ts via the package's "./plugin" export subpath.
    entrypoint: "@smb/scheduling/plugin",
    format: "native",
  };
}
