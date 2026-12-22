// A segment drawn as a flat-top hexagon: used by the before/after strip and the network view.
import type { CSSProperties, ReactNode } from "react";
import { hexHeight, type Point } from "./flows";

const GAP = 2.5; // space between neighbours in a honeycomb

/** Font size at which the longest word of a segment name fits across a hexagon of side `s` without breaking. */
export function nameSize(name: string, s: number, base = 12): number {
  const longest = Math.max(...name.split(/[\s-]+/).map((w) => w.length));
  return Math.max(9.5, Math.min(base, (2 * s * 0.84) / (longest * 0.6)));
}

export function Hex(p: {
  at: Point;
  s: number;
  cls?: string;
  fill?: string;
  ink?: string;
  title?: string;
  label?: string;
  pressed?: boolean;
  onClick?: () => void;
  onHover?: (on: boolean) => void;
  name: string;
  children?: ReactNode; // the line under the name
  dot?: string; // colour of a category dot above the name
}) {
  const { s } = p;
  const h = hexHeight(s);
  const r = s - GAP;
  const pts = [0, 60, 120, 180, 240, 300]
    .map((a) => `${(s + r * Math.cos((a * Math.PI) / 180)).toFixed(1)},${(h / 2 + r * Math.sin((a * Math.PI) / 180)).toFixed(1)}`)
    .join(" ");
  const style: CSSProperties = { left: p.at.x - s, top: p.at.y - h / 2, width: 2 * s, height: h, color: p.ink };
  const inner = (
    <>
      <svg width={2 * s} height={h} aria-hidden="true">
        <polygon points={pts} style={p.fill ? { fill: p.fill } : undefined} />
      </svg>
      <span className="hx-in">
        {p.dot && <i style={{ background: p.dot }} />}
        <b style={{ fontSize: nameSize(p.name, s) }}>{p.name}</b>
        <small>{p.children}</small>
      </span>
    </>
  );
  const cls = `hx ${p.cls ?? ""}`;
  if (!p.onClick)
    return (
      <div className={cls} style={style} title={p.title}>
        {inner}
      </div>
    );
  return (
    <button className={cls} style={style} title={p.title} aria-label={p.label} aria-pressed={p.pressed} onClick={p.onClick}
      onMouseEnter={() => p.onHover?.(true)} onMouseLeave={() => p.onHover?.(false)} onFocus={() => p.onHover?.(true)} onBlur={() => p.onHover?.(false)}>
      {inner}
    </button>
  );
}

/** A curve from the right side of one hexagon to the left side of another. When the buyer is not to the right it bows
 *  over or under instead, staying within `margin` of a drawing of height `height`. */
export function curve(a: Point, b: Point, s: number, height = Infinity, margin = 40): string {
  const x1 = a.x + s;
  const x2 = b.x - s;
  if (x2 >= x1 - s * 0.4) {
    const c = Math.max(s * 0.5, (x2 - x1) / 2);
    return `M${x1},${a.y}C${x1 + c},${a.y} ${x2 - c},${b.y} ${x2},${b.y}`;
  }
  const h = hexHeight(s) * 0.45;
  const down = b.y >= a.y ? 1 : -1;
  const dip = Math.max(-margin, Math.min(height + margin, Math.max(a.y * down, b.y * down) * down + down * h * 2.2));
  return `M${a.x},${a.y + down * h}C${a.x},${dip} ${b.x},${dip} ${b.x},${b.y + down * h}`;
}
