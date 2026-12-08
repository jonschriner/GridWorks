import { randomUUID } from 'node:crypto';
import { atLeast, type CopyOptions } from '@gridworks/shared';
import type { AuthUser } from '../auth/index.js';
import { json, toJson, type Queryable } from '../db/index.js';
import { notFound } from '../errors.js';
import type { FileStorage } from '../storage/index.js';
import { assetAccess, type AssetType } from './assets.js';
import { writeAudit } from './audit.js';

type Row = Record<string, unknown>;

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

/** Replace every id that has a copy with the copy's id, anywhere inside a JSON value (settings, rules, forms, automations, report sources). */
export function remapIds<T>(value: T, map: ReadonlyMap<string, string>): T {
  if (value === null || value === undefined || !map.size) return value;
  return JSON.parse(JSON.stringify(value).replace(UUID, (m) => map.get(m) ?? map.get(m.toLowerCase()) ?? m)) as T;
}

export interface CopyDeps {
  storage: FileStorage;
}

/** Old id to new id for every sheet and column being copied, so definitions that point at them still work. */
export async function planSheets(q: Queryable, sheetIds: readonly string[]): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  for (const id of sheetIds) map.set(id, randomUUID());
  if (sheetIds.length) {
    const cols = await q.query<{ id: string }>('SELECT id FROM sheet_columns WHERE sheet_id = ANY($1::text[])', [sheetIds]);
    for (const c of cols) map.set(c.id, randomUUID());
  }
  return map;
}

const now = () => new Date().toISOString();

/**
 * Copy one sheet into `workspaceId`. `plan` maps old ids to new ones (see planSheets); a workspace copy shares one plan across all
 * its sheets so cross-sheet references and automations land on the copies. Runs inside the caller's transaction.
 * Returns the files it wrote, so the caller can remove them if the transaction fails.
 */
export async function copySheetInto(
  q: Queryable,
  deps: CopyDeps,
  o: { sourceId: string; workspaceId: string; folderId?: string | null; name: string; user: AuthUser; plan: Map<string, string>; include: CopyOptions },
): Promise<{ id: string; files: string[] }> {
  const { sourceId, workspaceId, name, user, plan, include } = o;
  const newId = plan.get(sourceId)!;
  const src = (await q.query<Row>('SELECT settings FROM sheets WHERE id = $1 AND deleted_at IS NULL', [sourceId]))[0];
  if (!src) throw notFound('Sheet not found');
  const stamp = now();
  const files: string[] = [];
  const withData = include.data !== false;

  await q.query('INSERT INTO sheets (id, workspace_id, folder_id, name, settings, created_by, created_at, updated_at) VALUES ($1, $2, $7, $3, $4::jsonb, $5, $6, $6)', [
    newId,
    workspaceId,
    name,
    toJson(remapIds(json<object>(src.settings, {}), plan)),
    user.email,
    stamp,
    o.folderId ?? null,
  ]);
  await q.query(`INSERT INTO shares (id, sheet_id, email, role, user_type, invited_by, created_at) VALUES ($1, $2, $3, 'owner', 'internal', $3, $4)`, [randomUUID(), newId, user.email, stamp]);

  // columns
  const cols = await q.query<Row>('SELECT * FROM sheet_columns WHERE sheet_id = $1 ORDER BY position', [sourceId]);
  for (const c of cols) {
    await q.query(
      'INSERT INTO sheet_columns (id, sheet_id, name, type, options, formula, position, width, is_primary) VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9)',
      [plan.get(c.id as string)!, newId, c.name, c.type, toJson(json<object>(c.options, {})), c.formula ?? null, c.position, c.width, c.is_primary],
    );
  }

  const tag = newId.replace(/-/g, '');
  const rowMap = `_row_map_${tag}`;
  const colMap = `_col_map_${tag}`;
  if (withData) {
    await q.exec(`CREATE TEMP TABLE ${rowMap} (old_id text PRIMARY KEY, new_id text NOT NULL)`);
    await q.exec(`CREATE TEMP TABLE ${colMap} (old_id text PRIMARY KEY, new_id text NOT NULL)`);
    await q.query(`INSERT INTO ${colMap} SELECT c.id, e.value FROM sheet_columns c JOIN jsonb_each_text($2::jsonb) e ON e.key = c.id WHERE c.sheet_id = $1`, [sourceId, toJson(Object.fromEntries(plan))]);
    await q.query(`INSERT INTO ${rowMap} SELECT id, gen_random_uuid()::text FROM sheet_rows WHERE sheet_id = $1`, [sourceId]);

    // Rows keep their order, hierarchy, locks and auto-number sequence; who/when starts fresh.
    await q.query(
      `INSERT INTO sheet_rows (id, sheet_id, parent_id, sort_order, cells, locked, seq, created_by, created_at, updated_by, updated_at)
       SELECT rm.new_id, $2, pm.new_id, r.sort_order,
              COALESCE((SELECT jsonb_object_agg(COALESCE(cm.new_id, e.key), e.value) FROM jsonb_each(r.cells) e LEFT JOIN ${colMap} cm ON cm.old_id = e.key), '{}'::jsonb),
              r.locked, r.seq, $3, $4::timestamptz, $3, $4::timestamptz
         FROM sheet_rows r JOIN ${rowMap} rm ON rm.old_id = r.id LEFT JOIN ${rowMap} pm ON pm.old_id = r.parent_id
        WHERE r.sheet_id = $1`,
      [sourceId, newId, user.email, stamp],
    );
    await q.query(
      `INSERT INTO sheet_cell_formats (sheet_id, row_id, column_id, format, updated_by, updated_at)
       SELECT $2, rm.new_id, cm.new_id, f.format, $3, $4::timestamptz FROM sheet_cell_formats f
         JOIN ${rowMap} rm ON rm.old_id = f.row_id JOIN ${colMap} cm ON cm.old_id = f.column_id WHERE f.sheet_id = $1`,
      [sourceId, newId, user.email, stamp],
    );
    await q.query(
      `INSERT INTO cell_links (sheet_id, row_id, column_id, url, updated_by, updated_at)
       SELECT $2, rm.new_id, cm.new_id, l.url, $3, $4::timestamptz FROM cell_links l
         JOIN ${rowMap} rm ON rm.old_id = l.row_id JOIN ${colMap} cm ON cm.old_id = l.column_id WHERE l.sheet_id = $1`,
      [sourceId, newId, user.email, stamp],
    );
    await q.query(
      `INSERT INTO row_dependencies (sheet_id, row_id, pred_row_id, link_type, lag_value, lag_unit, position)
       SELECT $2, rm.new_id, pm.new_id, d.link_type, d.lag_value, d.lag_unit, d.position FROM row_dependencies d
         JOIN ${rowMap} rm ON rm.old_id = d.row_id JOIN ${rowMap} pm ON pm.old_id = d.pred_row_id WHERE d.sheet_id = $1`,
      [sourceId, newId],
    );
    if (include.comments) {
      await q.query(
        `INSERT INTO comments (id, sheet_id, row_id, author_email, body, created_at)
         SELECT gen_random_uuid()::text, $2, rm.new_id, c.author_email, c.body, c.created_at FROM comments c JOIN ${rowMap} rm ON rm.old_id = c.row_id WHERE c.sheet_id = $1`,
        [sourceId, newId],
      );
    }
    if (include.attachments) {
      const atts = await q.query<Row>('SELECT a.*, rm.new_id AS new_row_id FROM attachments a JOIN ' + rowMap + ' rm ON rm.old_id = a.row_id WHERE a.sheet_id = $1', [sourceId]);
      for (const a of atts) {
        const id = randomUUID();
        const key = `${newId}/${a.new_row_id as string}/${id}/${(a.file_name as string).replace(/[\\/]/g, '_')}`;
        const stream = await deps.storage.get(a.storage_key as string);
        const chunks: Buffer[] = [];
        for await (const c of stream) chunks.push(Buffer.from(c as Buffer));
        await deps.storage.put(key, Buffer.concat(chunks), a.content_type as string);
        files.push(key);
        await q.query(
          'INSERT INTO attachments (id, sheet_id, row_id, file_name, content_type, size_bytes, storage_key, uploaded_by, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)',
          [id, newId, a.new_row_id, a.file_name, a.content_type, a.size_bytes, key, a.uploaded_by, a.created_at],
        );
      }
    }
    await q.exec(`DROP TABLE ${rowMap}`);
    await q.exec(`DROP TABLE ${colMap}`);
  }

  for (const f of await q.query<Row>('SELECT name, type, options, value::text AS value, position FROM summary_fields WHERE sheet_id = $1 ORDER BY position', [sourceId])) {
    await q.query('INSERT INTO summary_fields (id, sheet_id, name, type, options, value, position) VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7)', [randomUUID(), newId, f.name, f.type, toJson(json<object>(f.options, {})), f.value, f.position]);
  }
  for (const r of await q.query<Row>('SELECT position, definition, source FROM sheet_cf_rules WHERE sheet_id = $1 ORDER BY position', [sourceId])) {
    await q.query('INSERT INTO sheet_cf_rules (id, sheet_id, position, definition, source, created_by, created_at) VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7)', [
      randomUUID(),
      newId,
      r.position,
      toJson(remapIds(json<object>(r.definition, {}), plan)),
      r.source,
      user.email,
      stamp,
    ]);
  }
  for (const x of await q.query<Row>('SELECT name, source_sheet_id, source_column_ids FROM sheet_xrefs WHERE sheet_id = $1', [sourceId])) {
    await q.query('INSERT INTO sheet_xrefs (id, sheet_id, name, source_sheet_id, source_column_ids, created_by, created_at) VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7)', [
      randomUUID(),
      newId,
      x.name,
      plan.get(x.source_sheet_id as string) ?? x.source_sheet_id,
      toJson(remapIds(json<string[]>(x.source_column_ids, []), plan)),
      user.email,
      stamp,
    ]);
  }
  // Shared saved filters and views come along; personal ones stay with their owners.
  for (const f of await q.query<Row>('SELECT name, definition FROM sheet_filters WHERE sheet_id = $1 AND shared', [sourceId])) {
    await q.query('INSERT INTO sheet_filters (id, sheet_id, owner_id, name, shared, definition) VALUES ($1, $2, $3, $4, TRUE, $5::jsonb)', [randomUUID(), newId, user.id, f.name, toJson(remapIds(json<object>(f.definition, {}), plan))]);
  }
  for (const v of await q.query<Row>('SELECT name, state FROM sheet_views WHERE sheet_id = $1 AND shared', [sourceId])) {
    await q.query('INSERT INTO sheet_views (id, sheet_id, owner_id, name, shared, state) VALUES ($1, $2, $3, $4, TRUE, $5::jsonb)', [randomUUID(), newId, user.id, v.name, toJson(remapIds(json<object>(v.state, {}), plan))]);
  }
  if (include.automations) {
    for (const a of await q.query<Row>('SELECT name, definition FROM automation_rules WHERE sheet_id = $1', [sourceId])) {
      await q.query('INSERT INTO automation_rules (id, sheet_id, name, enabled, definition, owner, created_at, updated_at) VALUES ($1, $2, $3, FALSE, $4::jsonb, $5, $6, $6)', [
        randomUUID(),
        newId,
        a.name,
        toJson(remapIds(json<object>(a.definition, {}), plan)),
        user.email,
        stamp,
      ]);
    }
  }
  if (include.forms) {
    for (const f of await q.query<Row>('SELECT name, definition, settings FROM forms WHERE sheet_id = $1', [sourceId])) {
      await q.query('INSERT INTO forms (id, sheet_id, slug, name, definition, active, settings) VALUES ($1, $2, $3, $4, $5::jsonb, FALSE, $6::jsonb)', [
        randomUUID(),
        newId,
        randomUUID(),
        f.name,
        toJson(remapIds(json<object>(f.definition, {}), plan)),
        toJson(json<object>(f.settings, {})),
      ]);
    }
  }
  await writeAudit(q, [{ sheetId: newId, action: 'sheet.copy', oldValue: sourceId, newValue: name, userEmail: user.email }]);
  return { id: newId, files };
}

/** Reports and dashboards of a copied workspace, pointed at the copied sheets and workspace. */
export async function copyAssetsInto(q: Queryable, o: { sourceWorkspaceId: string; workspaceId: string; user: AuthUser; plan: Map<string, string> }): Promise<void> {
  const stamp = now();
  // Only the reports and dashboards this person can view are copied, the same rule the sheets follow.
  const visibleTo = async (type: AssetType, rows: Row[]) => {
    const out: Row[] = [];
    for (const r of rows) {
      const access = await assetAccess(q, o.user, type, { id: r.id as string, workspaceId: o.sourceWorkspaceId });
      if (atLeast(access.role, 'viewer')) out.push(r);
    }
    return out;
  };
  const reports = await visibleTo('report', await q.query<Row>('SELECT id, name, definition FROM reports WHERE workspace_id = $1 AND deleted_at IS NULL', [o.sourceWorkspaceId]));
  const dashboards = await visibleTo('dashboard', await q.query<Row>('SELECT id, name, definition FROM dashboards WHERE workspace_id = $1 AND deleted_at IS NULL', [o.sourceWorkspaceId]));
  // Dashboards can show reports of the same workspace, so their ids go in the plan first.
  for (const r of reports) o.plan.set(r.id as string, randomUUID());
  for (const d of dashboards) o.plan.set(d.id as string, randomUUID());
  o.plan.set(o.sourceWorkspaceId, o.workspaceId);
  for (const [table, rows] of [['reports', reports], ['dashboards', dashboards]] as const) {
    for (const r of rows) {
      await q.query(`INSERT INTO ${table} (id, workspace_id, name, owner_email, definition, created_at, updated_at) VALUES ($1, $2, $3, $4, $5::jsonb, $6, $6)`, [
        o.plan.get(r.id as string)!,
        o.workspaceId,
        r.name,
        o.user.email,
        toJson(remapIds(json<object>(r.definition, {}), o.plan)),
        stamp,
      ]);
    }
  }
}

/** The folder structure of a copied workspace. Returns old folder id to new folder id. */
export async function copyFoldersInto(q: Queryable, o: { sourceWorkspaceId: string; workspaceId: string; user: AuthUser }): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  const rows = await q.query<Row>('SELECT id, parent_id, name FROM folders WHERE workspace_id = $1', [o.sourceWorkspaceId]);
  for (const r of rows) map.set(r.id as string, randomUUID());
  const stamp = now();
  // Parents before children: sort by how deep each folder is.
  const parentOf = new Map(rows.map((r) => [r.id as string, (r.parent_id as string | null) ?? null]));
  const depth = (id: string): number => (parentOf.get(id) ? 1 + depth(parentOf.get(id)!) : 0);
  for (const r of [...rows].sort((a, b) => depth(a.id as string) - depth(b.id as string))) {
    await q.query('INSERT INTO folders (id, workspace_id, parent_id, name, created_by, created_at) VALUES ($1, $2, $3, $4, $5, $6)', [
      map.get(r.id as string)!,
      o.workspaceId,
      r.parent_id ? map.get(r.parent_id as string)! : null,
      r.name,
      o.user.email,
      stamp,
    ]);
  }
  return map;
}
