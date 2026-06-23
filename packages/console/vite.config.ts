import { defineConfig } from "vite";

// In dev the console runs on Vite (5174) but the API + auth live on the gateway. Proxy them so the
// browser stays same-origin (cookies "just work", no CORS). In production the gateway serves the
// built console itself, so these proxies are dev-only.
const GATEWAY = process.env.LATTICE_GATEWAY_URL || "http://127.0.0.1:8090";

export default defineConfig({
  // Use the automatic JSX runtime so components don't each need `import React`. esbuild auto-injects
  // react/jsx-runtime; without this, the default classic transform emits React.createElement and
  // throws "React is not defined" in files that only import hooks.
  esbuild: { jsx: "automatic" },
  server: {
    port: 5174,
    proxy: {
      "/api": { target: GATEWAY, changeOrigin: true },
      "/auth": { target: GATEWAY, changeOrigin: true },
    },
  },
  build: { outDir: "dist" },
});
