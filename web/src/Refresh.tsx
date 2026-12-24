// When the data was last refreshed and will be next, with a button to do it now (backend refresh.py).
import { useEffect, useRef, useState } from "react";
import { get, send } from "./api";
import { OWN } from "./static";
import { when } from "./watch";

type Step = { key: string; label: string; status: "running" | "ok" | "failed" | "skipped"; text: string };
export type Run = { id: number; cause: string; started: string; finished: string | null; status: "running" | "ok" | "partial" | "stopped"; steps: Step[] };
type Refreshes = { runs: Run[]; next: string | null; on: boolean; login: boolean; /** where to start one, when the app can't do it itself */ start?: string | null };

/** One line on the latest run. */
export function runText(r: Run | undefined, now = new Date()): string {
  if (!r) return "Not refreshed yet.";
  if (r.status === "running") return `Refreshing: ${r.steps[r.steps.length - 1]?.label ?? "starting"}…`;
  const failed = r.steps.filter((s) => s.status === "failed").map((s) => s.label);
  const at = when(r.finished ?? r.started, now);
  if (r.status === "stopped") return `The refresh ${at} was cut off.`;
  return failed.length ? `Refreshed ${at}, without ${failed.join(" and ")}.` : `Refreshed ${at}.`;
}

export default function RefreshStatus({ detail }: { detail?: boolean }) {
  const [r, setR] = useState<Refreshes | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [poke, setPoke] = useState(0); // asks again at once
  const opened = useRef<number | null | undefined>(undefined); // the finished run this page's figures are from
  const latest = r?.runs[0];
  const running = latest?.status === "running";
  const finished = r?.runs.find((x) => x.finished)?.id ?? null;
  useEffect(() => {
    if (!OWN) return;
    let live = true;
    let timer: number;
    const ask = () => {
      get<Refreshes>("/api/refresh")
        .then((x) => {
          if (!live) return;
          setR(x);
          timer = window.setTimeout(ask, x.runs[0]?.status === "running" ? 4000 : 60_000);
        })
        .catch(() => live && (timer = window.setTimeout(ask, 60_000)));
    };
    ask();
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [poke]);
  if (!r) return null;
  if (opened.current === undefined) opened.current = finished;
  const newer = finished !== opened.current;
  const start = () => {
    setError(null);
    send("POST", "/api/refresh").then(
      () => window.setTimeout(() => setPoke((n) => n + 1), 1500), // it takes a moment to note that it runs
      (e: Error) => setError(e.message),
    );
  };
  return (
    <div className="rstat">
      <p role="status">
        {runText(latest)} {r.on && r.next && !running && `Next ${when(r.next)}.`}
        {!r.on && "This server doesn't refresh on its own."}
      </p>
      {newer && (
        <button className="chip strong" onClick={() => window.location.reload()}>
          Show the new figures
        </button>
      )}
      {r.start && !running && !newer && (
        <a className="chip" href={r.start} target="_blank" rel="noreferrer" title="Opens GitHub: press Run workflow there">
          Refresh on GitHub
        </a>
      )}
      {r.on && !r.start && !running && !newer && (
        <button className="chip" onClick={start}>
          Refresh now
        </button>
      )}
      {detail && r.login && (
        <form method="post" action="/logout">
          <button className="chip">Log out</button>
        </form>
      )}
      {error && (
        <span className="werr" role="alert">
          {error}
        </span>
      )}
      {detail && latest && (
        <details open={latest.status !== "ok"}>
          <summary>What it did</summary>
          <ul>
            {latest.steps.map((s) => (
              <li key={s.key}>
                <i className={`sev s-${s.status === "failed" ? "error" : s.status === "ok" ? "ok" : "note"}`} aria-hidden="true" />
                <b>{s.label}</b> {s.status === "failed" ? "Failed: " : s.status === "skipped" ? "Skipped: " : ""}
                {s.status === "running" ? "Running…" : s.text}
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}
