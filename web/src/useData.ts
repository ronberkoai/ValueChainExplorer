import { useEffect, useState } from "react";

const cache = new Map<string, unknown>();

/** Fetch once per key and keep the result for the session (data changes only on ingest). */
export function useData<T>(key: string | null, load: () => Promise<T>) {
  const [state, setState] = useState<{ key: string | null; data?: T; error?: string }>(() => ({
    key,
    data: key ? (cache.get(key) as T | undefined) : undefined,
  }));
  useEffect(() => {
    if (!key) return;
    if (cache.has(key)) {
      setState({ key, data: cache.get(key) as T });
      return;
    }
    let live = true;
    setState((s) => ({ key, data: s.key === key ? s.data : undefined }));
    load().then(
      (data) => {
        cache.set(key, data);
        if (live) setState({ key, data });
      },
      (e: Error) => live && setState({ key, error: e.message }),
    );
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  const fresh = state.key === key;
  return { data: fresh ? state.data : undefined, error: fresh ? state.error : undefined, stale: state.data };
}
