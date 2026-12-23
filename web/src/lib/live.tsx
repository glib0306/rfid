import React, { createContext, useContext, useEffect, useRef, useState } from 'react';
import { getToken } from './api';
import { useAuth } from './auth';

export interface LiveMessage<T = any> { event: string; data: T; at: string }
type Listener = (m: LiveMessage) => void;

interface LiveState { connected: boolean; subscribe: (l: Listener) => () => void }
const Ctx = createContext<LiveState>({ connected: false, subscribe: () => () => undefined });

/** One WebSocket per tab (SRS 6.8); reconnects with backoff. */
export function LiveProvider({ children }: { children: React.ReactNode }) {
  const { user } = useAuth();
  const [connected, setConnected] = useState(false);
  const listeners = useRef(new Set<Listener>());

  useEffect(() => {
    if (!user) return;
    let ws: WebSocket | null = null;
    let stopped = false;
    let retry = 0;
    let timer: number | undefined;
    const connect = () => {
      const proto = location.protocol === 'https:' ? 'wss' : 'ws';
      ws = new WebSocket(`${proto}://${location.host}/ws/v1?token=${encodeURIComponent(getToken() || '')}`);
      ws.onopen = () => { retry = 0; setConnected(true); };
      ws.onmessage = (e) => {
        try {
          const m = JSON.parse(e.data) as LiveMessage;
          listeners.current.forEach((l) => l(m));
        } catch { /* ignore malformed */ }
      };
      ws.onclose = () => {
        setConnected(false);
        if (stopped) return;
        retry = Math.min(retry + 1, 6);
        timer = window.setTimeout(connect, 500 * 2 ** retry);
      };
    };
    connect();
    return () => { stopped = true; window.clearTimeout(timer); if (ws) ws.close(); };
  }, [user]);

  const subscribe = (l: Listener) => { listeners.current.add(l); return () => { listeners.current.delete(l); }; };
  return <Ctx.Provider value={{ connected, subscribe }}>{children}</Ctx.Provider>;
}

export const useLiveStatus = () => useContext(Ctx).connected;

/** Calls handler for live events whose name is in `events` (or all events if omitted). */
export function useLive(handler: Listener, events?: string[]) {
  const { subscribe } = useContext(Ctx);
  const ref = useRef(handler);
  ref.current = handler;
  const key = events ? events.join(',') : '*';
  useEffect(() => subscribe((m) => { if (!events || events.includes(m.event)) ref.current(m); }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [subscribe, key]);
}
