// The data check's report (backend health.py), and the filter behind the data-health page.
export type Severity = "error" | "review" | "note";
export type HealthCheck = { key: string; severity: Severity; label: string; description: string; count: number };
export type Finding = {
  ticker: string;
  name: string;
  check: string;
  severity: Severity;
  text: string;
  source?: string;
  new?: boolean; // not there at the check before
};
export type HealthReport = {
  checked_at: string;
  companies: number;
  with_revenue: number;
  with_market_cap: number;
  last_price: string | null;
  resolved: number; // findings of the check before that are gone
  checks: HealthCheck[];
  findings: Finding[];
};

export const SEVERITIES: { id: Severity; label: string; about: string }[] = [
  { id: "error", label: "Errors", about: "A figure is missing or out of date" },
  { id: "review", label: "To review", about: "Unusual, and possibly right" },
  { id: "note", label: "Notes", about: "Corrected or already checked" },
];

/** What the page lists: one severity or one check ("all" for everything), new ones only, and a company search. */
export type Filter = { show: string; onlyNew: boolean; q: string };

export function countBy(findings: Finding[]): Record<Severity, number> {
  const n = { error: 0, review: 0, note: 0 };
  for (const f of findings) n[f.severity]++;
  return n;
}

export function filterFindings(findings: Finding[], f: Filter): Finding[] {
  const q = f.q.trim().toLowerCase();
  return findings.filter(
    (x) =>
      (f.show === "all" || x.severity === f.show || x.check === f.show) &&
      (!f.onlyNew || !!x.new) &&
      (!q || x.ticker.toLowerCase().startsWith(q) || x.name.toLowerCase().includes(q)),
  );
}
