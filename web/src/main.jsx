import { createRoot } from "react-dom/client";
import App from "./App";
import { applyAppearance, loadAppearance, systemPrefersDark } from "./appearance.mjs";
import { initLanguage } from "./i18n.mjs";
import "./styles.css";

applyAppearance(loadAppearance(), undefined, { prefersDark: systemPrefersDark() });
initLanguage();
createRoot(document.getElementById("root")).render(<App />);

if (import.meta.env.PROD && "serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js").catch(() => {
      // A failed registration is non-fatal; the app still needs the local server.
    });
  });
}
