import { build } from "vite";

// Keep the desktop client on the same loopback gateway as START_LOCAL_TEST.ps1.
const gateway = "127.0.0.1:1420";
Object.assign(process.env, {
  VITE_AKFES_API_BASE: `http://${gateway}`,
  VITE_AKFES_AUTH_BASE: `http://${gateway}`,
  VITE_AKFES_WS_BASE: `ws://${gateway}`,
  VITE_AKFES_LOCAL_TEST_BUILD: "true",
  VITE_AKFES_ANDROID_LOCAL: "false",
  VITE_AKFES_MACOS_DESKTOP: "false",
});

await build({ mode: "windows-local", build: { outDir: "dist-windows" } });
