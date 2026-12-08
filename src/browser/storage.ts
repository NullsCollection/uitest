import type { Page } from "playwright";
import type { StorageValues } from "../config/types.js";

/** A blank page on the app's own address. Storage belongs to an address, so a page there has to be open to set it. */
export const STORAGE_STUB = "/__uitest_storage";

const originOf = (url: string) => {
  try {
    return new URL(url).origin;
  } catch {
    return "";
  }
};

/**
 * Set `localStorage` / `sessionStorage` keys for the app (`null` removes one), so the next page load sees them.
 * No init script: the values are really in the browser's storage, so they survive later navigations like a
 * user's would, and the app can still change them.
 *
 * Returns what the keys held before (to put back), and whether the blank page had to be opened.
 */
export async function setStorage(page: Page, baseURL: string, values: StorageValues): Promise<{ previous: StorageValues; opened: boolean }> {
  const origin = new URL(baseURL).origin;
  let opened = false;
  if (originOf(page.url()) !== origin) {
    const stub = `${origin}${STORAGE_STUB}`;
    await page.route(stub, (route) => route.fulfill({ contentType: "text/html", body: "<!doctype html><title>uitest</title>" }));
    try {
      await page.goto(stub, { waitUntil: "load" });
    } finally {
      await page.unroute(stub).catch(() => {});
    }
    opened = true;
  }
  const previous = await page.evaluate(
    ({ local, session }) => {
      const apply = (store: Storage, wanted: Record<string, string | null> | undefined) => {
        const before: Record<string, string | null> = {};
        for (const [key, value] of Object.entries(wanted ?? {})) {
          before[key] = store.getItem(key);
          if (value === null) store.removeItem(key);
          else store.setItem(key, value);
        }
        return before;
      };
      return { local: apply(localStorage, local), session: apply(sessionStorage, session) };
    },
    { local: values.local, session: values.session },
  );
  return { previous, opened };
}
