// Breadcrumb trail of visited pages, kept in step with the browser's history stack.
// React Router stores the position of each entry in history.state.idx; the trail mirrors that stack.

export type Entry = { url: string; label: string };
export type Trail = { entries: Entry[]; idx: number };
export type NavType = "PUSH" | "POP" | "REPLACE";

export const empty: Trail = { entries: [], idx: -1 };
const MAX = 50;

export function record(t: Trail, type: NavType, idx: number, url: string): Trail {
  const entries = t.entries.slice();
  const keep = (i: number) => (entries[i]?.url === url ? entries[i].label : "");
  if (type === "PUSH") {
    // a new page after going back drops the pages ahead, like a browser
    const next = entries.slice(0, idx);
    next[idx] = { url, label: "" };
    return trim({ entries: next, idx });
  }
  // a replace refines the same page's URL (e.g. adds the focus company), so its label stays until the page
  // names itself again; back/forward keeps a label only when it lands on the same URL
  entries[idx] = { url, label: type === "REPLACE" ? (entries[idx]?.label ?? "") : keep(idx) };
  for (let i = 0; i < idx; i++) entries[i] ??= { url: "", label: "" };
  return trim({ entries, idx });
}

export function label(t: Trail, idx: number, text: string): Trail {
  if (!t.entries[idx] || t.entries[idx].label === text) return t;
  const entries = t.entries.slice();
  entries[idx] = { ...entries[idx], label: text };
  return { ...t, entries };
}

function trim(t: Trail): Trail {
  if (t.entries.length <= MAX) return t;
  // keep indexes aligned with history.state.idx: blank out the oldest instead of shifting
  const cut = t.entries.length - MAX;
  return { ...t, entries: t.entries.map((e, i) => (i < cut ? { url: "", label: "" } : e)) };
}

/** The last `n` real entries, with their positions, for display. */
export function visible(t: Trail, n = 7): { entry: Entry; pos: number }[] {
  return t.entries
    .map((entry, pos) => ({ entry, pos }))
    .filter((x) => x.entry.url)
    .slice(-n);
}
