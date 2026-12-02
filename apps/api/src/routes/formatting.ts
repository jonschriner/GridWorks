import type { FastifyInstance } from 'fastify';
import { isHexColor, parseRuleDefinition, STYLE_FLAGS, type CfRule, type CfRuleDefinition } from '@gridworks/shared';
import type { AppContext } from '../context.js';
import { toJson, type Queryable } from '../db/index.js';
import { badRequest, notFound } from '../errors.js';
import { requireSheet } from '../services/access.js';
import { writeAudit } from '../services/audit.js';
import { insertRule, loadCfRules, nextRulePosition, patchCellFormats, type FormatPatch } from '../services/formatting.js';
import { loadColumns } from '../services/sheetData.js';
import { body, currentUser, nowIso, params } from './util.js';

type SheetParams = { sheetId: string };
type RuleParams = SheetParams & { ruleId: string };

const MAX_RULES = 200;
const MAX_FORMAT_CELLS = 20_000;

const touch = (q: Queryable, sheetId: string) => q.query('UPDATE sheets SET updated_at = $2 WHERE id = $1', [sheetId, nowIso()]);

function parseFormatPatch(input: unknown): FormatPatch {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) throw badRequest('style must be an object.');
  const o = input as Record<string, unknown>;
  const patch: FormatPatch = {};
  for (const k of ['background', 'color'] as const) {
    if (o[k] === undefined) continue;
    if (o[k] !== null && !isHexColor(o[k])) throw badRequest(`${k} must be a #RRGGBB colour or null.`);
    patch[k] = o[k] === null ? null : (o[k] as string).toUpperCase();
  }
  for (const f of STYLE_FLAGS) {
    if (o[f] === undefined) continue;
    if (o[f] !== null && typeof o[f] !== 'boolean') throw badRequest(`${f} must be true, false or null.`);
    patch[f] = o[f] as boolean | null;
  }
  if (Object.keys(patch).length === 0) throw badRequest('style has nothing to change.');
  return patch;
}

const stringList = (v: unknown, name: string): string[] | undefined => {
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || !v.every((x): x is string => typeof x === 'string')) throw badRequest(`${name} must be a list of ids.`);
  return [...new Set(v)];
};

export function formattingRoutes(app: FastifyInstance, ctx: AppContext) {
  const { db } = ctx;

  const columnIdSet = async (q: Queryable, sheetId: string) => new Set((await loadColumns(q, sheetId)).map((c) => c.id));
  const describe = (d: CfRuleDefinition) => d.name ?? 'Untitled rule';

  /* ----------------------------- conditional formatting ----------------------------- */

  app.post('/api/sheets/:sheetId/cf-rules', async (req, reply) => {
    const user = currentUser(req);
    const { sheetId } = params<SheetParams>(req);
    await requireSheet(db, user, sheetId, 'editCells');
    const id = await db.tx(async (q) => {
      const parsed = parseRuleDefinition(req.body, await columnIdSet(q, sheetId));
      if (!parsed.ok) throw badRequest(parsed.error);
      if ((await loadCfRules(q, sheetId)).length >= MAX_RULES) throw badRequest(`A sheet can have at most ${MAX_RULES} formatting rules.`);
      const newId = await insertRule(q, sheetId, parsed.value, await nextRulePosition(q, sheetId), user.email);
      await writeAudit(q, [{ sheetId, action: 'cf.create', newValue: describe(parsed.value), userEmail: user.email }]);
      await touch(q, sheetId);
      return newId;
    });
    const rules = await loadCfRules(db, sheetId);
    return reply.code(201).send({ rule: rules.find((r) => r.id === id), rules });
  });

  app.patch('/api/sheets/:sheetId/cf-rules/:ruleId', async (req) => {
    const user = currentUser(req);
    const { sheetId, ruleId } = params<RuleParams>(req);
    await requireSheet(db, user, sheetId, 'editCells');
    await db.tx(async (q) => {
      const current = (await loadCfRules(q, sheetId)).find((r) => r.id === ruleId);
      if (!current) throw notFound('Rule not found');
      const { id: _id, sheetId: _sheet, position: _position, ...def } = current;
      const parsed = parseRuleDefinition({ ...def, ...body<CfRuleDefinition>(req) }, await columnIdSet(q, sheetId));
      if (!parsed.ok) throw badRequest(parsed.error);
      await q.query('UPDATE sheet_cf_rules SET definition = $2::jsonb, updated_by = $3, updated_at = $4 WHERE id = $1', [ruleId, toJson(parsed.value), user.email, nowIso()]);
      await writeAudit(q, [{ sheetId, action: 'cf.update', oldValue: describe(def), newValue: describe(parsed.value), userEmail: user.email }]);
      await touch(q, sheetId);
    });
    const rules = await loadCfRules(db, sheetId);
    return { rule: rules.find((r) => r.id === ruleId), rules };
  });

  app.delete('/api/sheets/:sheetId/cf-rules/:ruleId', async (req) => {
    const user = currentUser(req);
    const { sheetId, ruleId } = params<RuleParams>(req);
    await requireSheet(db, user, sheetId, 'editCells');
    await db.tx(async (q) => {
      const current = (await loadCfRules(q, sheetId)).find((r) => r.id === ruleId);
      if (!current) throw notFound('Rule not found');
      await q.query('DELETE FROM sheet_cf_rules WHERE id = $1', [ruleId]);
      await writeAudit(q, [{ sheetId, action: 'cf.delete', oldValue: describe(current), userEmail: user.email }]);
      await touch(q, sheetId);
    });
    return { rules: await loadCfRules(db, sheetId) };
  });

  app.post('/api/sheets/:sheetId/cf-rules/reorder', async (req) => {
    const user = currentUser(req);
    const { sheetId } = params<SheetParams>(req);
    await requireSheet(db, user, sheetId, 'editCells');
    const ids = stringList(body<{ ruleIds: string[] }>(req).ruleIds, 'ruleIds');
    await db.tx(async (q) => {
      const rules = await loadCfRules(q, sheetId);
      if (!ids || ids.length !== rules.length || !ids.every((id) => rules.some((r) => r.id === id))) {
        throw badRequest('ruleIds must list every rule of the sheet exactly once.');
      }
      const now = nowIso();
      for (const [i, id] of ids.entries()) {
        await q.query('UPDATE sheet_cf_rules SET position = $2, updated_by = $3, updated_at = $4 WHERE id = $1', [id, (i + 1) * 1024, user.email, now]);
      }
      await writeAudit(q, [{ sheetId, action: 'cf.reorder', userEmail: user.email }]);
      await touch(q, sheetId);
    });
    return { rules: await loadCfRules(db, sheetId) satisfies CfRule[] };
  });

  /* ------------------------------- static cell formats ------------------------------- */

  /**
   * Set or clear formatting on cells. Targets: `rowIds` (every column of those rows), `columnIds` (every row
   * of those columns), both (their intersection), and/or explicit `cells`. `style` is a patch: a value sets a
   * property, null/false clears it, omitted leaves it alone.
   */
  app.post('/api/sheets/:sheetId/formats', async (req) => {
    const user = currentUser(req);
    const { sheetId } = params<SheetParams>(req);
    await requireSheet(db, user, sheetId, 'editCells');
    const b = body<{ rowIds: string[]; columnIds: string[]; cells: { rowId: string; columnId: string }[]; style: unknown }>(req);
    const patch = parseFormatPatch(b.style);
    const rowIds = stringList(b.rowIds, 'rowIds');
    const columnIds = stringList(b.columnIds, 'columnIds');
    if (b.cells !== undefined && (!Array.isArray(b.cells) || !b.cells.every((c) => c && typeof c.rowId === 'string' && typeof c.columnId === 'string'))) {
      throw badRequest('cells must be a list of { rowId, columnId }.');
    }
    if (!rowIds && !columnIds && !b.cells) throw badRequest('Provide rowIds, columnIds or cells.');

    const changes = await db.tx(async (q) => {
      const sheetRows = (await q.query<{ id: string }>('SELECT id FROM sheet_rows WHERE sheet_id = $1', [sheetId])).map((r) => r.id);
      const sheetCols = [...(await columnIdSet(q, sheetId))];
      const rowSet = new Set(sheetRows);
      const colSet = new Set(sheetCols);
      const targets = new Map<string, { rowId: string; columnId: string }>();
      const add = (rowId: string, columnId: string) => {
        if (!rowSet.has(rowId) || !colSet.has(columnId)) throw notFound('Row or column not found');
        targets.set(`${rowId}\u0000${columnId}`, { rowId, columnId });
        if (targets.size > MAX_FORMAT_CELLS) throw badRequest(`Too many cells (max ${MAX_FORMAT_CELLS} per request).`);
      };
      if (rowIds || columnIds) for (const r of rowIds ?? sheetRows) for (const c of columnIds ?? sheetCols) add(r, c);
      for (const c of b.cells ?? []) add(c.rowId, c.columnId);

      const result = await patchCellFormats(q, sheetId, [...targets.values()], patch, user.email);
      if (result.length) {
        await writeAudit(q, [{ sheetId, action: 'format.cells', newValue: `${result.length} cell(s): ${Object.keys(patch).join(', ')}`, userEmail: user.email }]);
        await touch(q, sheetId);
      }
      return result;
    });
    return { changes };
  });
}
