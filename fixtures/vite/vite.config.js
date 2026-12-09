// Planted bug: /api/fail always answers 500.
export default {
  // Vite scans every .html file for dependencies when its cache is cold (fresh clone, CI, lockfile change), and
  // broken.html's planted import then puts a scan error in the dev log of the clean page's check too.
  optimizeDeps: { entries: ["index.html"] },
  // Vite reloads a page that shows a build error when any file in the project changes, uitest's own screenshots and
  // traces in .uitest/ too. broken.html's other viewport then reloaded mid-check, at random (flaky CI).
  server: { watch: { ignored: ["**/.uitest/**"] } },
  plugins: [
    {
      name: "planted-500",
      configureServer(server) {
        server.middlewares.use("/api/fail", (_req, res) => {
          res.statusCode = 500;
          res.end("planted server error");
        });
      },
    },
  ],
};
