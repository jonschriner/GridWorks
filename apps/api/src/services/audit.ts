import { randomUUID } from 'node:crypto';
import type { AuditEntry, CellRaw } from '@gridworks/shared';
import { iso, jsonValue, toJson, type Queryable } from '../db/index.js';

export interface AuditInput {
  sheetId: string;
  rowId?: string | null;
  columnId?: string | null;
  action: string;
  oldValue?: unknown;
  newValue?: unknown;
  userEmail: string;
  via?: 'app' | 'update_request' | 'seed' | 'api' | 'form' | 'automation' | 'schedule';
  via?: 'app' | 'update_request' | 'seed' | 'api' | 'form' | 'automation' | 'admin';
}

const AUDIT_CHUNK = 500;

export async function writeAudit(q: Queryable, entries: AuditInput[]): Promise<void> {
  const now = new Date().toISOString();
  // One statement per chunk (jsonb_to_recordset) instead of one per entry: bulk edits write thousands.
  for (let i = 0; i < entries.length; i += AUDIT_CHUNK) {
    const part = entries.slice(i, i + AUDIT_CHUNK).map((e) => ({
      id: randomUUID(),
      sheet_id: e.sheetId,
      row_id: e.rowId ?? null,
      column_id: e.columnId ?? null,
      action: e.action,
      old_value: e.oldValue === undefined ? null : e.oldValue,
      new_value: e.newValue === undefined ? null : e.newValue,
      user_email: e.userEmail,
      via: e.via ?? 'app',
    }));
    await q.query(
      `INSERT INTO audit_log (id, sheet_id, row_id, column_id, action, old_value, new_value, user_email, via, created_at)
       SELECT x.id, x.sheet_id, x.row_id, x.column_id, x.action, x.old_value, x.new_value, x.user_email, x.via, $2::timestamptz
         FROM jsonb_to_recordset($1::jsonb) AS x(id text, sheet_id text, row_id text, column_id text, action text, old_value jsonb, new_value jsonb, user_email text, via text)`,
      [toJson(part), now],
    );
  }
  q.mutations?.emit(entries);
}

export async function listAudit(
  q: Queryable,
  sheetId: string,
  filter: { rowId?: string; columnId?: string; limit?: number },
): Promise<AuditEntry[]> {
  const params: unknown[] = [sheetId];
  let where = 'sheet_id = $1';
  if (filter.rowId) {
    params.push(filter.rowId);
    where += ` AND row_id = $${params.length}`;
  }
  if (filter.columnId) {
    params.push(filter.columnId);
    where += ` AND column_id = $${params.length}`;
  }
  params.push(Math.min(Math.max(filter.limit ?? 200, 1), 1000));
  const rows = await q.query<Record<string, unknown>>(
    `SELECT id, sheet_id, row_id, column_id, action, old_value::text AS old_value, new_value::text AS new_value, user_email, via, created_at
       FROM audit_log WHERE ${where} ORDER BY created_at DESC, id DESC LIMIT $${params.length}`,
    params,
  );
  return rows.map((r) => ({
    id: r.id as string,
    sheetId: r.sheet_id as string,
    rowId: (r.row_id as string | null) ?? null,
    columnId: (r.column_id as string | null) ?? null,
    action: r.action as string,
    oldValue: jsonValue(r.old_value) as CellRaw,
    newValue: jsonValue(r.new_value) as CellRaw,
    userEmail: r.user_email as string,
    via: r.via as string,
    createdAt: iso(r.created_at),
  }));
}
