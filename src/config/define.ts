// Public entry for `import { defineConfig } from "uitest"` inside a project's uitest.config.ts.
// At load time the loader aliases "uitest" to this file, so the project doesn't need uitest installed.
import type { UitestConfig } from "./types.js";

export type * from "./types.js";

export function defineConfig(config: UitestConfig): UitestConfig {
  return config;
}
