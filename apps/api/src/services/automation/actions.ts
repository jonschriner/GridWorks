import { randomUUID } from 'node:crypto';
import {
  HierarchyError,
  MAX_DIGEST_ROWS,
  MAX_RECIPIENTS,
  atLeast,
  can,
  dateInZone,
  descendantIds,
  displayValue,
  planInsert,
  planMove,
  renderTemplate,
  type AutomationAction,
  type CellChange,
  type CellRaw,
  type CellValue,
  type Column,
  type Recipient,
  type RowDestination,
  type TreeRow,
} from '@gridworks/shared';
import type { AuthUser } from '../../auth/index.js';
import { EMAIL_RE } from '../../auth/index.js';
import type { Config } from '../../config.js';
import { json, toJson, type Db, type Queryable } from '../../db/index.js';
import type { EmailSender } from '../../email/index.js';
import { badRequest, forbidden, notFound } from '../../errors.js';
import { requireSheet, type Access, type SheetRecord } from '../access.js';
import { writeAudit } from '../audit.js';
import { nowIso, touchSheet, updateCells } from '../cells.js';
import { updatePlacements } from '../rowBatch.js';
import { applySchedule } from '../schedule.js';
import { loadColumns, loadRawRows, normalizeCell } from '../sheetData.js';
import type { NotificationService } from '../notifications.js';
import { createUpdateRequest } from '../updateRequests.js';
import { createApproval } from '../approvals.js';

/** A row-level event that may trigger rules; `actor` is whoever (or whatever rule owner) caused it. */
export interface RowEvent {
  sheetId: string;
  rowId: string;
  kind: 'added' | 'changed';
  changes: CellChange[];
  actor: string;
}

export interface ActionEnv {
  db: Db;
  email: EmailSender;
  notifier?: NotificationService;
  cfg: Config;
  /** Instant of the run (ms), from the engine's injectable clock. */
  now: number;
  sheet: SheetRecord;
  rowId: string;
  /** Current computed values of the row (refreshed by the engine after each action). */
  values: Record<string, CellValue>;
  columns: Column[];
  owner: AuthUser;
  ownerRole: NonNullable<Access['role']>;
  /** Who caused the event; recorded by "record a user". */
  actor: string;
  /** Extra {{variables}} for message templates, e.g. the approval outcome. */
  vars?: Record<string, string>;
  /** Id of the rule running, so approvals it sends can be traced back. */
  ruleId?: string;
}

export interface ActionOutcome {
  message: string;
  /** Follow-up events caused by this action, dispatched by the engine with a deeper origin. */
  events: RowEvent[];
  /** True when the row no longer lives on the rule's sheet, so later actions cannot apply. */
  rowGone?: boolean;
}

const cellsOf = (raw: unknown) => json<Record<string, CellRaw>>(raw, {});
const editable = (c: Column) => c.type !== 'formula';

function resolveRecipients(list: Recipient[], env: ActionEnv): string[] {
  const out = new Set<string>();
  for (const r of list) {
    const raw = r.type === 'email' ? r.email : displayValue(env.values[r.columnId]);
    for (const part of raw.split(/[;,\s]+/)) {
      const email = part.trim().toLowerCase();
      if (EMAIL_RE.test(email)) out.add(email);
    }
  }
  return [...out].slice(0, MAX_RECIPIENTS);
}

function requireOutward(env: ActionEnv): void {
  if (!can(env.ownerRole, env.owner.userType, 'sendUpdateRequest')) throw forbidden(`${env.owner.email} may not send emails or update requests from this sheet.`);
}

function templateVars(env: ActionEnv): Record<string, string> {
  return { sheet: env.sheet.name, link: `${env.cfg.publicBaseUrl}/sheets/${env.sheet.id}`, user: env.actor, ...env.vars };
}

async function notify(a: Extract<AutomationAction, { type: 'notify' }>, env: ActionEnv): Promise<ActionOutcome> {
  requireOutward(env);
  const to = resolveRecipients(a.recipients, env);
  if (!to.length) return { message: 'No recipients with a valid email address; nothing sent.', events: [] };
  const vars = templateVars(env);
  const subject = renderTemplate(a.subject, env.values, vars).replace(/[\r\n]+/g, ' ').slice(0, 200) || `Update on ${env.sheet.name}`;
  const lines = [renderTemplate(a.message, env.values, vars)];
  const shown = a.includeColumnIds === 'all' ? env.columns : env.columns.filter((c) => a.includeColumnIds.includes(c.id));
  if (shown.length) lines.push('', ...shown.map((c) => `${c.name}: ${displayValue(env.values[c.id])}`));
  lines.push('', `Open the sheet: ${vars.link}`);
  const text = lines.join('\n');
  for (const address of to) await env.email.send({ to: address, subject, text });
  await env.notifier?.automationAlert({ sheetId: env.sheet.id, rowId: env.rowId, owner: env.owner.email, recipients: to, subject, text }).catch(() => undefined);
  return { message: `Sent to ${to.length} recipient${to.length === 1 ? '' : 's'}.`, events: [] };
}

/** A scheduled alert: one email per person listing every matching row, instead of one email per row. */
export async function notifyDigest(a: Extract<AutomationAction, { type: 'notify' }>, env: ActionEnv, rows: { rowId: string; values: Record<string, CellValue> }[]): Promise<ActionOutcome> {
  requireOutward(env);
  const byPerson = new Map<string, typeof rows>();
  for (const r of rows) {
    for (const email of resolveRecipients(a.recipients, { ...env, values: r.values })) byPerson.set(email, [...(byPerson.get(email) ?? []), r]);
  }
  if (!byPerson.size) return { message: 'No recipients with a valid email address; nothing sent.', events: [] };
  const vars = templateVars(env);
  const primary = env.columns.find((c) => c.isPrimary);
  const shown = a.includeColumnIds === 'all' ? env.columns.filter((c) => !c.isPrimary) : env.columns.filter((c) => !c.isPrimary && a.includeColumnIds.includes(c.id));
  for (const [to, mine] of byPerson) {
    const subject = renderTemplate(a.subject, {}, vars).replace(/[\r\n]+/g, ' ').slice(0, 200) || `${env.sheet.name}: ${mine.length} row${mine.length === 1 ? '' : 's'} need attention`;
    const lines = [renderTemplate(a.message, {}, vars), ''];
    for (const r of mine.slice(0, MAX_DIGEST_ROWS)) {
      const head = primary ? displayValue(r.values[primary.id]) : '';
      const rest = shown.map((c) => [c.name, displayValue(r.values[c.id])] as const).filter(([, v]) => v !== '').map(([n, v]) => `${n}: ${v}`);
      lines.push(`- ${[head, ...rest].filter(Boolean).join(' | ') || '(blank row)'}`);
    }
    if (mine.length > MAX_DIGEST_ROWS) lines.push(`...and ${mine.length - MAX_DIGEST_ROWS} more.`);
    lines.push('', `Open the sheet: ${vars.link}`);
    const text = lines.join('\n');
    await env.email.send({ to, subject, text });
    await env.notifier?.automationAlert({ sheetId: env.sheet.id, rowId: mine[0].rowId, owner: env.owner.email, recipients: [to], subject, text }).catch(() => undefined);
  }
  return { message: `Sent a list of ${rows.length} row${rows.length === 1 ? '' : 's'} to ${byPerson.size} recipient${byPerson.size === 1 ? '' : 's'}.`, events: [] };
}

async function requestApproval(a: Extract<AutomationAction, { type: 'request_approval' }>, env: ActionEnv): Promise<ActionOutcome> {
  requireOutward(env);
  const to = resolveRecipients(a.recipients, env);
  if (!to.length) return { message: 'No approvers with a valid email address; nothing sent.', events: [] };
  const primary = env.columns.find((c) => c.isPrimary);
  const message = a.message ? renderTemplate(a.message, env.values, templateVars(env)).slice(0, 2000) : null;
  const { events } = await createApproval(env, {
    sheet: env.sheet,
    rowId: env.rowId,
    recipients: to,
    message,
    statusColumnId: a.statusColumnId || null,
    expiresInDays: a.expiresInDays,
    requestedBy: env.owner.email,
    senderLabel: `${env.owner.displayName} (via an automation)`,
    ruleId: env.ruleId ?? 'automation',
    rowLabel: primary ? displayValue(env.values[primary.id]) : undefined,
  });
  return {
    message: `Approval requested from ${to.length} ${to.length === 1 ? 'person' : 'people'}.`,
    events: events.map((e) => ({ sheetId: e.sheetId, rowId: e.rowId, kind: 'changed' as const, changes: e.changes, actor: env.owner.email })),
  };
}

async function requestUpdate(a: Extract<AutomationAction, { type: 'request_update' }>, env: ActionEnv): Promise<ActionOutcome> {
  requireOutward(env);
  const to = resolveRecipients(a.recipients, env);
  if (!to.length) return { message: 'No recipients with a valid email address; nothing sent.', events: [] };
  const columnIds = a.columnIds.length ? a.columnIds : env.columns.filter(editable).map((c) => c.id);
  for (const id of columnIds) {
    const c = env.columns.find((x) => x.id === id);
    if (!c) throw badRequest(`Unknown column ${id}`);
    if (!editable(c)) throw badRequest(`"${c.name}" is a formula column and cannot be requested.`);
  }
  const message = a.message ? renderTemplate(a.message, env.values, templateVars(env)).slice(0, 2000) : null;
  for (const recipient of to) {
    await createUpdateRequest(env, {
      sheet: env.sheet,
      rowId: env.rowId,
      recipient,
      columnIds,
      message,
      expiresInDays: a.expiresInDays,
      createdBy: env.owner.email,
      senderLabel: `${env.owner.displayName} (via an automation)`,
    });
  }
  return { message: `Update request sent to ${to.length} recipient${to.length === 1 ? '' : 's'}.`, events: [] };
}

async function writeCells(updates: Record<string, unknown>, env: ActionEnv): Promise<ActionOutcome> {
  const changes = await updateCells(env.db, { sheetId: env.sheet.id, rowId: env.rowId, updates, userEmail: env.owner.email, via: 'automation', canEditLocked: true });
  const names = changes.map((c) => env.columns.find((x) => x.id === c.columnId)?.name ?? c.columnId);
  return {
    message: changes.length ? `Changed ${names.join(', ')}.` : 'Already up to date.',
    events: changes.length ? [{ sheetId: env.sheet.id, rowId: env.rowId, kind: 'changed', changes, actor: env.owner.email }] : [],
  };
}

async function setLocked(locked: boolean, env: ActionEnv): Promise<ActionOutcome> {
  if (!atLeast(env.ownerRole, 'admin')) throw forbidden(`${env.owner.email} needs admin access to ${locked ? 'lock' : 'unlock'} rows.`);
  await env.db.tx(async (q) => {
    await q.query('UPDATE sheet_rows SET locked = $3 WHERE id = $1 AND sheet_id = $2', [env.rowId, env.sheet.id, locked]);
    await writeAudit(q, [{ sheetId: env.sheet.id, rowId: env.rowId, action: locked ? 'row.lock' : 'row.unlock', userEmail: env.owner.email, via: 'automation' }]);
  });
  return { message: locked ? 'Row locked.' : 'Row unlocked.', events: [] };
}

const treeRows = async (q: Queryable, sheetId: string): Promise<TreeRow[]> => (await loadRawRows(q, sheetId)).map((r) => ({ id: r.id, parentId: r.parentId, sortOrder: r.sortOrder }));

async function applyPlacements(q: Queryable, sheetId: string, email: string, placements: { id: string; parentId: string | null; sortOrder: number }[], skipId?: string) {
  await updatePlacements(q, sheetId, skipId ? placements.filter((p) => p.id !== skipId) : placements, email);
}

/** Map cell values to another sheet's columns by (case-insensitive) name; returns what could not be carried over. */
function mapCells(cells: Record<string, CellRaw>, from: Column[], to: Column[]): { cells: Record<string, CellRaw>; dropped: string[] } {
  const out: Record<string, CellRaw> = {};
  const dropped: string[] = [];
  const names = to.map((c) => c.name);
  for (const [id, value] of Object.entries(cells)) {
    const src = from.find((c) => c.id === id);
    if (!src) continue;
    const dest = to.find((c) => c.name.toLowerCase() === src.name.toLowerCase() && editable(c));
    if (!dest) {
      dropped.push(src.name);
      continue;
    }
    try {
      const n = normalizeCell(dest, value, names);
      if (n !== null) out[dest.id] = n;
    } catch {
      dropped.push(src.name);
    }
  }
  return { cells: out, dropped };
}

const positionLabel = (d: RowDestination) => (d.position === 'child' ? 'as a child row' : `at the ${d.position}`);

async function destinationOf(d: RowDestination, env: ActionEnv, needSource: boolean): Promise<{ sheet: SheetRecord; columns: Column[]; same: boolean }> {
  const destId = d.sheetId ?? env.sheet.id;
  if (needSource && !can(env.ownerRole, env.owner.userType, 'editRows')) throw forbidden(`${env.owner.email} may not add or move rows on this sheet.`);
  if (destId === env.sheet.id) return { sheet: env.sheet, columns: env.columns, same: true };
  const { sheet } = await requireSheet(env.db, env.owner, destId, 'editRows');
  return { sheet, columns: await loadColumns(env.db, destId), same: false };
}

function checkParent(d: RowDestination, tree: TreeRow[]): string | null {
  if (d.position !== 'child') return null;
  if (!d.parentRowId || !tree.some((r) => r.id === d.parentRowId)) throw notFound('The destination parent row no longer exists.');
  return d.parentRowId;
}

async function copyRow(a: Extract<AutomationAction, { type: 'copy_row' }>, env: ActionEnv): Promise<ActionOutcome> {
  const dest = await destinationOf(a.destination, env, true);
  const src = (await loadRawRows(env.db, env.sheet.id)).find((r) => r.id === env.rowId);
  if (!src) throw notFound('Row not found');
  const mapped = dest.same ? { cells: { ...src.cells }, dropped: [] } : mapCells(src.cells, env.columns, dest.columns);
  const id = randomUUID();
  await env.db.tx(async (q) => {
    const tree = await treeRows(q, dest.sheet.id);
    const parent = checkParent(a.destination, tree);
    const placements = planInsert(tree, a.destination.position, parent, id);
    const mine = placements.find((p) => p.id === id)!;
    const now = nowIso();
    await q.query(
      'INSERT INTO sheet_rows (id, sheet_id, parent_id, sort_order, cells, created_by, created_at, updated_by, updated_at) VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $6, $7)',
      [id, dest.sheet.id, mine.parentId, mine.sortOrder, toJson(mapped.cells), env.owner.email, now],
    );
    await applyPlacements(q, dest.sheet.id, env.owner.email, placements, id);
    await writeAudit(q, [
      { sheetId: dest.sheet.id, rowId: id, action: 'row.create', userEmail: env.owner.email, via: 'automation' },
      ...Object.entries(mapped.cells).map(([columnId, v]) => ({ sheetId: dest.sheet.id, rowId: id, columnId, action: 'cell.update', oldValue: null, newValue: v, userEmail: env.owner.email, via: 'automation' as const })),
    ]);
    await touchSheet(q, dest.sheet.id);
    await applySchedule(q, { sheetId: dest.sheet.id, userEmail: env.owner.email, via: 'schedule', canEditLocked: true, edits: new Map([[id, Object.keys(mapped.cells)]]), structural: a.destination.position !== 'bottom', lenient: true });
  });
  const note = mapped.dropped.length ? ` Not copied (no matching column): ${mapped.dropped.join(', ')}.` : '';
  return {
    message: `Copied the row ${positionLabel(a.destination)}${dest.same ? '' : ` of "${dest.sheet.name}"`}.${note}`,
    events: [{ sheetId: dest.sheet.id, rowId: id, kind: 'added', changes: Object.entries(mapped.cells).map(([columnId, to]) => ({ columnId, from: null, to })), actor: env.owner.email }],
  };
}

async function moveRow(a: Extract<AutomationAction, { type: 'move_row' }>, env: ActionEnv): Promise<ActionOutcome> {
  const dest = await destinationOf(a.destination, env, true);
  if (dest.same) {
    await env.db.tx(async (q) => {
      const tree = await treeRows(q, env.sheet.id);
      const parent = checkParent(a.destination, tree);
      const siblings = tree.filter((r) => (r.parentId ?? null) === parent && r.id !== env.rowId);
      try {
        const placements = planMove(tree, env.rowId, parent, a.destination.position === 'top' ? 0 : siblings.length);
        await applyPlacements(q, env.sheet.id, env.owner.email, placements);
        if (placements.length) {
          await writeAudit(q, [{ sheetId: env.sheet.id, rowId: env.rowId, action: 'row.move', userEmail: env.owner.email, via: 'automation' }]);
          await touchSheet(q, env.sheet.id);
          await applySchedule(q, { sheetId: env.sheet.id, userEmail: env.owner.email, via: 'schedule', canEditLocked: true, structural: true });
        }
      } catch (e) {
        if (e instanceof HierarchyError) throw badRequest(e.message);
        throw e;
      }
    });
    return { message: `Moved the row ${positionLabel(a.destination)}.`, events: [] };
  }

  const dropped = new Set<string>();
  const ev = await env.db.tx(async (q): Promise<RowEvent> => {
    const all = await loadRawRows(q, env.sheet.id);
    const tree = all.map((r) => ({ id: r.id, parentId: r.parentId, sortOrder: r.sortOrder }));
    const subtree = [env.rowId, ...descendantIds(tree, env.rowId)];
    const destTree = await treeRows(q, dest.sheet.id);
    const parent = checkParent(a.destination, destTree);
    const placements = planInsert(destTree, a.destination.position, parent, env.rowId);
    const mine = placements.find((p) => p.id === env.rowId)!;
    const now = nowIso();
    let rootCells: Record<string, CellRaw> = {};
    for (const rid of subtree) {
      const row = all.find((r) => r.id === rid)!;
      const mapped = mapCells(row.cells, env.columns, dest.columns);
      mapped.dropped.forEach((d) => dropped.add(d));
      if (rid === env.rowId) rootCells = mapped.cells;
      await q.query('UPDATE sheet_rows SET sheet_id = $2, parent_id = $3, sort_order = $4, cells = $5::jsonb, updated_at = $6, updated_by = $7 WHERE id = $1', [
        rid,
        dest.sheet.id,
        rid === env.rowId ? mine.parentId : row.parentId,
        rid === env.rowId ? mine.sortOrder : row.sortOrder,
        toJson(mapped.cells),
        now,
        env.owner.email,
      ]);
    }
    await applyPlacements(q, dest.sheet.id, env.owner.email, placements, env.rowId);
    for (const table of ['comments', 'attachments']) {
      await q.query(`UPDATE ${table} SET sheet_id = $1 WHERE sheet_id = $2 AND row_id = ANY($3::text[])`, [dest.sheet.id, env.sheet.id, subtree]);
    }
    // Requested columns belong to the old sheet, so outstanding links can no longer be honoured.
    await q.query('UPDATE update_requests SET revoked_at = $3 WHERE sheet_id = $1 AND row_id = ANY($2::text[]) AND revoked_at IS NULL AND completed_at IS NULL', [env.sheet.id, subtree, now]);
    await writeAudit(q, [
      { sheetId: env.sheet.id, rowId: env.rowId, action: 'row.move', oldValue: env.sheet.name, newValue: dest.sheet.name, userEmail: env.owner.email, via: 'automation' },
      { sheetId: dest.sheet.id, rowId: env.rowId, action: 'row.move', oldValue: env.sheet.name, newValue: dest.sheet.name, userEmail: env.owner.email, via: 'automation' },
    ]);
    await touchSheet(q, env.sheet.id);
    await touchSheet(q, dest.sheet.id);
    await q.query('DELETE FROM row_dependencies WHERE row_id = ANY($1::text[]) OR pred_row_id = ANY($1::text[])', [subtree]);
    await applySchedule(q, { sheetId: env.sheet.id, userEmail: env.owner.email, via: 'schedule', canEditLocked: true, structural: true });
    await applySchedule(q, { sheetId: dest.sheet.id, userEmail: env.owner.email, via: 'schedule', canEditLocked: true, edits: new Map([[env.rowId, Object.keys(rootCells)]]), structural: true, lenient: true });
    return { sheetId: dest.sheet.id, rowId: env.rowId, kind: 'added', changes: Object.entries(rootCells).map(([columnId, to]) => ({ columnId, from: null, to })), actor: env.owner.email };
  });
  const note = dropped.size ? ` Not carried over (no matching column): ${[...dropped].join(', ')}.` : '';
  return { message: `Moved the row to "${dest.sheet.name}".${note}`, events: [ev], rowGone: true };
}

export async function executeAction(action: AutomationAction, env: ActionEnv, timeZone: string): Promise<ActionOutcome> {
  switch (action.type) {
    case 'notify':
      return notify(action, env);
    case 'request_update':
      return requestUpdate(action, env);
    case 'set_cell':
      return writeCells({ [action.columnId]: action.value }, env);
    case 'clear_cell':
      return writeCells(Object.fromEntries(action.columnIds.map((id) => [id, null])), env);
    case 'record':
      return writeCells({ [action.columnId]: action.what === 'date' ? dateInZone(env.now, timeZone) : env.actor }, env);
    case 'move_row':
      return moveRow(action, env);
    case 'copy_row':
      return copyRow(action, env);
    case 'lock_row':
      return setLocked(true, env);
    case 'unlock_row':
      return setLocked(false, env);
    case 'request_approval':
      return requestApproval(action, env);
  }
}
