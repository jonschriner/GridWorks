import type { FastifyInstance } from 'fastify';
import { checkDefinition, parseDefinition, DefinitionError, type AutomationDefinition, type AutomationRule } from '@gridworks/shared';
import type { AppContext } from '../context.js';
import { badRequest, conflict, notFound } from '../errors.js';
import { requireSheet } from '../services/access.js';
import { writeAudit } from '../services/audit.js';
import { countRules, deleteRule, getRule, insertRule, lastRuns, listRules, listRuns, saveRule, type StoredRule } from '../services/automation/store.js';
import { loadColumns } from '../services/sheetData.js';
import { body, currentUser, nowIso, params, query, requireString } from './util.js';

const MAX_RULES_PER_SHEET = 250;
const MAX_RUN_LIMIT = 200;

type SheetParams = { sheetId: string };
type RuleParams = SheetParams & { ruleId: string };

export function automationRoutes(app: FastifyInstance, ctx: AppContext) {
  const { db } = ctx;

  async function present(sheetId: string, rules: StoredRule[]): Promise<AutomationRule[]> {
    const columns = await loadColumns(db, sheetId);
    const last = await lastRuns(db, sheetId);
    return rules.map((r) => ({
      id: r.id,
      sheetId: r.sheetId,
      name: r.name,
      enabled: r.enabled,
      definition: r.definition,
      owner: r.owner,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
      lastRun: last.get(r.id) ?? null,
      gaps: checkDefinition(r.definition, columns).gaps,
    }));
  }

  function parse(raw: unknown): AutomationDefinition {
    try {
      return parseDefinition(raw);
    } catch (e) {
      if (e instanceof DefinitionError) throw badRequest(e.message);
      throw e;
    }
  }

  /** Reject unknown columns, and gaps when the rule is to be enabled; the author must be able to edit rows on any destination sheet. */
  async function validate(user: ReturnType<typeof currentUser>, sheetId: string, def: AutomationDefinition, enabled: boolean): Promise<void> {
    const { errors, gaps } = checkDefinition(def, await loadColumns(db, sheetId));
    if (errors.length) throw badRequest(errors[0]);
    if (enabled && gaps.length) throw badRequest(`Finish the rule before turning it on: ${gaps[0]}`);
    const destinations = new Set<string>();
    for (const a of def.actions) if ((a.type === 'move_row' || a.type === 'copy_row') && a.destination.sheetId && a.destination.sheetId !== sheetId) destinations.add(a.destination.sheetId);
    for (const id of destinations) await requireSheet(db, user, id, 'editRows');
  }

  const audit = (sheetId: string, action: string, ruleId: string, name: string, email: string) => writeAudit(db, [{ sheetId, action, newValue: { ruleId, name }, userEmail: email }]);

  app.get('/api/sheets/:sheetId/automations', async (req) => {
    const user = currentUser(req);
    const { sheetId } = params<SheetParams>(req);
    await requireSheet(db, user, sheetId, 'sendUpdateRequest');
    return present(sheetId, await listRules(db, sheetId));
  });

  app.post('/api/sheets/:sheetId/automations', async (req, reply) => {
    const user = currentUser(req);
    const { sheetId } = params<SheetParams>(req);
    await requireSheet(db, user, sheetId, 'sendUpdateRequest');
    const b = body<{ name: string; enabled: boolean; definition: unknown }>(req);
    const name = requireString(b.name, 'name', 200);
    const definition = parse(b.definition);
    const enabled = b.enabled === true;
    await validate(user, sheetId, definition, enabled);
    if ((await countRules(db, sheetId)) >= MAX_RULES_PER_SHEET) throw conflict(`A sheet can have at most ${MAX_RULES_PER_SHEET} automation rules.`);
    const id = await insertRule(db, { sheetId, name, enabled, definition, owner: user.email }, nowIso());
    await audit(sheetId, 'automation.create', id, name, user.email);
    return reply.code(201).send((await present(sheetId, [(await getRule(db, sheetId, id))!]))[0]);
  });

  async function load(sheetId: string, ruleId: string): Promise<StoredRule> {
    const rule = await getRule(db, sheetId, ruleId);
    if (!rule) throw notFound('Automation rule not found');
    return rule;
  }

  app.get('/api/sheets/:sheetId/automations/:ruleId', async (req) => {
    const user = currentUser(req);
    const { sheetId, ruleId } = params<RuleParams>(req);
    await requireSheet(db, user, sheetId, 'sendUpdateRequest');
    return (await present(sheetId, [await load(sheetId, ruleId)]))[0];
  });

  app.patch('/api/sheets/:sheetId/automations/:ruleId', async (req) => {
    const user = currentUser(req);
    const { sheetId, ruleId } = params<RuleParams>(req);
    await requireSheet(db, user, sheetId, 'sendUpdateRequest');
    const rule = await load(sheetId, ruleId);
    const b = body<{ name: string; enabled: boolean; definition: unknown }>(req);
    const next = { ...rule };
    if (b.name !== undefined) next.name = requireString(b.name, 'name', 200);
    if (b.definition !== undefined) next.definition = parse(b.definition);
    if (b.enabled !== undefined) {
      if (typeof b.enabled !== 'boolean') throw badRequest('enabled must be true or false.');
      next.enabled = b.enabled;
    }
    await validate(user, sheetId, next.definition, next.enabled);
    const now = nowIso();
    // The rule acts with the authority of whoever last defined or switched it on.
    if (b.definition !== undefined || (next.enabled && !rule.enabled)) next.owner = user.email;
    if (next.enabled && !rule.enabled) next.enabledAt = now;
    if (!next.enabled) next.enabledAt = null;
    await saveRule(db, next, now);
    const action = b.enabled === undefined ? 'automation.update' : b.enabled === rule.enabled ? 'automation.update' : b.enabled ? 'automation.enable' : 'automation.disable';
    await audit(sheetId, action, ruleId, next.name, user.email);
    return (await present(sheetId, [await load(sheetId, ruleId)]))[0];
  });

  for (const [path, enabled] of [['enable', true], ['disable', false]] as const) {
    app.post(`/api/sheets/:sheetId/automations/:ruleId/${path}`, async (req) => {
      const user = currentUser(req);
      const { sheetId, ruleId } = params<RuleParams>(req);
      await requireSheet(db, user, sheetId, 'sendUpdateRequest');
      const rule = await load(sheetId, ruleId);
      if (rule.enabled !== enabled) {
        await validate(user, sheetId, rule.definition, enabled);
        const now = nowIso();
        await saveRule(db, { ...rule, enabled, enabledAt: enabled ? now : null, owner: enabled ? user.email : rule.owner }, now);
        await audit(sheetId, `automation.${path}`, ruleId, rule.name, user.email);
      }
      return (await present(sheetId, [await load(sheetId, ruleId)]))[0];
    });
  }

  app.delete('/api/sheets/:sheetId/automations/:ruleId', async (req, reply) => {
    const user = currentUser(req);
    const { sheetId, ruleId } = params<RuleParams>(req);
    await requireSheet(db, user, sheetId, 'sendUpdateRequest');
    const rule = await load(sheetId, ruleId);
    await deleteRule(db, ruleId);
    await audit(sheetId, 'automation.delete', ruleId, rule.name, user.email);
    return reply.code(204).send();
  });

  app.get('/api/sheets/:sheetId/automations/:ruleId/runs', async (req) => {
    const user = currentUser(req);
    const { sheetId, ruleId } = params<RuleParams>(req);
    await requireSheet(db, user, sheetId, 'sendUpdateRequest');
    await load(sheetId, ruleId);
    const n = Number(query<{ limit?: string }>(req).limit ?? 50);
    return listRuns(db, ruleId, Number.isInteger(n) && n > 0 ? Math.min(n, MAX_RUN_LIMIT) : 50);
  });
}
