import tailwindcss from "@tailwindcss/vite";
import path from "path";
import { defineConfig } from "wxt";

export default defineConfig({
  srcDir: "src",
  modules: ["@wxt-dev/module-react"],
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
