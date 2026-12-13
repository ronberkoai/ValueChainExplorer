import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

// `npm run build:static` builds the server-free version: it reads data.json (from `vce snapshot`),
// uses hash routes and relative asset paths, so the folder can be opened or hosted anywhere.
export default defineConfig(({ mode }) => ({
  plugins: [react()],
  base: mode === "static" ? "./" : "/",
  define: { "import.meta.env.VITE_STATIC": JSON.stringify(mode === "static" ? "1" : "0") },
  build: mode === "static" ? { outDir: "dist-static" } : {},
  server: { proxy: { "/api": "http://127.0.0.1:8000" } },
  test: { environment: "node" },
}));
