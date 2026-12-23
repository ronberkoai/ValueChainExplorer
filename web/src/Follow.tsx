// The star that follows a company or segment, and the count of new filings in the header.
import { useEffect, useRef, useState } from "react";
import { STATIC } from "./static";
import { addList, follow, listsWith, unfollow, useWatch, type Kind } from "./watch";

export const STAR = "M12 3.5l2.7 5.4 6 .9-4.3 4.2 1 5.9-5.4-2.8-5.4 2.8 1-5.9L3.3 9.8l6-.9z";

export function NewCount() {
  const w = useWatch();
  if (!w?.new) return null;
  return (
    <span className="wcount" title={`${w.new} new ${w.new === 1 ? "filing" : "filings"} from companies you follow`}>
      {w.new > 99 ? "99+" : w.new}
      <span className="vh"> new {w.new === 1 ? "filing" : "filings"}</span>
    </span>
  );
}

/** One list: the star switches it. Several: it opens the lists to pick from. */
export default function Follow({ kind, id }: { kind: Kind; id: string }) {
  const w = useWatch();
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => setOpen(false), [id]);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent | KeyboardEvent) => {
      if (e instanceof KeyboardEvent ? e.key === "Escape" : !ref.current?.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener("mousedown", close);
    window.addEventListener("keydown", close);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("keydown", close);
    };
  }, [open]);
  if (STATIC || !w) return null;
  const on = listsWith(w, kind, id);
  const run = (p: Promise<unknown>) => {
    setError(null);
    p.catch((e: Error) => setError(e.message));
  };
  const toggle = (list: number) => run(on.includes(list) ? unfollow(list, kind, id) : follow(list, kind, id));
  const several = w.lists.length > 1;
  return (
    <span className="follow" ref={ref}>
      <button className="chip" aria-pressed={several ? undefined : on.length > 0} aria-expanded={several ? open : undefined} data-on={on.length > 0 || undefined} onClick={() => (several ? setOpen(!open) : toggle(w.lists[0].id))}>
        <svg width="15" height="15" viewBox="0 0 24 24" fill={on.length ? "currentColor" : "none"} stroke="currentColor" strokeWidth="2" strokeLinejoin="round" aria-hidden="true">
          <path d={STAR} />
        </svg>
        {on.length ? "Following" : "Follow"}
      </button>
      {open && (
        <span className="wpop" role="group" aria-label="Watchlists">
          {w.lists.map((l) => (
            <label key={l.id}>
              <input type="checkbox" checked={on.includes(l.id)} onChange={() => toggle(l.id)} />
              {l.name}
            </label>
          ))}
          <NameForm label="New list" onName={async (n) => follow(await addList(n), kind, id)} />
        </span>
      )}
      {error && (
        <span className="werr" role="alert">
          {error}
        </span>
      )}
    </span>
  );
}

/** A field for a list's name; keeps the name and says what is wrong when the server refuses it. */
export function NameForm({ label, value = "", onName, onCancel }: { label: string; value?: string; onName: (name: string) => Promise<unknown>; onCancel?: () => void }) {
  const [name, setName] = useState(value);
  const [error, setError] = useState<string | null>(null);
  return (
    <form
      className="wname"
      onSubmit={(e) => {
        e.preventDefault();
        setError(null);
        onName(name).then(
          () => setName(""),
          (x: Error) => setError(x.message),
        );
      }}
    >
      <input aria-label={label} placeholder={label} value={name} maxLength={60} required autoFocus={!!onCancel} onChange={(e) => setName(e.target.value)} />
      <button className="chip">{value ? "Save" : "Add"}</button>
      {onCancel && (
        <button type="button" className="chip" onClick={onCancel}>
          Cancel
        </button>
      )}
      {error && (
        <span className="werr" role="alert">
          {error}
        </span>
      )}
    </form>
  );
}
