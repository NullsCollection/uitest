import { defineConfig } from "uitest";

export default defineConfig({
  app: { type: "vite", port: 5310 },
  routes: ["/"],
});
