import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./styles/fonts.css";
import "./styles/base.css";
import "./styles/components.css";
import "./styles/screens.css";
import { App } from "./app/App";

const container = document.getElementById("root");
if (!container) {
  throw new Error("Night Audio: #root is missing from the document.");
}

createRoot(container).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
