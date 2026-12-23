import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from './api';
import { useLive } from './live';

type Query = Record<string, string | number | boolean | undefined | null>;

/**
 * Loads an API resource. Reloads when the path/query change, every `refreshMs` if given,
 * and (throttled) when one of `liveEvents` arrives on the WebSocket.
 */
export function useApi<T>(path: string | null, opts: { query?: Query; refreshMs?: number; liveEvents?: string[] } = {}) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const qkey = JSON.stringify(opts.query || {});
  const seq = useRef(0);

  const reload = useCallback(async () => {
    if (!path) return;
    const my = ++seq.current;
    setLoading(true);
    try {
      const d = await api<T>(path, { query: JSON.parse(qkey) });
      if (my === seq.current) { setData(d); setError(null); }
    } catch (e) {
      if (my === seq.current) setError((e as Error).message);
    } finally {
      if (my === seq.current) setLoading(false);
    }
  }, [path, qkey]);

  useEffect(() => { void reload(); }, [reload]);
  useEffect(() => {
    if (!opts.refreshMs) return;
    const t = window.setInterval(() => void reload(), opts.refreshMs);
    return () => window.clearInterval(t);
  }, [reload, opts.refreshMs]);

  const pending = useRef<number | undefined>(undefined);
  useLive(() => {
    if (pending.current) return;
    pending.current = window.setTimeout(() => { pending.current = undefined; void reload(); }, 2000);
  }, opts.liveEvents || ['__none__']);
  useEffect(() => () => window.clearTimeout(pending.current), []);

  return { data, error, loading, reload, setData };
}

/** Hash-based routing: #/students -> 'students'. No router dependency needed. */
export function useRoute(): [string, (r: string) => void] {
  const read = () => window.location.hash.replace(/^#\/?/, '').split('?')[0] || 'dashboard';
  const [route, setRoute] = useState(read);
  useEffect(() => {
    const on = () => setRoute(read());
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  return [route, (r: string) => { window.location.hash = `/${r}`; }];
}
