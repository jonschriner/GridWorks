import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { dashboardRefs, parseDashboardDefinition, type DashboardDefinition, type WidgetData } from '@gridworks/shared';
import type { AppContext } from '../context.js';
import { toJson } from '../db/index.js';
import { badRequest } from '../errors.js';
import { requireWorkspace } from '../services/access.js';
import { assetAccess, getAsset, listAssets, requireAsset, type AssetRecord } from '../services/assets.js';
import { DashboardEvaluator } from '../services/dashboards.js';
import { visibleSheets } from '../services/reports.js';
import { body, currentUser, nowIso, params, query, requireString } from './util.js';

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

function todayParam(v: unknown): string {
  if (v === undefined || v === '') return new Date().toISOString().slice(0, 10);
  if (typeof v !== 'string' || !DAY_RE.test(v) || Number.isNaN(Date.parse(v))) throw badRequest('today must be YYYY-MM-DD.');
  return v;
}

export function dashboardRoutes(app: FastifyInstance, ctx: AppContext) {
  const { db } = ctx;

  async function validDefinition(user: ReturnType<typeof currentUser>, input: unknown): Promise<DashboardDefinition> {
    const parsed = parseDashboardDefinition(input);
    if (!parsed.ok) throw badRequest(parsed.error);
    const { sheetIds, reportIds } = dashboardRefs(parsed.value);
    if (sheetIds.length) {
      const visible = new Set((await visibleSheets(db, user, sheetIds.map((id) => ({ type: 'sheet' as const, id })))).map((s) => s.id));
      if (sheetIds.some((id) => !visible.has(id))) throw badRequest('A widget uses a sheet that does not exist or you cannot access.');
    }
    for (const rid of reportIds) {
      const report = await getAsset(db, 'report', rid);
      if (!report || !(await assetAccess(db, user, 'report', report)).role) throw badRequest('A widget uses a report that does not exist or you cannot access.');
    }
    return parsed.value;
  }

  const view = (a: AssetRecord<DashboardDefinition>, role: string) => ({
    id: a.id,
    workspaceId: a.workspaceId,
    workspaceName: a.workspaceName,
    name: a.name,
    ownerEmail: a.ownerEmail,
    role,
    definition: a.definition,
    createdAt: a.createdAt,
    updatedAt: a.updatedAt,
  });

  app.get('/api/dashboards', async (req) => listAssets(db, currentUser(req), 'dashboard'));

  app.post('/api/dashboards', async (req, reply) => {
    const user = currentUser(req);
    const b = body<{ name: string; workspaceId: string; definition: unknown }>(req);
    const name = requireString(b.name, 'name', 200);
    const workspaceId = requireString(b.workspaceId, 'workspaceId');
    await requireWorkspace(db, user, workspaceId, 'createSheet');
    const def = await validDefinition(user, b.definition ?? { widgets: [] });
    const id = randomUUID();
    const now = nowIso();
    await db.tx(async (q) => {
      await q.query('INSERT INTO dashboards (id, workspace_id, name, owner_email, definition, created_at, updated_at) VALUES ($1,$2,$3,$4,$5::jsonb,$6,$6)', [id, workspaceId, name, user.email, toJson(def), now]);
      await q.query(`INSERT INTO asset_shares (id, asset_type, asset_id, email, role, user_type, invited_by, created_at) VALUES ($1,'dashboard',$2,$3,'owner',$4,$3,$5)`, [randomUUID(), id, user.email, user.userType, now]);
    });
    const { asset, role } = await requireAsset<DashboardDefinition>(db, user, 'dashboard', id, 'view');
    return reply.code(201).send(view(asset, role as string));
  });

  app.get('/api/dashboards/:id', async (req) => {
    const { id } = params<{ id: string }>(req);
    const { asset, role } = await requireAsset<DashboardDefinition>(db, currentUser(req), 'dashboard', id, 'view');
    return view(asset, role as string);
  });

  app.patch('/api/dashboards/:id', async (req) => {
    const user = currentUser(req);
    const { id } = params<{ id: string }>(req);
    await requireAsset(db, user, 'dashboard', id, 'edit');
    const b = body<{ name: string; definition: unknown }>(req);
    const name = b.name === undefined ? null : requireString(b.name, 'name', 200);
    const def = b.definition === undefined ? null : await validDefinition(user, b.definition);
    if (name === null && def === null) throw badRequest('Nothing to update.');
    await db.query('UPDATE dashboards SET name = COALESCE($2, name), definition = COALESCE($3::jsonb, definition), updated_at = $4 WHERE id = $1', [id, name, def ? toJson(def) : null, nowIso()]);
    const { asset, role } = await requireAsset<DashboardDefinition>(db, user, 'dashboard', id, 'view');
    return view(asset, role as string);
  });

  app.delete('/api/dashboards/:id', async (req, reply) => {
    const { id } = params<{ id: string }>(req);
    await requireAsset(db, currentUser(req), 'dashboard', id, 'delete');
    await db.tx(async (q) => {
      await q.query('DELETE FROM dashboards WHERE id = $1', [id]);
      await q.query(`DELETE FROM asset_shares WHERE asset_type = 'dashboard' AND asset_id = $1`, [id]);
    });
    return reply.code(204).send();
  });

  // Widget data is computed with the viewer's own access to each source, so one dashboard can show different rows to different people.
  app.get('/api/dashboards/:id/data', async (req): Promise<Record<string, WidgetData>> => {
    const user = currentUser(req);
    const { id } = params<{ id: string }>(req);
    const { asset } = await requireAsset<DashboardDefinition>(db, user, 'dashboard', id, 'view');
    return new DashboardEvaluator(db, user, todayParam(query<{ today?: string }>(req).today)).all(asset.definition);
  });

  // Unsaved edits: evaluate a draft definition (the builder's live preview).
  app.post('/api/dashboards/preview', async (req): Promise<Record<string, WidgetData>> => {
    const user = currentUser(req);
    const def = await validDefinition(user, body<{ definition: unknown }>(req).definition);
    return new DashboardEvaluator(db, user, todayParam(query<{ today?: string }>(req).today)).all(def);
  });
}
