// The weekly brief and the alerts. The refresh on GitHub makes them (backend brief.py) and leaves them in KV; the user's settings
// and last look are kept here, and checked as the backend checks them.
import { followed, get, now, put, Refused, type Kind, type Sql } from "./lists";

const KINDS = ["results", "news", "price", "margins", "multiples", "signals"];
const MOVES = [0.05, 0.1, 0.15];
export type Settings = { day: number; weekly: boolean; alerts: boolean; kinds: string[]; move: number };
const DEFAULTS: Settings = { day: 5, weekly: true, alerts: true, kinds: KINDS, move: 0.1 };

export const settings = (sql: Sql): Settings => ({ ...DEFAULTS, ...get<Partial<Settings>>(sql, "brief") });
export const seen = (sql: Sql) => get<string>(sql, "alerts_seen");
export const markSeen = (sql: Sql) => put(sql, "alerts_seen", now());

export function changeSettings(sql: Sql, body: Record<string, unknown>) {
  const s = { ...settings(sql), ...Object.fromEntries(Object.entries(body).filter(([k, v]) => k in DEFAULTS && v != null)) } as Settings;
  const ok =
    Number.isInteger(s.day) && s.day >= 0 && s.day <= 6 && typeof s.weekly === "boolean" && typeof s.alerts === "boolean" && Array.isArray(s.kinds) && s.kinds.every((k) => KINDS.includes(k)) && MOVES.includes(s.move);
  if (!ok) throw new Refused(422, "These settings of the brief can't be used.");
  put(sql, "brief", { ...s, kinds: KINDS.filter((k) => s.kinds.includes(k)) } satisfies Settings);
}

/** What the refresh needs to know of the user: what to watch, what to send, and where the links in an email lead. */
export const noted = (sql: Sql, url: string): { items: [Kind, string][]; brief: Settings; url: string } => ({ items: followed(sql), brief: settings(sql), url });

type State = { shown?: { alerts: { at: string }[] } } | null;
export const view = (sql: Sql, state: State) => ({ settings: settings(sql), seen: seen(sql), brief: state?.shown ?? null });
export const unread = (sql: Sql, state: State) => ({ alerts: (state?.shown?.alerts ?? []).filter((a) => a.at > (seen(sql) ?? "")).length });
