import tailwindcss from "@tailwindcss/vite";
import path from "path";
import { defineConfig } from "wxt";

const devPort = parseInt(process.env.WXT_DEV_PORT ?? "3001", 10);
const devOrigin = process.env.WXT_DEV_ORIGIN ?? `http://localhost:${devPort}`;
const disableBrowserStartup = process.env.TABBER_WXT_DISABLE_BROWSER === "1";
const chromeProfileDir = process.env.TABBER_CHROME_PROFILE_DIR ?? "./.wxt/chrome-data";
const outDir = process.env.TABBER_WXT_OUT_DIR ?? ".output";

export default defineConfig({
  srcDir: "src",
  outDir,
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
  webExt: disableBrowserStartup
    ? {
        disabled: true,
      }
    : {
        chromiumArgs: [`--user-data-dir=${chromeProfileDir}`],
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
