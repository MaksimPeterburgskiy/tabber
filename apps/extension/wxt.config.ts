import tailwindcss from "@tailwindcss/vite";
import path from "path";
import { defineConfig } from "wxt";

export default defineConfig({
  srcDir: "src",
  modules: ["@wxt-dev/module-react"],
  // Ensure the dev server origin matches the chosen port. When `apps/server` uses 3000,
  // WXT may fall back to 3001 but still default the origin to 3000, causing MV3 CSP
  // violations and a blank dashboard in dev.
  dev: {
    server: {
      port: 3001,
      origin: "http://localhost:3001",
    },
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
