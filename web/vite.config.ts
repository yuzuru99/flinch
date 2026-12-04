import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { nodePolyfills } from "vite-plugin-node-polyfills";

export default defineConfig({
  plugins: [react(), nodePolyfills({ include: ["buffer", "process", "util", "stream", "crypto"], globals: { Buffer: true, process: true } })],
  build: { chunkSizeWarningLimit: 2500 },
});
