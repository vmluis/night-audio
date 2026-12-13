import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { offlinePlugin } from "./scripts/vite-plugin-offline.ts";

export default defineConfig({
  // VITE_BASE allows serving the app from a subpath (GitHub Pages).
  base: process.env.VITE_BASE ?? "/",
  plugins: [react(), offlinePlugin()],
  worker: { format: "es" },
  // Pre-bundle everything the worker and the benchmark page import, otherwise
  // Vite re-optimises mid-run and reloads the page under the benchmark.
  optimizeDeps: {
    include: ["onnxruntime-web", "mp4box", "mpg123-decoder", "react", "react-dom"],
  },
  build: {
    target: ["safari16.4"],
    sourcemap: false,
    // Keep every asset as a real file: the service worker needs stable URLs.
    assetsInlineLimit: 0,
    chunkSizeWarningLimit: 900,
  },
  server: { host: "127.0.0.1", port: 5173 },
  preview: { host: "127.0.0.1", port: 4173 },
});
