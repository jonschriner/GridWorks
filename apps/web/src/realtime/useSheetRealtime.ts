import { useCallback, useEffect, useRef, useState } from 'react';
import { SseParser, backoffDelay, type PresenceEvent, type PresenceUser, type SheetChangedEvent } from '@gridworks/shared';
import { api, clientId, streamHeaders, writeActivity } from '../api';

export type RealtimeStatus = 'connecting' | 'live' | 'reconnecting' | 'offline';

export interface SseHandlers {
  onMessage: (event: string, data: any) => void;
  /** Called after every successful (re)connection; `first` is false for reconnects. */
  onOpen: (first: boolean) => void;
  onStatus: (s: RealtimeStatus) => void;
  /** Return false to stop reconnecting (e.g. 401/403/404). */
  onHttpError: (status: number) => boolean;
}

/** fetch-based SSE client with exponential backoff; EventSource cannot send our auth headers. */
export function startSse(path: string, h: SseHandlers): () => void {
  const ac = new AbortController();
  let attempt = 0;
  let first = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const run = async () => {
    if (ac.signal.aborted) return;
    h.onStatus(first ? 'connecting' : 'reconnecting');
    try {
      const res = await fetch(path, { headers: { ...(await streamHeaders()), accept: 'text/event-stream' }, signal: ac.signal });
      if (!res.ok || !res.body) {
        if (!h.onHttpError(res.status)) return;
        throw new Error(`HTTP ${res.status}`);
      }
      attempt = 0;
      h.onStatus('live');
      h.onOpen(first);
      first = false;
      const parser = new SseParser();
      const dec = new TextDecoder();
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        for (const m of parser.feed(dec.decode(value, { stream: true }))) {
          try {
            h.onMessage(m.event, JSON.parse(m.data));
          } catch {
            // ignore malformed frames
          }
        }
      }
    } catch {
      if (ac.signal.aborted) return;
    }
    if (ac.signal.aborted) return;
    h.onStatus('reconnecting');
    timer = setTimeout(run, backoffDelay(attempt++));
  };
  void run();
  return () => {
    ac.abort();
    if (timer) clearTimeout(timer);
  };
}

interface Options {
  sheetId: string;
  me: string;
  /** What changed, so the caller can fetch just those rows; `null` means refetch everything. */
  refresh: (stillValid: () => boolean, changed: ChangedCells | null) => Promise<void>;
}

export interface ChangedCells {
  rowIds: string[];
  columnIds: string[];
}

const FLASH_MS = 1600;
const MAX_DELTA_ROWS = 200;

/** Live updates and presence for the open sheet. Never applies data while a local save is in flight. */
export function useSheetRealtime({ sheetId, me, refresh }: Options) {
  const [status, setStatus] = useState<RealtimeStatus>('connecting');
  const [others, setOthers] = useState<PresenceUser[]>([]);
  const [flash, setFlash] = useState<ReadonlySet<string>>(new Set());
  const [revoked, setRevoked] = useState(false);
  const conn = useRef<string | null>(null);
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;
  const timers = useRef<ReturnType<typeof setTimeout>[]>([]);
  const refreshTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dirty = useRef(false);
  const failures = useRef(0);
  const myCell = useRef<{ rowId: string; columnId: string } | null>(null);
  const sentCell = useRef<string>('null');
  const presenceTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const runRef = useRef<() => void>(() => undefined);
  const hint = useRef<{ rows: Set<string>; cols: Set<string> } | 'full'>({ rows: new Set(), cols: new Set() });

  const scheduleRefresh = useCallback((cells?: { rowId: string; columnId: string }[]) => {
    dirty.current = true;
    if (!cells) hint.current = 'full';
    else if (hint.current !== 'full') {
      for (const c of cells) {
        hint.current.rows.add(c.rowId);
        hint.current.cols.add(c.columnId);
      }
      if (hint.current.rows.size > MAX_DELTA_ROWS) hint.current = 'full';
    }
    if (!refreshTimer.current) refreshTimer.current = setTimeout(() => runRef.current(), 150);
  }, []);

  runRef.current = async () => {
    refreshTimer.current = null;
    if (writeActivity.inFlight > 0) {
      refreshTimer.current = setTimeout(() => runRef.current(), 300);
      return;
    }
    dirty.current = false;
    const startedAt = writeActivity.started;
    const h = hint.current;
    hint.current = { rows: new Set(), cols: new Set() };
    const changed = h === 'full' || !h.rows.size ? null : { rowIds: [...h.rows], columnIds: [...h.cols] };
    try {
      await refreshRef.current(() => writeActivity.started === startedAt && writeActivity.inFlight === 0, changed);
      failures.current = 0;
    } catch {
      // Offline or server hiccup: keep retrying with backoff so the view still converges.
      dirty.current = true;
      hint.current = 'full';
      refreshTimer.current = setTimeout(() => runRef.current(), backoffDelay(failures.current++, { baseMs: 1000, maxMs: 15000 }));
      return;
    }
    if (writeActivity.started !== startedAt || dirty.current) scheduleRefresh();
  };

  const sendPresence = useCallback(() => {
    presenceTimer.current = null;
    const id = conn.current;
    if (!id) return;
    const key = JSON.stringify(myCell.current);
    if (key === sentCell.current) return;
    sentCell.current = key;
    api.setPresence(sheetId, id, myCell.current).catch(() => {
      sentCell.current = 'unsent';
    });
  }, [sheetId]);

  const setMyCell = useCallback(
    (cell: { rowId: string; columnId: string } | null) => {
      myCell.current = cell;
      if (!presenceTimer.current) presenceTimer.current = setTimeout(sendPresence, 120);
    },
    [sendPresence],
  );

  useEffect(() => {
    setRevoked(false);
    const stop = startSse(`/api/sheets/${encodeURIComponent(sheetId)}/events`, {
      onStatus: setStatus,
      onOpen: (first) => {
        sentCell.current = 'unsent';
        if (!first) scheduleRefresh();
      },
      onHttpError: (code) => {
        if (code === 401 || code === 403 || code === 404) {
          setStatus('offline');
          return false;
        }
        return true;
      },
      onMessage: (event, data) => {
        if (event === 'hello') {
          conn.current = data.connectionId;
          setOthers((data.presence as PresenceUser[]).filter((u) => u.connectionId !== data.connectionId));
          if (myCell.current) setMyCell(myCell.current);
        } else if (event === 'presence') {
          setOthers((data as PresenceEvent).users.filter((u) => u.connectionId !== conn.current));
        } else if (event === 'change') {
          const ev = data as SheetChangedEvent;
          // Our own writes are already applied locally; other tabs of the same user are not.
          if (ev.origin && ev.origin === clientId) return;
          const cellChanges = ev.changes.filter((c) => c.rowId && c.columnId && c.action === 'cell.update').map((c) => ({ rowId: c.rowId!, columnId: c.columnId! }));
          const keys = cellChanges.map((c) => `${c.rowId}:${c.columnId}`);
          if (keys.length) {
            setFlash((f) => new Set([...f, ...keys]));
            timers.current.push(setTimeout(() => setFlash((f) => new Set([...f].filter((k) => !keys.includes(k)))), FLASH_MS));
          }
          scheduleRefresh(!ev.truncated && cellChanges.length === ev.changes.length ? cellChanges : undefined);
        } else if (event === 'revoked') {
          setRevoked(true);
          setStatus('offline');
        }
      },
    });
    return () => {
      stop();
      conn.current = null;
      setOthers([]);
      timers.current.forEach(clearTimeout);
      timers.current = [];
      if (refreshTimer.current) clearTimeout(refreshTimer.current);
      refreshTimer.current = null;
      if (presenceTimer.current) clearTimeout(presenceTimer.current);
      presenceTimer.current = null;
    };
  }, [sheetId, me, scheduleRefresh, setMyCell]);

  return { status, others, flash, revoked, setMyCell };
}
