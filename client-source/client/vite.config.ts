import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
const localAPI = process.env.VITE_AKFES_API_BASE || "http://127.0.0.1:18001";

export default defineConfig({
  plugins: [react()],
  clearScreen: false,
  optimizeDeps: {
    entries: ["index.html"],
  },
  build: {
    // Keep the emitted syntax inside the oldest browser range that can run
    // AKFES's required WebCrypto algorithms. Runtime feature detection still
    // fails closed when Ed25519/X25519 are unavailable.
    target: ["chrome111", "edge111", "firefox115", "safari16.4"],
  },
  server: {
    port: 1420,
    strictPort: true,
    // Native build reports and binaries must not trigger a reload during a conversation.
    watch: { ignored: ["**/src-tauri/**", "**/dist-android/**", "**/dist-macos/**"] },
    proxy: {
      "/api": localAPI,
      "/health": localAPI,
      "/ws": {
        target: localAPI.replace(/^http/, "ws"),
        ws: true,
      },
    },
  },
});
