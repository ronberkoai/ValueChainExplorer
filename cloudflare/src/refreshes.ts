// What the app shows of its refreshes. They run on GitHub (.github/workflows/publish.yml), which notes them in KV.
export type Run = { id: number; cause: string; started: string; finished: string | null; status: string; steps: unknown[] };

const HOURS = [7, 18]; // New York time, as in the workflow
const MINUTE = 5;
const TOO_LONG = 6.5 * 3600e3; // GitHub ends a job after six hours

const hourThere = new Intl.DateTimeFormat("en-GB", { timeZone: "America/New_York", hour: "2-digit", hourCycle: "h23" });

/** The next scheduled refresh. */
export function next(from: Date): string {
  const t = new Date(from);
  t.setUTCMinutes(MINUTE, 0, 0);
  while (t <= from || !HOURS.includes(Number(hourThere.format(t)))) t.setTime(t.getTime() + 3600e3);
  return t.toISOString().slice(0, 19) + "+00:00";
}

/** The runs as noted; one that never said it ended was cut off. */
export const runs = (noted: { runs: Run[] } | null, at: Date): Run[] =>
  (noted?.runs ?? []).map((r) => (r.status === "running" && at.getTime() - Date.parse(r.started) > TOO_LONG ? { ...r, status: "stopped" } : r));

/** The run a press of the button starts, as the workflow will note it. */
export const asked = (past: Run[], at: Date): Run => ({
  id: Math.max(0, ...past.map((r) => r.id)) + 1,
  cause: "button",
  started: at.toISOString().slice(0, 19) + "+00:00",
  finished: null,
  status: "running",
  steps: [],
});

/** Ask GitHub to refresh now. */
export async function start(repository: string, token: string, ask: typeof fetch): Promise<boolean> {
  const r = await ask(`https://api.github.com/repos/${repository}/actions/workflows/publish.yml/dispatches`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "User-Agent": "value-chain-explorer", "Content-Type": "application/json" },
    body: JSON.stringify({ ref: "main" }),
  });
  return r.ok;
}
