import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, Navigate, Route, Routes } from "react-router-dom";
import Explorer from "./Explorer";
import MarketMap from "./MarketMap";
import ShellLayout from "./shell";
import Tree from "./Tree";
import "./styles.css";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <BrowserRouter>
      <Routes>
        <Route element={<ShellLayout />}>
          <Route path="/" element={<MarketMap />} />
          <Route path="/chain/:chainId" element={<Explorer />} />
          <Route path="/chain/:chainId/tree" element={<Tree />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Route>
      </Routes>
    </BrowserRouter>
  </StrictMode>,
);
