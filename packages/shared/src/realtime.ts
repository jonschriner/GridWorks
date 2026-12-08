/* Real-time collaboration and notification contracts shared by the API and the web app. */

export interface SheetChange {
  action: string;
  rowId: string | null;
  columnId: string | null;
}

/** Pushed to everyone viewing a sheet (except nobody: clients decide whether they were the actor). */
export interface SheetChangedEvent {
  type: 'sheet.changed';
  sheetId: string;
  seq: number;
  at: string;
  actor: string;
  via: string;
  /** Client tab that made every write in this event (its x-gw-client header); that tab already has the result. */
  origin?: string;
  changes: SheetChange[];
  /** True when more changes happened than are listed. Clients just refetch. */
  truncated: boolean;
}

export interface PresenceUser {
  connectionId: string;
  email: string;
  displayName: string;
  color: string;
  cell: { rowId: string; columnId: string } | null;
}

export interface PresenceEvent {
  type: 'presence';
  sheetId: string;
  users: PresenceUser[];
}

export type NotificationType = 'mention' | 'assignment' | 'update_request' | 'automation' | 'share' | 'proof' | 'approval';

export interface NotificationTypeInfo {
  type: NotificationType;
  label: string;
  /** Whether an email can be sent for this type (shares and automations already send their own mail). */
  emailable: boolean;
}

export const NOTIFICATION_TYPES: NotificationTypeInfo[] = [
  { type: 'mention', label: 'Someone @mentions me in a comment', emailable: true },
  { type: 'assignment', label: 'A row is assigned to me (contact cell)', emailable: true },
  { type: 'update_request', label: 'An update request I sent is completed', emailable: true },
  { type: 'automation', label: 'An automation notifies me', emailable: false },
  { type: 'share', label: 'A sheet or workspace is shared with me', emailable: false },
  { type: 'proof', label: 'A proof I uploaded or requested is approved or sent back', emailable: true },
  { type: 'approval', label: 'An approval I requested is approved or declined', emailable: true },
];

export interface NotificationItem {
  id: string;
  type: NotificationType;
  sheetId: string | null;
  rowId: string | null;
  actorEmail: string | null;
  actorName: string | null;
  title: string;
  body: string;
  link: string;
  createdAt: string;
  readAt: string | null;
}

export interface NotificationPreference {
  type: NotificationType;
  label: string;
  inApp: boolean;
  email: boolean;
  emailable: boolean;
}

export interface NotificationList {
  items: NotificationItem[];
  unread: number;
}

export type NotificationStreamEvent = { type: 'notification'; notification: NotificationItem; unread: number } | { type: 'unread'; unread: number };

const PRESENCE_COLORS = ['#e6194b', '#3cb44b', '#4363d8', '#f58231', '#911eb4', '#008080', '#9a6324', '#800000', '#808000', '#000075', '#e6007e', '#2a9d8f'];

/** Stable colour per person so everyone sees the same colour for the same collaborator. */
export function presenceColor(email: string): string {
  let h = 0;
  for (let i = 0; i < email.length; i++) h = (h * 31 + email.charCodeAt(i)) >>> 0;
  return PRESENCE_COLORS[h % PRESENCE_COLORS.length];
}

/** Exponential backoff with jitter, capped. `rand` is injectable for tests. */
export function backoffDelay(attempt: number, opts: { baseMs?: number; maxMs?: number } = {}, rand: () => number = Math.random): number {
  const base = opts.baseMs ?? 1000;
  const max = opts.maxMs ?? 30_000;
  const ceiling = Math.min(max, base * 2 ** Math.max(0, attempt));
  return Math.round(ceiling / 2 + (rand() * ceiling) / 2);
}

export interface SseMessage {
  event: string;
  data: string;
  id?: string;
}

/** Incremental text/event-stream parser (handles chunks split anywhere, CRLF and comment lines). */
export class SseParser {
  private buf = '';
  private event = '';
  private data: string[] = [];
  private id: string | undefined;

  feed(chunk: string): SseMessage[] {
    this.buf += chunk;
    const out: SseMessage[] = [];
    let idx: number;
    while ((idx = this.buf.search(/\r\n|\n|\r(?!\n|$)/)) >= 0) {
      const eol = this.buf[idx] === '\r' && this.buf[idx + 1] === '\n' ? 2 : 1;
      const line = this.buf.slice(0, idx);
      this.buf = this.buf.slice(idx + eol);
      if (line === '') {
        if (this.data.length) out.push({ event: this.event || 'message', data: this.data.join('\n'), id: this.id });
        this.event = '';
        this.data = [];
        continue;
      }
      if (line.startsWith(':')) continue;
      const c = line.indexOf(':');
      const field = c < 0 ? line : line.slice(0, c);
      let value = c < 0 ? '' : line.slice(c + 1);
      if (value.startsWith(' ')) value = value.slice(1);
      if (field === 'event') this.event = value;
      else if (field === 'data') this.data.push(value);
      else if (field === 'id') this.id = value;
    }
    return out;
  }
}

const MENTION_RE = /(^|[\s(\[{"'])@([A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)/g;

/** Emails mentioned as `@name@company.com` in a comment (lower-cased, de-duplicated, max 20). */
export function extractMentions(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(MENTION_RE)) {
    out.add(m[2].replace(/[.]+$/, '').toLowerCase());
    if (out.size >= 20) break;
  }
  return [...out];
}
