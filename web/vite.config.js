import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export default defineConfig(({ mode }) => {
  // Keep the dev proxy aligned with server/.env, so changing PORT to avoid a
  // local conflict does not leave the UI proxying to the old port.
  const env = loadEnv(mode, projectRoot, "");
  const host = (env.HOST || "127.0.0.1").trim();
  const proxyHost = host === "0.0.0.0" ? "127.0.0.1" : host;
  const port = (env.PORT || "8787").trim();
  const target = process.env.MOCK_SERVER_URL || `http://${proxyHost}:${port}`;

  return {
    plugins: [react()],
    server: {
      host: "127.0.0.1",
      port: 5173,
      strictPort: true,
      proxy: {
        "/api": { target, changeOrigin: true },
        "/v1": { target, changeOrigin: true },
        "/mcp": { target, changeOrigin: true },
      },
    },
    build: {
      outDir: "dist",
      sourcemap: false,
    },
  };
});
