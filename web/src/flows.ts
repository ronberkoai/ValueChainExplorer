// The value chain as a network: who supplies whom, with optional mediators, supporting suppliers and loops.
// The API gives flows between leaf segments (backend flows.py); everything here is derived from them in the browser.
import type { FiledLink, Flow, Model, ModelLink } from "./api";

/** All flows between two segments at one resolution, merged. */
export type Edge = {
  from: string;
  to: string;
  /** "enable" only when nothing in it becomes part of what the buyer sells (tools, freight, credit, space) */
  kind: Flow["kind"];
  what: string[];
  /** segments that part of this flow goes through; the rest is direct */
  via: string[];
  /** when a mediator is used */
  notes: string[];
  /** one leg of a route through an optional mediator; the seller and buyer can also deal direct */
  optional: boolean;
};
export type Graph = { level: number; nodes: Map<string, ModelLink>; edges: Edge[]; up: Map<string, Edge[]>; down: Map<string, Edge[]> };

const add = (xs: string[], x: string | null | undefined) => {
  if (x && !xs.includes(x)) xs.push(x);
};

/** The segment at `level` that holds a segment, or null when it has none there. */
export function ancestorAt(m: Pick<Model, "links">, level: number) {
  const byId = new Map(m.links.map((l) => [l.id, l]));
  return (id: string): string | null => {
    let l = byId.get(id);
    while (l && l.level > level) l = l.parent_id ? byId.get(l.parent_id) : undefined;
    return l?.level === level ? l.id : null;
  };
}

/** Roll the leaf flows up to `level`. Flows inside one segment at that level disappear. */
export function graph(m: Pick<Model, "links" | "flows">, level: number): Graph {
  const at = ancestorAt(m, level);
  const edges = new Map<string, Edge>();
  const put = (from: string, to: string, f: Flow, via: string[], optional: boolean) => {
    if (from === to) return;
    const key = `${from}>${to}`;
    let e = edges.get(key);
    if (!e) edges.set(key, (e = { from, to, kind: f.kind, what: [], via: [], notes: [], optional }));
    if (f.kind === "supply") e.kind = "supply";
    e.optional &&= optional;
    add(e.what, f.what);
    if (via.length || optional) add(e.notes, f.note);
    via.forEach((v) => add(e.via, v));
  };
  for (const f of m.flows ?? []) {
    const from = at(f.from);
    const to = at(f.to);
    if (!from || !to || from === to) continue;
    const via = [...new Set(f.via.map(at))].filter((v): v is string => !!v && v !== from && v !== to);
    put(from, to, f, via, false);
    for (const v of via) {
      put(from, v, f, [], true);
      put(v, to, f, [], true);
    }
  }
  const nodes = new Map(m.links.filter((l) => l.level === level).map((l) => [l.id, l]));
  const up = new Map<string, Edge[]>();
  const down = new Map<string, Edge[]>();
  for (const id of nodes.keys()) {
    up.set(id, []);
    down.set(id, []);
  }
  for (const e of edges.values()) {
    up.get(e.to)!.push(e);
    down.get(e.from)!.push(e);
  }
  // supplies before supporting inputs, then the largest segments first
  const rank = (e: Edge, other: string) => (e.kind === "supply" ? 1e18 : 0) + (nodes.get(other)?.pool_usd ?? 0);
  for (const es of up.values()) es.sort((a, b) => rank(b, b.from) - rank(a, a.from));
  for (const es of down.values()) es.sort((a, b) => rank(b, b.to) - rank(a, a.to));
  return { level, nodes, edges: [...edges.values()], up, down };
}

/** Customer links from filings between two segments, strongest first. */
export type FiledEdge = { from: string; to: string; links: FiledLink[] };
/** Roll the customer links between companies up to `level`. Links inside one segment keep from === to. */
export function filedEdges(m: Pick<Model, "links" | "customers">, level: number): Map<string, FiledEdge> {
  const at = ancestorAt(m, level);
  const out = new Map<string, FiledEdge>();
  for (const l of m.customers?.links ?? []) {
    const from = at(l.from);
    const to = at(l.to);
    if (!from || !to) continue;
    const key = `${from}>${to}`;
    const e = out.get(key);
    if (e) e.links.push(l);
    else out.set(key, { from, to, links: [l] });
  }
  for (const e of out.values()) e.links.sort((a, b) => b.share - a.share);
  return out;
}

/** What sits before and after a segment. A mediator that only ever stands between it and a direct partner is listed
 *  as a mediator, not as a partner of its own. */
export function around(g: Graph, id: string) {
  const split = (edges: Edge[], other: (e: Edge) => string) => {
    const between = new Set(edges.flatMap((e) => e.via));
    const isMediator = (e: Edge) => e.optional && between.has(other(e));
    return { direct: edges.filter((e) => !isMediator(e)), mediators: edges.filter(isMediator) };
  };
  const up = split(g.up.get(id) ?? [], (e) => e.from);
  const down = split(g.down.get(id) ?? [], (e) => e.to);
  const all = [...(g.up.get(id) ?? []), ...(g.down.get(id) ?? [])];
  return { up, down, optional: all.length > 0 && all.every((e) => e.optional) };
}

/** Every segment upstream or downstream of `id`, with the number of steps to it. Follows supplies, not supporting inputs. */
export function reach(g: Graph, id: string, dir: "up" | "down"): Map<string, number> {
  const seen = new Map([[id, 0]]);
  const queue = [id];
  for (let i = 0; i < queue.length; i++) {
    for (const e of g[dir].get(queue[i]) ?? []) {
      const next = dir === "up" ? e.from : e.to;
      if (e.kind !== "supply" || seen.has(next)) continue;
      seen.set(next, seen.get(queue[i])! + 1);
      queue.push(next);
    }
  }
  seen.delete(id);
  return seen;
}

/** Up to `max` routes from one segment to another along the flows, shortest first: the shortest ones and those one
 *  step longer (such as the same route through a mediator). Supplies only, unless only supporting inputs connect them. */
export function routes(g: Graph, from: string, to: string, max = 5): string[][] {
  const search = (use: (e: Edge) => boolean): string[][] => {
    // steps left to the target, so the search never walks into a dead end
    const left = new Map([[to, 0]]);
    const queue = [to];
    for (let i = 0; i < queue.length; i++)
      for (const e of g.up.get(queue[i]) ?? [])
        if (use(e) && !left.has(e.from)) {
          left.set(e.from, left.get(queue[i])! + 1);
          queue.push(e.from);
        }
    const best = left.get(from);
    if (best === undefined || from === to) return [];
    const out: string[][] = [];
    for (const limit of [best, best + 1]) {
      const walk = (path: string[]) => {
        if (out.length >= max) return;
        const here = path[path.length - 1];
        if (here === to) {
          if (path.length - 1 === limit) out.push(path);
          return;
        }
        for (const e of g.down.get(here) ?? []) {
          const rest = left.get(e.to);
          if (use(e) && rest !== undefined && path.length + rest <= limit && !path.includes(e.to)) walk([...path, e.to]);
        }
      };
      walk([from]);
    }
    return out;
  };
  const supply = search((e) => e.kind === "supply");
  return supply.length ? supply : search(() => true);
}

/** Position of each segment from upstream (0) to downstream, solved so that buyers sit about one step after their
 *  sellers. Unlike counting steps, it is well defined when flows branch, skip a mediator or loop back. */
export function stages(g: Graph): Map<string, number> {
  const pulls = new Map<string, { other: string; gap: number; w: number }[]>([...g.nodes.keys()].map((id) => [id, []]));
  for (const e of g.edges) {
    const gap = e.via.length ? 2 : 1; // leave room for the mediator in between
    const w = e.kind === "supply" ? 1 : 0.25;
    pulls.get(e.to)!.push({ other: e.from, gap, w });
    pulls.get(e.from)!.push({ other: e.to, gap: -gap, w });
  }
  const x = new Map([...g.nodes.keys()].map((id) => [id, 0]));
  for (let i = 0; i < 400; i++) {
    let moved = 0;
    for (const [id, ps] of pulls) {
      if (!ps.length) continue;
      const total = ps.reduce((s, p) => s + p.w, 0);
      const next = ps.reduce((s, p) => s + p.w * (x.get(p.other)! + p.gap), 0) / total;
      moved = Math.max(moved, Math.abs(next - x.get(id)!));
      x.set(id, next);
    }
    if (moved < 1e-4) break;
  }
  const lo = Math.min(...x.values());
  return new Map([...x].map(([id, v]) => [id, Math.round(v - lo)]));
}

export type Point = { x: number; y: number };
export const hexHeight = (s: number) => Math.sqrt(3) * s;

/** Offsets for `n` flat-top hexagons of side `s` packed as a honeycomb, at most `rows` to a column. Columns run away
 *  from x = 0 in direction `dir`; y is centred on 0. */
export function honeycomb(n: number, s: number, rows: number, dir: 1 | -1 = 1): Point[] {
  const h = hexHeight(s);
  if (n <= rows) return Array.from({ length: n }, (_, i) => ({ x: 0, y: (i - (n - 1) / 2) * h }));
  return Array.from({ length: n }, (_, i) => {
    const col = Math.floor(i / rows);
    const row = i % rows;
    return { x: dir * col * 1.5 * s, y: (row - (rows - 1) / 2 + (col % 2 ? 0.25 : -0.25)) * h };
  });
}

export type Placed = Map<string, Point>;
/** The network drawing: one honeycomb block per stage, left to right, ordered so that connected segments sit level. */
export function networkLayout(g: Graph, s: number, rows: number): { at: Placed; width: number; height: number } {
  const stage = stages(g);
  const cols: string[][] = [];
  for (const id of g.nodes.keys()) (cols[stage.get(id)!] ??= []).push(id);
  const blocks = cols.filter(Boolean);
  const pos = new Map<string, number>(); // vertical position within the block, 0..1
  const settle = (b: string[]) => b.forEach((id, i) => pos.set(id, (i + 0.5) / b.length));
  blocks.forEach(settle);
  for (let sweep = 0; sweep < 8; sweep++) {
    for (const b of sweep % 2 ? [...blocks].reverse() : blocks) {
      const mean = new Map(
        b.map((id) => {
          const ys = [...g.up.get(id)!.map((e) => pos.get(e.from)!), ...g.down.get(id)!.map((e) => pos.get(e.to)!)];
          return [id, ys.length ? ys.reduce((a, y) => a + y, 0) / ys.length : pos.get(id)!];
        }),
      );
      b.sort((p, q) => mean.get(p)! - mean.get(q)!);
      settle(b);
    }
  }
  const h = hexHeight(s);
  const at: Placed = new Map();
  let x = s;
  let top = 0;
  for (const b of blocks) {
    const ncol = Math.ceil(b.length / rows);
    const spots = honeycomb(b.length, s, Math.min(rows, Math.ceil(b.length / ncol)));
    // fill the honeycomb by height, so the order survives the wrap into several columns
    spots.sort((p, q) => p.y - q.y || p.x - q.x).forEach((p, i) => at.set(b[i], { x: x + p.x, y: p.y }));
    top = Math.max(top, ...spots.map((p) => Math.abs(p.y) + h / 2));
    x += Math.max(...spots.map((p) => p.x)) + 2 * s + s * 0.8;
  }
  for (const p of at.values()) p.y += top;
  return { at, width: x - s * 1.8, height: 2 * top };
}
