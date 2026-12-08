/** Integrations: personal API tokens and outbound webhooks. */
export type TokenScope = 'read' | 'write';
export const TOKEN_SCOPES: TokenScope[] = ['read', 'write'];
export const TOKEN_PREFIX = 'gwt_';
export const DEFAULT_TOKEN_DAYS = 90;
export const MAX_TOKEN_DAYS = 365;
export const MAX_ACTIVE_TOKENS = 20;

export interface ApiTokenInfo {
  id: string;
  name: string;
  /** First characters of the token, to recognise it in a list. */
  prefix: string;
  scope: TokenScope;
  createdAt: string;
  expiresAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
  /** Set for administrators looking at everyone's tokens. */
  email?: string;
}

export interface NewApiToken extends ApiTokenInfo {
  /** The token itself. Shown once; only its hash is kept. */
  token: string;
}

export interface WebhookInfo {
  id: string;
  sheetId: string;
  sheetName?: string;
  name: string;
  callbackUrl: string;
  enabled: boolean;
  createdBy: string;
  createdAt: string;
  failureStreak: number;
  disabledReason: string | null;
  lastSuccessAt: string | null;
  lastFailureAt: string | null;
}

export interface NewWebhook extends WebhookInfo {
  /** Signs every delivery (HMAC-SHA256 in X-GridWorks-Signature). Shown once. */
  secret: string;
}

export interface WebhookDelivery {
  id: string;
  ok: boolean;
  statusCode: number | null;
  error: string | null;
  attempt: number;
  eventCount: number;
  createdAt: string;
}

/** What a webhook sends: what changed and who changed it, never the values. Read the sheet with the API to get those. */
export interface WebhookEvent {
  objectType: 'row' | 'cell' | 'column' | 'comment' | 'attachment' | 'sheet' | 'other';
  eventType: 'created' | 'updated' | 'deleted' | 'moved';
  /** The underlying change, e.g. "cell.update" or "row.delete". */
  action: string;
  rowId: string | null;
  columnId: string | null;
  userEmail: string;
  at: string;
}

export interface WebhookPayload {
  webhookId: string;
  sheetId: string;
  deliveredAt: string;
  /** "ping" for a test delivery. */
  type: 'events' | 'ping';
  events: WebhookEvent[];
}

export const WEBHOOK_MAX_EVENTS_PER_DELIVERY = 500;
export const WEBHOOK_DISABLE_AFTER_FAILURES = 10;

const OBJECTS: Record<string, WebhookEvent['objectType']> = { cell: 'cell', row: 'row', rows: 'row', column: 'column', comment: 'comment', attachment: 'attachment', sheet: 'sheet', proof: 'other' };

/** Turn an internal change name like "row.delete" into a webhook event. */
export function toWebhookEvent(e: { action: string; rowId?: string | null; columnId?: string | null; userEmail: string }, at: string): WebhookEvent {
  const [head, ...rest] = e.action.split('.');
  const tail = rest.join('.');
  const objectType = OBJECTS[head] ?? 'other';
  let eventType: WebhookEvent['eventType'] = 'updated';
  if (/(^|\.)(add|create|copy)$/.test(e.action) || tail === 'create' || tail === 'add') eventType = 'created';
  else if (/(^|\.)(delete|remove|trash|purge)$/.test(e.action)) eventType = 'deleted';
  else if (/(^|\.)(move|indent|outdent|sort)$/.test(e.action) || tail.startsWith('move')) eventType = 'moved';
  return { objectType, eventType, action: e.action, rowId: e.rowId ?? null, columnId: e.columnId ?? null, userEmail: e.userEmail, at };
}

/** True for addresses a webhook must never be sent to: loopback, private ranges, link-local (cloud metadata), and the like. */
export function isPrivateAddress(ip: string): boolean {
  const addr = ip.trim().toLowerCase();
  const v4 = /^(?:::ffff:)?(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(addr);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 192 && b === 0) return true;
    if (a === 198 && (b === 18 || b === 19)) return true;
    if (a >= 224) return true;
    return false;
  }
  if (addr.includes(':')) {
    if (addr === '::' || addr === '::1') return true;
    const first = addr.split(':')[0];
    if (first === '' && addr.startsWith('::ffff:')) return true; // v4-mapped in hex form: be conservative
    if (/^f[cd]/.test(first)) return true; // fc00::/7 unique local
    if (/^fe[89ab]/.test(first)) return true; // fe80::/10 link-local
    if (/^ff/.test(first)) return true; // multicast
    return false;
  }
  return true; // not an address we understand: refuse
}
