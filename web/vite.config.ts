import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

// `npm run build:static` builds the server-free version: it reads data.json (from `vce snapshot`),
// uses hash routes and relative asset paths, so the folder can be opened or hosted anywhere.
// `npm run build:cloud` builds the same for the app on Cloudflare (cloudflare/), at the root of its own address.
export default defineConfig(({ mode }) => ({
  plugins: [react()],
  base: mode === "static" ? "./" : "/",
  define: {
    "import.meta.env.VITE_STATIC": JSON.stringify(mode === "static" || mode === "cloud" ? "1" : "0"),
    "import.meta.env.VITE_CLOUD": JSON.stringify(mode === "cloud" ? "1" : "0"),
  },
  build: mode === "static" || mode === "cloud" ? { outDir: `dist-${mode}` } : {},
  server: { proxy: { "/api": "http://127.0.0.1:8000" } },
  test: { environment: "node" },
}));
