import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { atLeast, can, filterColumnIds, parseFilterDefinition, type FilterDefinition, type SavedFilter } from '@gridworks/shared';
import type { AppContext } from '../context.js';
import { bool, iso, json, toJson } from '../db/index.js';
import { badRequest, conflict, forbidden, notFound } from '../errors.js';
import { assertCan, requireSheet } from '../services/access.js';
import { writeAudit } from '../services/audit.js';
import { loadColumns } from '../services/sheetData.js';
import { body, currentUser, nowIso, params, requireString } from './util.js';

type SheetParams = { sheetId: string };
type FilterParams = SheetParams & { filterId: string };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UNIQUE_VIOLATION = '23505';

const SELECT = `SELECT f.id, f.sheet_id, f.name, f.shared, f.definition, f.created_at, f.owner_id, u.email AS owner_email
                  FROM sheet_filters f JOIN users u ON u.id = f.owner_id`;

function mapFilter(r: Record<string, unknown>): SavedFilter {
  return {
    id: r.id as string,
    sheetId: r.sheet_id as string,
    ownerEmail: r.owner_email as string,
    name: r.name as string,
    shared: bool(r.shared),
    definition: json<FilterDefinition>(r.definition, { match: 'all', showParents: true, conditions: [] }),
    createdAt: iso(r.created_at),
  };
}

export function filterRoutes(app: FastifyInstance, ctx: AppContext) {
  const { db } = ctx;

  async function validDefinition(sheetId: string, input: unknown): Promise<FilterDefinition> {
    const parsed = parseFilterDefinition(input);
    if (!parsed.ok) throw badRequest(parsed.error);
    const known = new Set((await loadColumns(db, sheetId)).map((c) => c.id));
    const unknown = filterColumnIds(parsed.value).find((id) => !known.has(id));
    if (unknown) throw badRequest(`Unknown column ${unknown}`);
    return parsed.value;
  }

  const requireBool = (v: unknown, name: string): boolean => {
    if (typeof v !== 'boolean') throw badRequest(`${name} must be true or false.`);
    return v;
  };

  app.get('/api/sheets/:sheetId/filters', async (req): Promise<SavedFilter[]> => {
    const user = currentUser(req);
    const { sheetId } = params<SheetParams>(req);
    await requireSheet(db, user, sheetId, 'view');
    const rows = await db.query<Record<string, unknown>>(`${SELECT} WHERE f.sheet_id = $1 AND (f.shared OR f.owner_id = $2) ORDER BY lower(f.name), f.id`, [sheetId, user.id]);
    return rows.map(mapFilter);
  });

  app.post('/api/sheets/:sheetId/filters', async (req, reply) => {
    const user = currentUser(req);
    const { sheetId } = params<SheetParams>(req);
    const b = body<{ name: string; shared: boolean; definition: unknown }>(req);
    const shared = b.shared === undefined ? false : requireBool(b.shared, 'shared');
    // Personal filters are a view preference, so any viewer may keep them; sharing one changes what everyone sees.
    await requireSheet(db, user, sheetId, shared ? 'editCells' : 'view');
    const name = requireString(b.name, 'name', 100);
    const definition = await validDefinition(sheetId, b.definition);
    const id = randomUUID();
    try {
      await db.tx(async (q) => {
        await q.query('INSERT INTO sheet_filters (id, sheet_id, owner_id, name, shared, definition, created_at) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)', [
          id,
          sheetId,
          user.id,
          name,
          shared,
          toJson(definition),
          nowIso(),
        ]);
        await writeAudit(q, [{ sheetId, action: 'filter.create', newValue: { id, name, shared }, userEmail: user.email }]);
      });
    } catch (e) {
      if ((e as { code?: string }).code === UNIQUE_VIOLATION) throw conflict(`A ${shared ? 'shared' : 'personal'} filter named "${name}" already exists.`);
      throw e;
    }
    const created = (await db.query<Record<string, unknown>>(`${SELECT} WHERE f.id = $1`, [id]))[0];
    return reply.code(201).send(mapFilter(created));
  });

  app.patch('/api/sheets/:sheetId/filters/:filterId', async (req) => {
    const user = currentUser(req);
    const { sheetId, filterId } = params<FilterParams>(req);
    const access = await requireSheet(db, user, sheetId, 'view');
    const existing = await loadVisible(sheetId, filterId, user.id);
    const b = body<{ name: string; shared: boolean; definition: unknown }>(req);
    const shared = b.shared === undefined ? existing.shared : requireBool(b.shared, 'shared');
    assertManage(access, existing, user.id);
    if (shared) assertCan(access, 'editCells');
    const name = b.name === undefined ? existing.name : requireString(b.name, 'name', 100);
    const definition = b.definition === undefined ? existing.definition : await validDefinition(sheetId, b.definition);
    try {
      await db.tx(async (q) => {
        await q.query('UPDATE sheet_filters SET name = $3, shared = $4, definition = $5::jsonb WHERE id = $1 AND sheet_id = $2', [filterId, sheetId, name, shared, toJson(definition)]);
        await writeAudit(q, [
          {
            sheetId,
            action: 'filter.update',
            oldValue: { id: filterId, name: existing.name, shared: existing.shared },
            newValue: { id: filterId, name, shared },
            userEmail: user.email,
          },
        ]);
      });
    } catch (e) {
      if ((e as { code?: string }).code === UNIQUE_VIOLATION) throw conflict(`A ${shared ? 'shared' : 'personal'} filter named "${name}" already exists.`);
      throw e;
    }
    return mapFilter((await db.query<Record<string, unknown>>(`${SELECT} WHERE f.id = $1`, [filterId]))[0]);
  });

  app.delete('/api/sheets/:sheetId/filters/:filterId', async (req, reply) => {
    const user = currentUser(req);
    const { sheetId, filterId } = params<FilterParams>(req);
    const access = await requireSheet(db, user, sheetId, 'view');
    const existing = await loadVisible(sheetId, filterId, user.id);
    assertManage(access, existing, user.id);
    await db.tx(async (q) => {
      await q.query('DELETE FROM sheet_filters WHERE id = $1 AND sheet_id = $2', [filterId, sheetId]);
      await writeAudit(q, [{ sheetId, action: 'filter.delete', oldValue: { id: filterId, name: existing.name, shared: existing.shared }, userEmail: user.email }]);
    });
    return reply.code(204).send();
  });

  /** Someone else's personal filter does not exist as far as this user can tell. */
  async function loadVisible(sheetId: string, filterId: string, userId: string): Promise<SavedFilter & { ownerId: string }> {
    if (!UUID_RE.test(filterId)) throw notFound('Filter not found');
    const r = (await db.query<Record<string, unknown>>(`${SELECT} WHERE f.id = $1 AND f.sheet_id = $2`, [filterId, sheetId]))[0];
    if (!r || (!bool(r.shared) && r.owner_id !== userId)) throw notFound('Filter not found');
    return { ...mapFilter(r), ownerId: r.owner_id as string };
  }

  /** Owners manage their own filters (shared ones only while they can still edit); sheet admins manage shared ones. */
  function assertManage(access: Awaited<ReturnType<typeof requireSheet>>, filter: SavedFilter & { ownerId: string }, userId: string): void {
    const isAdmin = access.userType === 'internal' && atLeast(access.role, 'admin');
    if (isAdmin && filter.shared) return;
    if (filter.ownerId !== userId) throw forbidden('Only the owner or a sheet admin can change a shared filter.');
    if (filter.shared && !can(access.role, access.userType, 'editCells')) throw forbidden('Your role can no longer change shared filters.');
  }
}
