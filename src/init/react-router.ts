import { existsSync, readFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path";

export interface Source {
  file: string;
  text: string;
}

/** One React Router mount found in the source. */
export interface Router {
  /** Where the router is created. */
  at: string;
  /** The file that holds its routes. Undefined when that's unknown (or, for JSX routers, anywhere). */
  routesFile?: string;
  /** "" = no basename. "/dev" = under /dev. Undefined = there is one, but its value can't be worked out. */
  prefix?: string;
  /** The basename as written, for messages. */
  raw?: string;
}

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The text between the parens of a call, given the index just after its `(`. */
function callArgs(text: string, start: number): string {
  let depth = 1;
  let quote = "";
  for (let i = start; i < text.length; i++) {
    const c = text[i]!;
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = "";
    } else if (c === '"' || c === "'" || c === "`") {
      quote = c;
    } else if (c === "(" || c === "[" || c === "{") {
      depth++;
    } else if (c === ")" || c === "]" || c === "}") {
      if (--depth === 0) return text.slice(start, i);
    }
  }
  return text.slice(start);
}

/** `basename: "/x"`, `basename: X`, `basename="/x"`, `basename={X}`, `{ basename }`. Undefined = no basename here. */
function basenameIn(text: string): string | undefined {
  const m = /\bbasename\b(?:\s*[:=]\s*\{?\s*([^,}\s>]+))?/.exec(text);
  return m ? (m[1] ?? "basename") : undefined;
}

/** `base` from vite.config, or "/" (Vite's default). */
function viteBase(root: string): string | undefined {
  for (const name of ["vite.config.ts", "vite.config.js", "vite.config.mjs", "vite.config.mts"]) {
    const file = join(root, name);
    if (!existsSync(file)) continue;
    const text = readFileSync(file, "utf8");
    const m = /\bbase\s*:\s*(["'`])([^"'`$]*)\1/.exec(text);
    if (m) return m[2];
    return /\bbase\s*:/.test(text) ? undefined : "/";
  }
  return "/";
}

/** The value of `const NAME = "/x"`: in this file if it's there, else anywhere as long as there's only one answer. */
function constValue(name: string, here: Source, sources: Source[]): string | undefined {
  const re = new RegExp(String.raw`\b(?:const|let|var)\s+${esc(name)}\b(?:\s*:\s*[^=\n]+)?\s*=\s*(["'\x60])([^"'\x60$\n]*)\1`);
  const inHere = re.exec(here.text);
  if (inHere) return inHere[2];
  const values = new Set(sources.flatMap((s) => re.exec(s.text)?.[2] ?? []));
  return values.size === 1 ? [...values][0] : undefined;
}

/** Turn a basename as written into a path prefix. Undefined = can't be worked out. */
function toPrefix(raw: string, here: Source, sources: Source[], root: string): string | undefined {
  const literal = /^(["'`])([^"'`$]*)\1$/.exec(raw);
  let value: string | undefined;
  if (literal) value = literal[2];
  else if (raw === "import.meta.env.BASE_URL") value = viteBase(root);
  else if (/^[A-Za-z_$][\w$]*$/.test(raw)) value = constValue(raw, here, sources);
  if (value === undefined) return undefined;
  const trimmed = value.replace(/\/+$/, "");
  return trimmed && !trimmed.startsWith("/") ? `/${trimmed}` : trimmed;
}

/** The file a relative import of `name` points to, if we scanned it. */
function importedFile(name: string, here: Source, sources: Source[]): string | undefined {
  const n = esc(name);
  const m =
    new RegExp(String.raw`import\s+${n}\b[^;\n]*?from\s+["'](\.[^"']+)["']`).exec(here.text) ??
    new RegExp(String.raw`import\s+[^;\n]*\{[^}]*\b${n}\b[^}]*\}\s*from\s+["'](\.[^"']+)["']`).exec(here.text);
  if (!m) return undefined;
  const base = normalize(join(dirname(here.file), m[1]!));
  const known = new Set(sources.map((s) => normalize(s.file)));
  const tails = ["", ".tsx", ".ts", ".jsx", ".js", join("index.tsx"), join("index.ts"), join("index.jsx"), join("index.js")];
  for (const tail of tails) {
    const candidate = tail.startsWith("index") ? join(base, tail) : base + tail;
    if (known.has(candidate)) return candidate;
  }
  return undefined;
}

/** The file that declares the route list called `name`. */
function routesFileOf(name: string, here: Source, sources: Source[]): string | undefined {
  const decl = new RegExp(String.raw`\b(?:const|let|var)\s+${esc(name)}\b`);
  if (decl.test(here.text)) return here.file;
  const imported = importedFile(name, here, sources);
  if (imported) return imported;
  const holders = sources.filter((s) => decl.test(s.text));
  return holders.length === 1 ? holders[0]!.file : undefined;
}

/** Every `createBrowserRouter(...)` and `<BrowserRouter>` in the source. Only React Router is understood. */
export function findRouters(sources: Source[], root: string): Router[] {
  const routers: Router[] = [];
  for (const source of sources) {
    const { text, file } = source;
    for (const m of text.matchAll(/\bcreateBrowserRouter\s*\(/g)) {
      const args = callArgs(text, m.index + m[0].length);
      const name = /^\s*([A-Za-z_$][\w$]*)(\s*\()?/.exec(args);
      // A list written in place (or built by a call, like createRoutesFromElements) is in this file.
      const routesFile = name && !name[2] ? routesFileOf(name[1]!, source, sources) : file;
      const afterList = name ? args.slice(name[0].length) : args;
      const raw = basenameIn(afterList);
      routers.push({ at: file, ...(routesFile ? { routesFile } : {}), ...mount(raw, source, sources, root) });
    }
    for (const m of text.matchAll(/<BrowserRouter\b[^>]*>/g)) {
      routers.push({ at: file, ...mount(basenameIn(m[0]), source, sources, root) });
    }
  }
  return routers;
}

function mount(raw: string | undefined, here: Source, sources: Source[], root: string): Pick<Router, "prefix" | "raw"> {
  if (raw === undefined) return { prefix: "" };
  const prefix = toPrefix(raw, here, sources, root);
  return { raw, ...(prefix === undefined ? {} : { prefix }) };
}
