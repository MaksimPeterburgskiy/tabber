import tailwindcss from "@tailwindcss/vite";
import path from "path";
import { defineConfig } from "wxt";

const devPort = parseInt(process.env.WXT_DEV_PORT ?? "3001", 10);
const devOrigin = process.env.WXT_DEV_ORIGIN ?? `http://localhost:${devPort}`;

export default defineConfig({
  srcDir: "src",
  modules: ["@wxt-dev/module-react"],
  // Ensure the dev server origin matches the chosen port. When `apps/server` uses 3000,
  // WXT may fall back to 3001 but still default the origin to 3000, causing MV3 CSP
  // violations and a blank dashboard in dev.
  dev: {
    server: {
      port: devPort,
      origin: devOrigin,
    },
  },
  // This repo expects developers to load the unpacked extension manually in their own
  // browser profile, which keeps dev mode worktree-safe and avoids auto-launch failures
  // in headless/Codex-driven environments.
  webExt: {
    disabled: true,
  },
  manifest: {
    name: "Tabber",
    description: "Local-first workspace and tab sync",
    permissions: ["tabs", "storage", "unlimitedStorage", "contextMenus", "alarms"],
    host_permissions: ["<all_urls>"],
  },
  vite: () => ({
    plugins: [tailwindcss()],
    resolve: {
      alias: {
        "@": path.resolve(__dirname, "./src"),
      },
    },
  }),
});
