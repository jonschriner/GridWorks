import { randomUUID } from 'node:crypto';
import { presenceColor, type PresenceEvent, type PresenceUser, type SheetChange, type SheetChangedEvent } from '@gridworks/shared';
import type { MutationBus, MutationEvent } from '../db/index.js';

/**
 * Transport-agnostic publish/subscribe. The in-memory implementation is enough for a single API process;
 * a multi-instance deployment would implement this interface over Postgres LISTEN/NOTIFY or Redis.
 */
export interface PubSub {
  publish(topic: string, message: unknown): void;
  subscribe(topic: string, handler: (message: unknown) => void): () => void;
}

export class InMemoryPubSub implements PubSub {
  private readonly topics = new Map<string, Set<(m: unknown) => void>>();
  publish(topic: string, message: unknown): void {
    for (const h of [...(this.topics.get(topic) ?? [])]) {
      try {
        h(message);
      } catch {
        // one broken subscriber must not stop the others
      }
    }
  }
  subscribe(topic: string, handler: (m: unknown) => void): () => void {
    let set = this.topics.get(topic);
    if (!set) this.topics.set(topic, (set = new Set()));
    set.add(handler);
    return () => {
      set!.delete(handler);
      if (!set!.size) this.topics.delete(topic);
    };
  }
}

/** One open event stream (SSE connection) of one user. */
export interface Subscriber {
  readonly id: string;
  readonly email: string;
  readonly displayName: string;
  send(event: string, data: unknown): void;
  close(): void;
}

export interface HubOptions {
  /** Writes to the same sheet within this window are merged into one event. */
  coalesceMs?: number;
  maxChangesPerEvent?: number;
  now?: () => Date;
}

const MAX_CELL_ID = 100;

interface Pending {
  changes: SheetChange[];
  total: number;
  actor: string;
  via: string;
  /** Set only while every merged write came from the same client tab. */
  origin: string | null;
  timer: ReturnType<typeof setTimeout>;
}

export class RealtimeHub {
  private readonly viewers = new Map<string, Map<string, { sub: Subscriber; cell: PresenceUser['cell'] }>>();
  private readonly topicUnsubs = new Map<string, () => void>();
  private readonly pending = new Map<string, Pending>();
  private readonly accessListeners = new Set<() => void>();
  private accessTimer: ReturnType<typeof setTimeout> | null = null;
  private seq = 0;
  private closed = false;
  private readonly coalesceMs: number;
  private readonly maxChanges: number;
  private readonly now: () => Date;

  constructor(
    private readonly pubsub: PubSub = new InMemoryPubSub(),
    opts: HubOptions = {},
  ) {
    this.coalesceMs = opts.coalesceMs ?? 40;
    this.maxChanges = opts.maxChangesPerEvent ?? 200;
    this.now = opts.now ?? (() => new Date());
  }

  /** Turn every write reported on the database's mutation bus into a coalesced `sheet.changed` push. */
  attach(bus: MutationBus): () => void {
    return bus.subscribe((events) => this.onMutations(events));
  }

  /** Called when sharing or deletion may have changed who is allowed to listen; the route re-checks its streams. */
  onAccessMayHaveChanged(fn: () => void): () => void {
    this.accessListeners.add(fn);
    return () => this.accessListeners.delete(fn);
  }

  private onMutations(events: MutationEvent[]): void {
    if (this.closed) return;
    let accessChanged = false;
    for (const e of events) {
      if (e.action.startsWith('share.') || e.action === 'sheet.delete') accessChanged = true;
      if (e.sheetId.startsWith('workspace:')) continue;
      let p = this.pending.get(e.sheetId);
      if (!p) {
        const sheetId = e.sheetId;
        p = { changes: [], total: 0, actor: e.userEmail, via: e.via ?? 'app', origin: e.origin ?? null, timer: setTimeout(() => this.flush(sheetId), this.coalesceMs) };
        p.timer.unref?.();
        this.pending.set(e.sheetId, p);
      } else if (p.origin !== (e.origin ?? null)) p.origin = null;
      p.total++;
      if (p.changes.length < this.maxChanges) p.changes.push({ action: e.action, rowId: e.rowId ?? null, columnId: e.columnId ?? null });
      if (p.actor !== e.userEmail) p.actor = e.userEmail;
    }
    if (accessChanged && !this.accessTimer) {
      this.accessTimer = setTimeout(() => {
        this.accessTimer = null;
        for (const fn of [...this.accessListeners]) fn();
      }, this.coalesceMs + 20);
      this.accessTimer.unref?.();
    }
  }

  private flush(sheetId: string): void {
    const p = this.pending.get(sheetId);
    if (!p) return;
    this.pending.delete(sheetId);
    const event: SheetChangedEvent = {
      type: 'sheet.changed',
      sheetId,
      seq: ++this.seq,
      at: this.now().toISOString(),
      actor: p.actor,
      via: p.via,
      ...(p.origin ? { origin: p.origin } : null),
      changes: p.changes,
      truncated: p.total > p.changes.length,
    };
    this.pubsub.publish(`sheet:${sheetId}`, event);
  }

  get currentSeq(): number {
    return this.seq;
  }

  /** Register a stream for a sheet; returns the unsubscribe function. Callers must have authorised `sub` for the sheet. */
  join(sheetId: string, sub: Subscriber): () => void {
    let room = this.viewers.get(sheetId);
    if (!room) this.viewers.set(sheetId, (room = new Map()));
    room.set(sub.id, { sub, cell: null });
    if (!this.topicUnsubs.has(sheetId)) {
      this.topicUnsubs.set(
        sheetId,
        this.pubsub.subscribe(`sheet:${sheetId}`, (m) => {
          for (const v of this.viewers.get(sheetId)?.values() ?? []) v.sub.send('change', m);
        }),
      );
    }
    this.broadcastPresence(sheetId);
    return () => this.leave(sheetId, sub.id);
  }

  leave(sheetId: string, id: string): void {
    const room = this.viewers.get(sheetId);
    if (!room?.delete(id)) return;
    if (!room.size) {
      this.viewers.delete(sheetId);
      this.topicUnsubs.get(sheetId)?.();
      this.topicUnsubs.delete(sheetId);
    } else {
      this.broadcastPresence(sheetId);
    }
  }

  presence(sheetId: string): PresenceUser[] {
    return [...(this.viewers.get(sheetId)?.values() ?? [])].map(({ sub, cell }) => ({
      connectionId: sub.id,
      email: sub.email,
      displayName: sub.displayName,
      color: presenceColor(sub.email),
      cell,
    }));
  }

  /** Returns false when the connection is not an open stream of `email` on this sheet. */
  setCell(sheetId: string, connectionId: string, email: string, cell: PresenceUser['cell']): boolean {
    const v = this.viewers.get(sheetId)?.get(connectionId);
    if (!v || v.sub.email !== email) return false;
    if (cell && (cell.rowId.length > MAX_CELL_ID || cell.columnId.length > MAX_CELL_ID)) return false;
    v.cell = cell;
    this.broadcastPresence(sheetId);
    return true;
  }

  private broadcastPresence(sheetId: string): void {
    const event: PresenceEvent = { type: 'presence', sheetId, users: this.presence(sheetId) };
    for (const v of this.viewers.get(sheetId)?.values() ?? []) v.sub.send('presence', event);
  }

  /** Per-user channel (notification bell). */
  subscribeUser(email: string, handler: (event: unknown) => void): () => void {
    return this.pubsub.subscribe(`user:${email}`, handler);
  }

  publishUser(email: string, event: unknown): void {
    this.pubsub.publish(`user:${email}`, event);
  }

  newConnectionId(): string {
    return randomUUID();
  }

  /** Close every open stream (server shutdown). */
  close(): void {
    this.closed = true;
    for (const p of this.pending.values()) clearTimeout(p.timer);
    this.pending.clear();
    if (this.accessTimer) clearTimeout(this.accessTimer);
    for (const room of [...this.viewers.values()]) for (const v of [...room.values()]) v.sub.close();
    this.viewers.clear();
    for (const u of this.topicUnsubs.values()) u();
    this.topicUnsubs.clear();
  }
}
