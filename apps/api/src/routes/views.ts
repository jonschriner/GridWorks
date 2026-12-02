import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { atLeast, can, emptyViewState, parseViewState, viewColumnRefs, MAX_VIEW_NAME, type SavedView, type SheetViews, type ViewState } from '@gridworks/shared';
import type { AppContext } from '../context.js';
import { bool, iso, json, toJson } from '../db/index.js';
import { badRequest, conflict, forbidden, notFound } from '../errors.js';
import { assertCan, requireSheet } from '../services/access.js';
import { writeAudit } from '../services/audit.js';
import { loadColumns } from '../services/sheetData.js';
import { body, currentUser, nowIso, params, requireString } from './util.js';

type SheetParams = { sheetId: string };
type ViewParams = SheetParams & { viewId: string };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UNIQUE_VIOLATION = '23505';
const MAX_VIEWS_PER_USER = 200;

const SELECT = `SELECT v.id, v.sheet_id, v.name, v.shared, v.state, v.created_at, v.updated_at, v.owner_id, u.email AS owner_email
                  FROM sheet_views v JOIN users u ON u.id = v.owner_id`;

type Row = Record<string, unknown>;
type Access = Awaited<ReturnType<typeof requireSheet>>;

function mapView(r: Row): SavedView {
  return {
    id: r.id as string,
    sheetId: r.sheet_id as string,
    ownerEmail: r.owner_email as string,
    name: r.name as string,
    shared: bool(r.shared),
    state: json<ViewState>(r.state, emptyViewState()),
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
  };
}

export function viewRoutes(app: FastifyInstance, ctx: AppContext) {
  const { db } = ctx;

  /** Display state only; it may only name columns of this sheet. Later column deletions are tolerated when applying. */
  async function validState(sheetId: string, input: unknown): Promise<ViewState> {
    const parsed = parseViewState(input);
    if (!parsed.ok) throw badRequest(parsed.error);
    const known = new Set((await loadColumns(db, sheetId)).map((c) => c.id));
    const unknown = viewColumnRefs(parsed.value).find((id) => !known.has(id));
    if (unknown) throw badRequest(`Unknown column ${unknown}`);
    return parsed.value;
  }

  const requireBool = (v: unknown, name: string): boolean => {
    if (typeof v !== 'boolean') throw badRequest(`${name} must be true or false.`);
    return v;
  };

  /** Someone else's personal view does not exist as far as this user can tell. */
  async function loadVisible(sheetId: string, viewId: string, userId: string): Promise<SavedView & { ownerId: string }> {
    if (!UUID_RE.test(viewId)) throw notFound('View not found');
    const r = (await db.query<Row>(`${SELECT} WHERE v.id = $1 AND v.sheet_id = $2`, [viewId, sheetId]))[0];
    if (!r || (!bool(r.shared) && r.owner_id !== userId)) throw notFound('View not found');
    return { ...mapView(r), ownerId: r.owner_id as string };
  }

  /** Owners manage their own views (shared ones only while they can still edit); sheet admins manage shared ones. */
  function assertManage(access: Access, view: SavedView & { ownerId: string }, userId: string): void {
    const isAdmin = access.userType === 'internal' && atLeast(access.role, 'admin');
    if (isAdmin && view.shared) return;
    if (view.ownerId !== userId) throw forbidden('Only the owner or a sheet admin can change a shared view.');
    if (view.shared && !can(access.role, access.userType, 'editCells')) throw forbidden('Your role can no longer change shared views.');
  }

  const dupMessage = (shared: boolean, name: string) => `A ${shared ? 'shared' : 'personal'} view named "${name}" already exists.`;

  app.get('/api/sheets/:sheetId/views', async (req): Promise<SheetViews> => {
    const user = currentUser(req);
    const { sheetId } = params<SheetParams>(req);
    await requireSheet(db, user, sheetId, 'view');
    const rows = await db.query<Row>(`${SELECT} WHERE v.sheet_id = $1 AND (v.shared OR v.owner_id = $2) ORDER BY lower(v.name), v.id`, [sheetId, user.id]);
    const views = rows.map(mapView);
    const def = (await db.query<{ view_id: string }>('SELECT view_id FROM sheet_view_defaults WHERE sheet_id = $1 AND user_id = $2', [sheetId, user.id]))[0];
    return { views, defaultViewId: def && views.some((v) => v.id === def.view_id) ? def.view_id : null };
  });

  app.get('/api/sheets/:sheetId/views/:viewId', async (req): Promise<SavedView> => {
    const user = currentUser(req);
    const { sheetId, viewId } = params<ViewParams>(req);
    await requireSheet(db, user, sheetId, 'view');
    const { ownerId: _o, ...view } = await loadVisible(sheetId, viewId, user.id);
    return view;
  });

  app.post('/api/sheets/:sheetId/views', async (req, reply) => {
    const user = currentUser(req);
    const { sheetId } = params<SheetParams>(req);
    const b = body<{ name: string; shared: boolean; state: unknown }>(req);
    const shared = b.shared === undefined ? false : requireBool(b.shared, 'shared');
    // Personal views are a display preference any viewer may keep; sharing one changes what everyone is offered.
    await requireSheet(db, user, sheetId, shared ? 'editCells' : 'view');
    const name = requireString(b.name, 'name', MAX_VIEW_NAME);
    const state = await validState(sheetId, b.state);
    const mine = (await db.query<{ n: number | string }>('SELECT count(*) AS n FROM sheet_views WHERE sheet_id = $1 AND owner_id = $2', [sheetId, user.id]))[0];
    if (Number(mine.n) >= MAX_VIEWS_PER_USER) throw badRequest(`You can keep at most ${MAX_VIEWS_PER_USER} views per sheet.`);
    const id = randomUUID();
    try {
      await db.tx(async (q) => {
        const now = nowIso();
        await q.query('INSERT INTO sheet_views (id, sheet_id, owner_id, name, shared, state, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $7)', [
          id,
          sheetId,
          user.id,
          name,
          shared,
          toJson(state),
          now,
        ]);
        await writeAudit(q, [{ sheetId, action: 'view.create', newValue: { id, name, shared }, userEmail: user.email }]);
      });
    } catch (e) {
      if ((e as { code?: string }).code === UNIQUE_VIOLATION) throw conflict(dupMessage(shared, name));
      throw e;
    }
    const { ownerId: _o, ...created } = await loadVisible(sheetId, id, user.id);
    return reply.code(201).send(created);
  });

  app.patch('/api/sheets/:sheetId/views/:viewId', async (req) => {
    const user = currentUser(req);
    const { sheetId, viewId } = params<ViewParams>(req);
    const access = await requireSheet(db, user, sheetId, 'view');
    const existing = await loadVisible(sheetId, viewId, user.id);
    const b = body<{ name: string; shared: boolean; state: unknown }>(req);
    const shared = b.shared === undefined ? existing.shared : requireBool(b.shared, 'shared');
    assertManage(access, existing, user.id);
    if (shared !== existing.shared && existing.ownerId !== user.id) throw forbidden('Only the owner can change whether a view is shared.');
    if (shared) assertCan(access, 'editCells');
    const name = b.name === undefined ? existing.name : requireString(b.name, 'name', MAX_VIEW_NAME);
    const state = b.state === undefined ? existing.state : await validState(sheetId, b.state);
    try {
      await db.tx(async (q) => {
        await q.query('UPDATE sheet_views SET name = $3, shared = $4, state = $5::jsonb, updated_at = $6 WHERE id = $1 AND sheet_id = $2', [viewId, sheetId, name, shared, toJson(state), nowIso()]);
        // Once a view stops being shared, other people can no longer keep it as their default.
        if (existing.shared && !shared) await q.query('DELETE FROM sheet_view_defaults WHERE view_id = $1 AND user_id <> $2', [viewId, existing.ownerId]);
        await writeAudit(q, [
          {
            sheetId,
            action: 'view.update',
            oldValue: { id: viewId, name: existing.name, shared: existing.shared },
            newValue: { id: viewId, name, shared },
            userEmail: user.email,
          },
        ]);
      });
    } catch (e) {
      if ((e as { code?: string }).code === UNIQUE_VIOLATION) throw conflict(dupMessage(shared, name));
      throw e;
    }
    const { ownerId: _o, ...updated } = await loadVisible(sheetId, viewId, user.id);
    return updated;
  });

  app.delete('/api/sheets/:sheetId/views/:viewId', async (req, reply) => {
    const user = currentUser(req);
    const { sheetId, viewId } = params<ViewParams>(req);
    const access = await requireSheet(db, user, sheetId, 'view');
    const existing = await loadVisible(sheetId, viewId, user.id);
    assertManage(access, existing, user.id);
    await db.tx(async (q) => {
      await q.query('DELETE FROM sheet_views WHERE id = $1 AND sheet_id = $2', [viewId, sheetId]);
      await writeAudit(q, [{ sheetId, action: 'view.delete', oldValue: { id: viewId, name: existing.name, shared: existing.shared }, userEmail: user.email }]);
    });
    return reply.code(204).send();
  });

  /** Set (or clear with null) the caller's own default view for this sheet. */
  app.put('/api/sheets/:sheetId/views/default', async (req): Promise<{ defaultViewId: string | null }> => {
    const user = currentUser(req);
    const { sheetId } = params<SheetParams>(req);
    await requireSheet(db, user, sheetId, 'view');
    const b = body<{ viewId: string | null }>(req);
    if (b.viewId === null || b.viewId === undefined) {
      await db.query('DELETE FROM sheet_view_defaults WHERE sheet_id = $1 AND user_id = $2', [sheetId, user.id]);
      return { defaultViewId: null };
    }
    if (typeof b.viewId !== 'string') throw badRequest('viewId must be a view id or null.');
    const view = await loadVisible(sheetId, b.viewId, user.id);
    await db.query(
      'INSERT INTO sheet_view_defaults (sheet_id, user_id, view_id) VALUES ($1, $2, $3) ON CONFLICT (sheet_id, user_id) DO UPDATE SET view_id = EXCLUDED.view_id',
      [sheetId, user.id, view.id],
    );
    return { defaultViewId: view.id };
  });
}
