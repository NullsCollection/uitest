// `expect { uncovered }`: is the element itself on top at the center of its visible part, or is something painted over it
// (a fixed drawer, a modal, a cookie banner)? `inViewport` only checks that some of its box is on screen.
//
// The body is written once, as plain JS that is also valid TypeScript (no annotations), and used twice: the runner runs it
// as is (`coveredBy`), and save_as_test writes it into specs (`COVERED_BY_SPEC`). So a spec passes exactly when the run did.
// Elements with `pointer-events: none` don't count as covering: elementFromPoint looks through them, like a tap does.

/** Body of `coveredBy(el)`: null = `el` (or a child) is on top; else "off-screen", or what covers it: `div#drawer.panel "Menu"`. */
const BODY = [
  `const r = el.getBoundingClientRect();`,
  `const left = Math.max(r.left, 0);`,
  `const top = Math.max(r.top, 0);`,
  `const right = Math.min(r.right, window.innerWidth);`,
  `const bottom = Math.min(r.bottom, window.innerHeight);`,
  `if (right <= left || bottom <= top) return "off-screen";`,
  `const x = (left + right) / 2;`,
  `const y = (top + bottom) / 2;`,
  `let hit = document.elementFromPoint(x, y);`,
  `// The document only sees a shadow host: look inside it.`,
  `while (hit && hit.shadowRoot) {`,
  `  const inner = hit.shadowRoot.elementFromPoint(x, y);`,
  `  if (!inner || inner === hit) break;`,
  `  hit = inner;`,
  `}`,
  `if (!hit || hit === el || el.contains(hit)) return null;`,
  `const classes = typeof hit.className === "string" ? hit.className.trim().split(/\\s+/).filter(Boolean).slice(0, 2) : [];`,
  `const text = (hit.textContent || "").replace(/\\s+/g, " ").trim().slice(0, 30);`,
  `return hit.tagName.toLowerCase() + (hit.id ? "#" + hit.id : "") + classes.map((c) => "." + c).join("") + (text ? ' "' + text + '"' : "");`,
];

/** For `locator.evaluate`. Playwright sends a function's source to the page, so `new Function` works like a normal one. */
export const coveredBy = new Function("el", BODY.join("\n")) as (el: Element) => string | null;

/** The same function for a generated spec, typed. */
export const COVERED_BY_SPEC = [
  `/** What's painted over el at the center of its visible part: null = nothing (el is on top), else "off-screen" or the element. */`,
  `function coveredBy(el: Element): string | null {`,
  ...BODY.map((l) => `  ${l}`),
  `}`,
];
