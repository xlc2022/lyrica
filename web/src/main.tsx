import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App, Gate } from "./App.tsx";
import { agentName } from "./name.ts";
import { ErrorBoundary, ErrorText } from "./ui.tsx";
// IBM Plex, self-hosted in the build (web/public/OFL.txt is its licence); the Latin faces only.
import "@fontsource/ibm-plex-sans/latin-400.css";
import "@fontsource/ibm-plex-sans/latin-500.css";
import "@fontsource/ibm-plex-sans/latin-600.css";
import "@fontsource/ibm-plex-mono/latin-400.css";
import "@fontsource/ibm-plex-mono/latin-500.css";
import "./app.css";

// iOS Safari ignores `interactive-widget`: size the app to the visual viewport,
// so the composer stays above the on-screen keyboard. The height is taken at
// zoom 1 (height × scale): zoomed in, the visual viewport shows less of the
// page, and sizing the app to that would leave blank page under it.
const vv = window.visualViewport;
if (vv) {
  const fit = () => {
    document.documentElement.style.setProperty("--vvh", `${vv.height * vv.scale}px`);
    if (vv.offsetTop) scrollTo(0, 0);
  };
  vv.addEventListener("resize", fit);
  vv.addEventListener("scroll", fit);
  fit();
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ErrorBoundary fallback={<Gate title={agentName()}><ErrorText error="The page stopped working. Reload it." /></Gate>}><App /></ErrorBoundary>
  </StrictMode>,
);
