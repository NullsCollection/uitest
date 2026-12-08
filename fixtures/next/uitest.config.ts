import { defineConfig } from "uitest";

export default defineConfig({
  app: { type: "next", port: 3410, warmup: ["/"] },
  routes: ["/", "/hydration", "/crash", "/client-error"],
});
