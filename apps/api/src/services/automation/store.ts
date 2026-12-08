import { randomUUID } from 'node:crypto';
import type { ActionResult, AutomationDefinition, AutomationRun, RunStatus, RunTrigger } from '@gridworks/shared';
import { bool, iso, isoOrNull, json, toJson, type Queryable } from '../../db/index.js';

export interface StoredRule {
  id: string;
  sheetId: string;
  name: string;
  enabled: boolean;
  definition: AutomationDefinition;
  owner: string;
  enabledAt: string | null;
  createdAt: string;
  updatedAt: string;
}

const mapRule = (r: Record<string, unknown>): StoredRule => ({
  id: r.id as string,
  sheetId: r.sheet_id as string,
  name: r.name as string,
  enabled: bool(r.enabled),
  definition: json(r.definition, {} as AutomationDefinition),
  owner: r.owner as string,
  enabledAt: isoOrNull(r.enabled_at),
  createdAt: iso(r.created_at),
  updatedAt: iso(r.updated_at),
});

export async function listRules(q: Queryable, sheetId: string, enabledOnly = false): Promise<StoredRule[]> {
  const rows = await q.query<Record<string, unknown>>(`SELECT * FROM automation_rules WHERE sheet_id = $1${enabledOnly ? ' AND enabled' : ''} ORDER BY created_at, id`, [sheetId]);
  return rows.map(mapRule);
}

/** Rules that fire by the clock (a date reached, or a schedule) rather than by a row event. */
export async function listDateRules(q: Queryable): Promise<StoredRule[]> {
  const rows = await q.query<Record<string, unknown>>(`SELECT * FROM automation_rules WHERE enabled AND definition->'trigger'->>'type' IN ('date_reached', 'scheduled')
       AND sheet_id IN (SELECT s.id FROM sheets s JOIN workspaces w ON w.id = s.workspace_id WHERE s.deleted_at IS NULL AND w.deleted_at IS NULL) ORDER BY created_at, id`);
  return rows.map(mapRule);
}

export async function getRule(q: Queryable, sheetId: string, ruleId: string): Promise<StoredRule | null> {
  const rows = await q.query<Record<string, unknown>>('SELECT * FROM automation_rules WHERE id = $1 AND sheet_id = $2', [ruleId, sheetId]);
  return rows[0] ? mapRule(rows[0]) : null;
}

export async function countRules(q: Queryable, sheetId: string): Promise<number> {
  return Number((await q.query<{ n: unknown }>('SELECT COUNT(*) AS n FROM automation_rules WHERE sheet_id = $1', [sheetId]))[0].n);
}

export async function insertRule(q: Queryable, r: { sheetId: string; name: string; enabled: boolean; definition: AutomationDefinition; owner: string }, now: string): Promise<string> {
  const id = randomUUID();
  await q.query(
    `INSERT INTO automation_rules (id, sheet_id, name, enabled, definition, owner, enabled_at, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $8)`,
    [id, r.sheetId, r.name, r.enabled, toJson(r.definition), r.owner, r.enabled ? now : null, now],
  );
  return id;
}

export async function saveRule(q: Queryable, rule: StoredRule, now: string): Promise<void> {
  await q.query('UPDATE automation_rules SET name = $2, enabled = $3, definition = $4::jsonb, owner = $5, enabled_at = $6, updated_at = $7 WHERE id = $1', [
    rule.id,
    rule.name,
    rule.enabled,
    toJson(rule.definition),
    rule.owner,
    rule.enabledAt,
    now,
  ]);
}

export async function deleteRule(q: Queryable, ruleId: string): Promise<void> {
  await q.query('DELETE FROM automation_rules WHERE id = $1', [ruleId]);
}

const mapRun = (r: Record<string, unknown>): AutomationRun => ({
  id: r.id as string,
  ruleId: r.rule_id as string,
  sheetId: r.sheet_id as string,
  rowId: (r.row_id as string | null) ?? null,
  trigger: r.trigger as RunTrigger,
  status: r.status as RunStatus,
  error: (r.error as string | null) ?? null,
  actions: json<ActionResult[]>(r.detail, []),
  depth: Number(r.depth ?? 0),
  ts: iso(r.ts),
});

export interface NewRun {
  ruleId: string;
  sheetId: string;
  rowId: string | null;
  trigger: RunTrigger;
  triggerKey?: string;
  status: RunStatus;
  error?: string | null;
  actions?: ActionResult[];
  depth: number;
}

/** Returns the run id, or null when a run with the same (rule, row, triggerKey) already exists. */
export async function insertRun(q: Queryable, r: NewRun, now: string): Promise<string | null> {
  const id = randomUUID();
  const rows = await q.query<{ id: string }>(
    `INSERT INTO automation_runs (id, rule_id, sheet_id, row_id, trigger, trigger_key, status, error, detail, depth, ts)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11)
     ON CONFLICT DO NOTHING RETURNING id`,
    [id, r.ruleId, r.sheetId, r.rowId, r.trigger, r.triggerKey ?? null, r.status, r.error ?? null, toJson(r.actions ?? []), r.depth, now],
  );
  return rows.length ? id : null;
}

export async function finishRun(q: Queryable, runId: string, status: RunStatus, error: string | null, actions: ActionResult[]): Promise<void> {
  await q.query('UPDATE automation_runs SET status = $2, error = $3, detail = $4::jsonb WHERE id = $1', [runId, status, error, toJson(actions)]);
}

export async function listRuns(q: Queryable, ruleId: string, limit: number): Promise<AutomationRun[]> {
  const rows = await q.query<Record<string, unknown>>('SELECT * FROM automation_runs WHERE rule_id = $1 ORDER BY ts DESC, id DESC LIMIT $2', [ruleId, limit]);
  return rows.map(mapRun);
}

export async function lastRuns(q: Queryable, sheetId: string): Promise<Map<string, AutomationRun>> {
  const rows = await q.query<Record<string, unknown>>('SELECT DISTINCT ON (rule_id) * FROM automation_runs WHERE sheet_id = $1 ORDER BY rule_id, ts DESC, id DESC', [sheetId]);
  return new Map(rows.map((r) => [r.rule_id as string, mapRun(r)]));
}

export async function pruneRuns(q: Queryable, olderThan: string): Promise<void> {
  await q.query('DELETE FROM automation_runs WHERE ts < $1', [olderThan]);
}
