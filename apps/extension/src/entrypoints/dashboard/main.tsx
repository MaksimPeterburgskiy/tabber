import React from "react";
import ReactDOM from "react-dom/client";
import { App } from "./App";
import "./style.css";

declare global {
  interface Window {
    __tabberTestSendMessage?: (message: unknown) => Promise<unknown>;
  }
}

if (import.meta.env.VITE_TABBER_ENABLE_TEST_HOOKS === "1") {
  window.__tabberTestSendMessage = (message: unknown) => browser.runtime.sendMessage(message);
}

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
