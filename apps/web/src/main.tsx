import React from "react";
import { createRoot } from "react-dom/client";
import { App } from "./ui";
import "./style.css";
import "./adaptive-workspace.css";
import "./liquid-workspace.css";
import "./harness-identity.css";

const root = document.getElementById("root");
if (!root) throw new Error("Root element is missing");

createRoot(root).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);

if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    void navigator.serviceWorker.register("/sw.js");
  });
}
