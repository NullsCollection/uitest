import { readFileSync } from "node:fs";

// Read from package.json so there's one source of truth. dist/version.js sits one level below the root.
const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };

export const VERSION = pkg.version;
