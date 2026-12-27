// The weekly brief and the alerts, as the refresh left them (backend brief.py): their types, settings and the unread count.
import { useEffect, useSyncExternalStore } from "react";
import { get, send } from "./api";
import { OWN } from "./static";
import { dayText } from "./watch";

export type Kind = "results" | "news" | "price" | "margins" | "multiples" | "signals";
type Grade = "strong" | "possible";
/** `good`: whether it is good news for the company; null when that can't be said. `url`: a page of the app, or a filing. */
export type Line = { kind: Kind | "filing"; text: string; url?: string | null; good?: boolean | null };
export type Entry = { kind: "company" | "segment"; id: string; name: string; url: string; chain?: string; change: number | null; lines: Line[]; /** of a neighbour: how it is linked to what is followed */ role?: string };
export type Reading = { key: string; text: string; url: string; good: boolean; grade: Grade; new: boolean };
export type Issue = {
  from: string;
  to: string;
  made: string;
  /** the last close it knows, and the S&P 500's move to it */
  close: string | null;
  market: number | null;
  top: (Line & { name: string; to: string })[];
  items: Entry[];
  quiet: Omit<Entry, "lines">[];
  chain: Entry[];
  signals: Reading[];
  more_signals: number;
  emailed?: string | null;
};
export type Alert = Line & { id: string; at: string; name: string; to: string; kind: Kind; grade?: Grade | null; emailed: boolean };
export type Settings = { /** 0 is Monday */ day: number; weekly: boolean; alerts: boolean; kinds: Kind[]; move: number };
export type Mail = { ready: boolean; sent?: string | null; failed?: string | null };
export type Brief = {
  settings: Settings;
  /** when the alerts were last looked at */
  seen: string | null;
  /** null before the first refresh that made one */
  brief: { at: string; /** the one being built up; null right after one was made, or when nothing is followed */ current: Issue | null; issues: Issue[]; alerts: Alert[]; mail: Mail } | null;
};

export const DAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
export const MOVES = [0.05, 0.1, 0.15];
export const KINDS: { id: Kind; label: string; what: string }[] = [
  { id: "results", label: "Results", what: "a company reports a quarter or a year" },
  { id: "news", label: "Major filings", what: "takeovers, late reports, write-downs, changes at the top" },
  { id: "price", label: "Share price moves", what: "since the refresh before" },
  { id: "margins", label: "Margins", what: "2 points or more for a company, 1 for a segment" },
  { id: "multiples", label: "Multiples", what: "15% or more for a company, 10% for a segment" },
  { id: "signals", label: "Early signals", what: "a new reading from a supplier or customer" },
];
export const GRADES: Record<Grade, string> = { strong: "Holds up in every check", possible: "Could be luck" };

export const load = () => get<Brief>("/api/brief");
export const saveSettings = (s: Settings) => send<Brief>("PUT", "/api/brief/settings", s);

/** "20 to 26 Dec", "28 Nov to 4 Dec" */
export function span(from: string, to: string): string {
  const [a, b] = [dayText(from), dayText(to)];
  if (a === b) return b;
  return `${a.split(" ")[1] === b.split(" ")[1] ? a.split(" ")[0] : a} to ${b}`;
}

/** The briefs to pick from, newest first: the one being built up counts only once there is something in it. */
export function issues(b: Brief["brief"]): { id: string; label: string; issue: Issue }[] {
  if (!b) return [];
  const past = b.issues.map((i) => ({ id: i.to, label: span(i.from, i.to), issue: i }));
  return b.current ? [...past.slice(0, 1), { id: "now", label: "So far since then", issue: b.current }, ...past.slice(1)] : past;
}

/** What an email setting does right now, in words. */
export function mailText(m: Mail | undefined, when: (iso: string) => string): string {
  if (!m?.ready && !m?.failed) return "Email is not set up yet, so the brief and the alerts show here only.";
  if (m.failed) return `The last email was not sent. ${m.failed}`;
  return m.sent ? `Last email sent ${when(m.sent)}.` : "Email is set up. Nothing was due yet.";
}

// ---- the count in the header

let count = 0;
let asked = false;
const listeners = new Set<() => void>();
const set = (n: number) => {
  count = n;
  listeners.forEach((f) => f());
};
export function useUnread(): number {
  useEffect(() => {
    if (!OWN || asked) return;
    asked = true;
    get<{ alerts: number }>("/api/brief/unread").then((r) => set(r.alerts), () => (asked = false));
  }, []);
  return useSyncExternalStore(
    (f) => (listeners.add(f), () => void listeners.delete(f)),
    () => count,
  );
}
export const markSeen = () => send<{ alerts: number }>("POST", "/api/brief/seen").then((r) => set(r.alerts));
