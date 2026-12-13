import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, HashRouter, Navigate, Route, Routes } from "react-router-dom";
import Explorer from "./Explorer";
import MarketMap from "./MarketMap";
import ShellLayout from "./shell";
import { STATIC } from "./static";
import Tree from "./Tree";

// The static build is served from a plain folder, so routes live in the hash there
const Router = STATIC ? HashRouter : BrowserRouter;
import "./styles.css";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Router>
      <Routes>
        <Route element={<ShellLayout />}>
          <Route path="/" element={<MarketMap />} />
          <Route path="/map/:chainId" element={<MarketMap />} />
          <Route path="/chain/:chainId" element={<Explorer />} />
          <Route path="/chain/:chainId/tree" element={<Tree />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Route>
      </Routes>
    </Router>
  </StrictMode>,
);
