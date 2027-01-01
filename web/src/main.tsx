import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, HashRouter, Navigate, Route, Routes } from "react-router-dom";
import Brief from "./Brief";
import Company from "./Company";
import Compare from "./Compare";
import DataHealth from "./DataHealth";
import Explorer from "./Explorer";
import Geography from "./Geography";
import Macro from "./Macro";
import MarketMap from "./MarketMap";
import Network from "./Network";
import Portfolio from "./Portfolio";
import Profit from "./Profit";
import Saved from "./Saved";
import Scenarios from "./Scenarios";
import Screener from "./Screener";
import ShellLayout from "./shell";
import Shock from "./Shock";
import Signals from "./Signals";
import { OWN } from "./static";
import Tree from "./Tree";
import Watchlist from "./Watchlist";

// The static build is served from a plain folder, so routes live in the hash there
const Router = OWN ? BrowserRouter : HashRouter;
import "./styles.css";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Router>
      <Routes>
        <Route element={<ShellLayout />}>
          <Route path="/" element={<MarketMap />} />
          <Route path="/map/:chainId" element={<MarketMap />} />
          <Route path="/chain/:chainId" element={<Explorer />} />
          <Route path="/chain/:chainId/network" element={<Network />} />
          <Route path="/chain/:chainId/profit" element={<Profit />} />
          <Route path="/chain/:chainId/geography" element={<Geography />} />
          <Route path="/chain/:chainId/shock" element={<Shock />} />
          <Route path="/chain/:chainId/signals" element={<Signals />} />
          <Route path="/chain/:chainId/tree" element={<Tree />} />
          <Route path="/company/:ticker" element={<Company />} />
          <Route path="/screener" element={<Screener />} />
          <Route path="/compare" element={<Compare />} />
          <Route path="/scenarios" element={<Scenarios />} />
          <Route path="/macro" element={<Macro />} />
          {OWN && <Route path="/watchlist" element={<Watchlist />} />}
          {OWN && <Route path="/portfolio" element={<Portfolio />} />}
          {OWN && <Route path="/brief" element={<Brief />} />}
          <Route path="/saved" element={<Saved />} />
          <Route path="/health" element={<DataHealth />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Route>
      </Routes>
    </Router>
  </StrictMode>,
);

// On phones a `.stack` table shows each row as a card: label every cell with its column's header.
new MutationObserver(() => {
  for (const c of document.querySelectorAll<HTMLTableCellElement>(".stack td:not([data-l])")) {
    const table = c.closest("table");
    c.dataset.l = table?.tHead?.rows[0]?.cells[c.cellIndex]?.textContent ?? "";
  }
}).observe(document.body, { childList: true, subtree: true });
