import {
  checkDefinition,
  dateTriggerDue,
  evaluateGroup,
  lastScheduledOccurrence,
  can,
  type ActionResult,
  type ApprovalDecision,
  type AutomationDefinition,
  type CellValue,
  type Column,
  type RunStatus,
  type RunTrigger,
} from '@gridworks/shared';
import type { AuthUser } from '../../auth/index.js';
import type { Config } from '../../config.js';
import type { Db } from '../../db/index.js';
import type { EmailSender } from '../../email/index.js';
import type { NotificationService } from '../notifications.js';
import { effectiveAccess, getSheetRecord, type SheetRecord } from '../access.js';
import { loadColumns, loadRawRows, loadRows } from '../sheetData.js';
import { executeAction, notifyDigest, type ActionEnv, type RowEvent } from './actions.js';
import { finishRun, insertRun, listDateRules, listRules, pruneRuns, type StoredRule } from './store.js';

/** Automation-caused changes carry this marker so rules cannot trigger each other forever. */
export interface Origin {
  depth: number;
  /** Rule ids already running on the path that led here. */
  chain: string[];
}

export const MAX_DEPTH = 5;
/** A date trigger that came due while the server was down still fires if it is at most this old. */
export const DATE_LOOKBACK_MS = 24 * 60 * 60 * 1000;
const RUN_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
const PRUNE_EVERY_MS = 60 * 60 * 1000;

export interface EngineDeps {
  db: Db;
  email: EmailSender;
  cfg: Config;
  clock?: () => number;
  /** Optional in-app notifications (automation alerts and failures). */
  notifier?: NotificationService;
  log?: (message: string, err?: unknown) => void;
}

const ROOT: Origin = { depth: 0, chain: [] };
const MAX_ROWS_PER_SCHEDULED_RUN = 500;

/** Rows keep their original membership for the rest of the run, but later actions see their latest values (even if they no longer meet the conditions). */
async function matchingAfter<T extends { id: string }>(rows: T[], reload: () => Promise<T[]>): Promise<T[]> {
  const latest = new Map((await reload()).map((r) => [r.id, r]));
  return rows.map((r) => latest.get(r.id) ?? r);
}
const errMessage = (e: unknown) => (e instanceof Error ? e.message : String(e));

export class AutomationEngine {
  private readonly clock: () => number;
  private readonly log: (message: string, err?: unknown) => void;
  private lastPrune = 0;

  constructor(private readonly deps: EngineDeps) {
    this.clock = deps.clock ?? Date.now;
    this.log = deps.log ?? ((m, e) => console.error(m, e));
  }

  /** True when the sheet has an enabled rule a row event could fire; lets bulk callers skip per-row dispatch entirely. */
  async hasRowRules(sheetId: string): Promise<boolean> {
    try {
      return (await listRules(this.deps.db, sheetId, true)).some((r) => ['row_added', 'row_changed', 'row_added_or_changed'].includes(r.definition.trigger.type));
    } catch {
      return true;
    }
  }

  /**
   * Run every enabled rule on the sheet whose row trigger matches the event. Awaited by the request
   * that caused the event but never throws: failures are recorded in the runs table.
   */
  async dispatch(event: RowEvent, origin: Origin = ROOT): Promise<void> {
    try {
      if (event.kind === 'changed' && event.changes.length === 0) return;
      const wanted: RunTrigger = event.kind === 'added' ? 'row_added' : 'row_changed';
      const rules = (await listRules(this.deps.db, event.sheetId, true)).filter((r) => {
        const t = r.definition.trigger.type;
        return t === wanted || t === 'row_added_or_changed';
      });
      if (!rules.length) return;
      const columns = await loadColumns(this.deps.db, event.sheetId);
      const row = (await loadRows(this.deps.db, event.sheetId, columns)).find((r) => r.id === event.rowId);
      if (!row) return;
      const changes = Object.fromEntries(event.changes.map((c) => [c.columnId, c]));
      for (const rule of rules) {
        const def = rule.definition;
        if (!('when' in def.trigger)) continue;
        const ctx = { values: row.values, changes };
        if (!evaluateGroup(def.trigger.when, ctx) || !evaluateGroup(def.conditions, ctx)) continue;
        await this.execute(rule, event.rowId, wanted, origin, event.actor, null);
      }
    } catch (e) {
      this.log('automation dispatch failed', e);
    }
  }

  /** Fire date-based triggers that are due. Safe to call repeatedly and from several processes. */
  async tick(): Promise<number> {
    const now = this.clock();
    let fired = 0;
    try {
      if (now - this.lastPrune >= PRUNE_EVERY_MS) {
        this.lastPrune = now;
        await pruneRuns(this.deps.db, new Date(now - RUN_RETENTION_MS).toISOString());
      }
      for (const rule of await listDateRules(this.deps.db)) {
        try {
          fired += rule.definition.trigger.type === 'scheduled' ? await this.fireScheduledRule(rule, now) : await this.fireDateRule(rule, now);
        } catch (e) {
          this.log(`automation date rule ${rule.id} failed`, e);
        }
      }
    } catch (e) {
      this.log('automation tick failed', e);
    }
    return fired;
  }

  private async fireDateRule(rule: StoredRule, now: number): Promise<number> {
    const trigger = rule.definition.trigger;
    if (trigger.type !== 'date_reached') return 0;
    const sheet = await getSheetRecord(this.deps.db, rule.sheetId);
    if (!sheet) return 0;
    const columns = await loadColumns(this.deps.db, rule.sheetId);
    const dateCol = columns.find((c) => c.id === trigger.columnId);
    if (!dateCol) return 0;
    const earliest = Math.max(rule.enabledAt ? Date.parse(rule.enabledAt) : 0, now - DATE_LOOKBACK_MS);
    const tz = this.deps.cfg.automations.timeZone;

    const due: { rowId: string; key: string }[] = [];
    if (dateCol.type === 'formula') {
      for (const r of await loadRows(this.deps.db, rule.sheetId, columns)) this.collectDue(due, r.id, r.values[dateCol.id], trigger, tz, earliest, now);
    } else {
      for (const r of await loadRawRows(this.deps.db, rule.sheetId)) this.collectDue(due, r.id, r.cells[dateCol.id], trigger, tz, earliest, now);
    }

    let fired = 0;
    let rows: Awaited<ReturnType<typeof loadRows>> | null = null;
    for (const { rowId, key } of due) {
      const runId = await insertRun(this.deps.db, { ruleId: rule.id, sheetId: rule.sheetId, rowId, trigger: 'date_reached', triggerKey: key, status: 'running', depth: 0 }, new Date(now).toISOString());
      if (!runId) continue;
      rows ??= await loadRows(this.deps.db, rule.sheetId, columns);
      const row = rows.find((r) => r.id === rowId);
      if (!row || !evaluateGroup(rule.definition.conditions, { values: row.values, changes: {} })) {
        await finishRun(this.deps.db, runId, 'skipped', row ? 'Conditions not met.' : 'Row no longer exists.', []);
        continue;
      }
      await this.execute(rule, rowId, 'date_reached', ROOT, rule.owner, runId);
      fired++;
    }
    return fired;
  }

  /** Settled approval: run rules that listen for it. The caller has already recorded the outcome on the row. */
  async dispatchApproval(e: { sheetId: string; rowId: string; outcome: ApprovalDecision; approver: string; comment: string | null; actor: string }, origin: Origin = ROOT): Promise<void> {
    try {
      const rules = (await listRules(this.deps.db, e.sheetId, true)).filter((r) => {
        const t = r.definition.trigger;
        return t.type === 'approval_decided' && (t.outcome === 'any' || t.outcome === e.outcome);
      });
      if (!rules.length) return;
      const columns = await loadColumns(this.deps.db, e.sheetId);
      const row = (await loadRows(this.deps.db, e.sheetId, columns)).find((r) => r.id === e.rowId);
      if (!row) return;
      const vars = { approval: e.outcome === 'approved' ? 'Approved' : 'Declined', approver: e.approver, approvalComment: e.comment ?? '' };
      for (const rule of rules) {
        if (!evaluateGroup(rule.definition.conditions, { values: row.values, changes: {} })) continue;
        await this.execute(rule, e.rowId, 'approval_decided', origin, e.actor, null, vars);
      }
    } catch (err) {
      this.log('approval dispatch failed', err);
    }
  }

  /** Fire a scheduled rule for the latest occurrence that is due, once, however many servers or ticks see it. */
  private async fireScheduledRule(rule: StoredRule, now: number): Promise<number> {
    const trigger = rule.definition.trigger;
    if (trigger.type !== 'scheduled') return 0;
    const occ = lastScheduledOccurrence(trigger, now, this.deps.cfg.automations.timeZone, DATE_LOOKBACK_MS);
    if (!occ || (rule.enabledAt && occ.at <= Date.parse(rule.enabledAt))) return 0;
    const { db } = this.deps;
    const runId = await insertRun(db, { ruleId: rule.id, sheetId: rule.sheetId, rowId: null, trigger: 'scheduled', triggerKey: occ.key, status: 'running', depth: 0 }, new Date(now).toISOString());
    if (!runId) return 0;
    const results: ActionResult[] = [];
    const followUps: RowEvent[] = [];
    let status: RunStatus = 'success';
    let error: string | null = null;
    try {
      const matched = await this.performScheduled(rule, results, followUps);
      if (!matched) status = 'skipped';
      if (!matched) error = 'No rows met the conditions.';
    } catch (e) {
      status = 'failed';
      error = errMessage(e);
    }
    await finishRun(db, runId, status, error, results);
    if (status === 'failed') await this.deps.notifier?.automationFailed({ sheetId: rule.sheetId, rowId: null, owner: rule.owner, ruleName: rule.name, error: error ?? 'Unknown error' }).catch(() => undefined);
    for (const ev of followUps) await this.dispatch(ev, { depth: 1, chain: [rule.id] });
    return status === 'skipped' ? 0 : 1;
  }

  /** Run a scheduled rule's actions over every row that meets its conditions. Returns how many rows matched. */
  private async performScheduled(rule: StoredRule, results: ActionResult[], followUps: RowEvent[]): Promise<number> {
    const { db } = this.deps;
    const sheet = await getSheetRecord(db, rule.sheetId);
    if (!sheet) throw new Error('The sheet no longer exists.');
    const owner = await this.resolveOwner(rule.owner);
    const access = await effectiveAccess(db, owner, { workspaceId: sheet.workspaceId, sheetId: sheet.id });
    if (!access.role || !can(access.role, access.userType, 'editCells')) throw new Error(`${rule.owner} no longer has edit access to this sheet; ask a current editor to re-save the rule.`);
    const columns = await loadColumns(db, sheet.id);
    const problems = checkDefinition(rule.definition, columns);
    if (problems.errors.length) throw new Error(`The rule no longer matches the sheet: ${problems.errors[0]}`);
    const all = () => loadRows(db, sheet.id, columns);
    let rows = (await all()).filter((r) => evaluateGroup(rule.definition.conditions, { values: r.values, changes: {} }));
    if (!rows.length) return 0;
    if (rows.length > MAX_ROWS_PER_SCHEDULED_RUN) throw new Error(`${rows.length} rows matched; a scheduled rule acts on at most ${MAX_ROWS_PER_SCHEDULED_RUN}. Narrow its conditions.`);
    const tz = this.deps.cfg.automations.timeZone;
    const gone = new Set<string>();
    const envFor = (r: { id: string; values: Record<string, CellValue> }): ActionEnv => ({ db, email: this.deps.email, notifier: this.deps.notifier, cfg: this.deps.cfg, now: this.clock(), sheet, rowId: r.id, values: r.values, columns, owner, ownerRole: access.role!, actor: rule.owner, ruleId: rule.id });
    for (const action of rule.definition.actions) {
      const live = rows.filter((r) => !gone.has(r.id));
      if (!live.length) {
        results.push({ type: action.type, ok: true, message: 'Skipped: no rows left on this sheet.' });
        continue;
      }
      try {
        if (action.type === 'notify') {
          const out = await notifyDigest(action, envFor(live[0]), live.map((r) => ({ rowId: r.id, values: r.values })));
          results.push({ type: action.type, ok: true, message: out.message });
          continue;
        }
        let failed = 0;
        let firstError = '';
        for (const r of live) {
          try {
            const out = await executeAction(action, envFor(r), tz);
            followUps.push(...out.events);
            if (out.rowGone) gone.add(r.id);
          } catch (e) {
            failed++;
            firstError ||= errMessage(e);
          }
        }
        results.push({ type: action.type, ok: failed === 0, message: failed ? `Failed for ${failed} of ${live.length} rows: ${firstError}` : `Applied to ${live.length} row${live.length === 1 ? '' : 's'}.` });
        if (failed === live.length) throw new Error(firstError);
        if (followUps.length) rows = await matchingAfter(rows, all);
      } catch (e) {
        if (!results.some((x) => x.type === action.type && !x.ok)) results.push({ type: action.type, ok: false, message: errMessage(e) });
        throw e;
      }
    }
    return rows.length;
  }

  private collectDue(out: { rowId: string; key: string }[], rowId: string, value: unknown, t: Extract<AutomationDefinition['trigger'], { type: 'date_reached' }>, tz: string, earliest: number, now: number) {
    const at = dateTriggerDue(value, t.offsetDays, t.time, tz);
    if (at === null || at > now || at <= earliest) return;
    out.push({ rowId, key: `${String(value).slice(0, 10)}|${t.offsetDays}|${t.time}` });
  }

  /** Record and perform one run. `claimed` is a run row already inserted by the scheduler. */
  private async execute(rule: StoredRule, rowId: string, trigger: RunTrigger, origin: Origin, actor: string, claimed: string | null, vars?: Record<string, string>): Promise<void> {
    const { db } = this.deps;
    const now = new Date(this.clock()).toISOString();
    const base = { ruleId: rule.id, sheetId: rule.sheetId, rowId, trigger, depth: origin.depth };
    try {
      if (origin.chain.includes(rule.id) || origin.depth >= MAX_DEPTH) {
        const why = origin.chain.includes(rule.id) ? 'Skipped: this rule was already triggered by its own changes.' : `Skipped: automations triggered more than ${MAX_DEPTH} levels deep.`;
        await insertRun(db, { ...base, status: 'skipped', error: why }, now);
        return;
      }
      const runId = claimed ?? (await insertRun(db, { ...base, status: 'running' }, now));
      if (!runId) return;
      const results: ActionResult[] = [];
      let status: RunStatus = 'success';
      let error: string | null = null;
      const followUps: RowEvent[] = [];
      try {
        await this.perform(rule, rowId, actor, results, followUps, vars);
      } catch (e) {
        status = 'failed';
        error = errMessage(e);
      }
      await finishRun(db, runId, status, error, results);
      if (status === 'failed') {
        await this.deps.notifier?.automationFailed({ sheetId: rule.sheetId, rowId, owner: rule.owner, ruleName: rule.name, error: error ?? 'Unknown error' }).catch(() => undefined);
      }
      const next: Origin = { depth: origin.depth + 1, chain: [...origin.chain, rule.id] };
      for (const ev of followUps) await this.dispatch(ev, next);
    } catch (e) {
      this.log(`automation rule ${rule.id} could not be recorded`, e);
    }
  }

  private async perform(rule: StoredRule, rowId: string, actor: string, results: ActionResult[], followUps: RowEvent[], vars?: Record<string, string>): Promise<void> {
    const { db } = this.deps;
    const sheet = await getSheetRecord(db, rule.sheetId);
    if (!sheet) throw new Error('The sheet no longer exists.');
    const owner = await this.resolveOwner(rule.owner);
    const access = await effectiveAccess(db, owner, { workspaceId: sheet.workspaceId, sheetId: sheet.id });
    if (!access.role || !can(access.role, access.userType, 'editCells')) throw new Error(`${rule.owner} no longer has edit access to this sheet; ask a current editor to re-save the rule.`);
    const columns = await loadColumns(db, sheet.id);
    const problems = checkDefinition(rule.definition, columns);
    if (problems.errors.length) throw new Error(`The rule no longer matches the sheet: ${problems.errors[0]}`);

    let values = await this.currentValues(sheet, columns, rowId);
    const tz = this.deps.cfg.automations.timeZone;
    let gone = false;
    for (const action of rule.definition.actions) {
      if (gone) {
        results.push({ type: action.type, ok: true, message: 'Skipped: the row was moved to another sheet.' });
        continue;
      }
      try {
        const out = await executeAction(action, { db, email: this.deps.email, notifier: this.deps.notifier, cfg: this.deps.cfg, now: this.clock(), sheet, rowId, values, columns, owner, ownerRole: access.role, actor, vars, ruleId: rule.id }, tz);
        results.push({ type: action.type, ok: true, message: out.message });
        followUps.push(...out.events);
        gone = out.rowGone === true;
        if (!gone && out.events.some((e) => e.sheetId === sheet.id && e.rowId === rowId)) values = await this.currentValues(sheet, columns, rowId);
      } catch (e) {
        results.push({ type: action.type, ok: false, message: errMessage(e) });
        throw e;
      }
    }
  }

  private async currentValues(sheet: SheetRecord, columns: Column[], rowId: string): Promise<Record<string, CellValue>> {
    const row = (await loadRows(this.deps.db, sheet.id, columns)).find((r) => r.id === rowId);
    if (!row) throw new Error('The row no longer exists.');
    return row.values;
  }

  /** Rules act as the person who last defined them; an unknown owner is treated as external (least privilege). */
  private async resolveOwner(email: string): Promise<AuthUser> {
    const r = (await this.deps.db.query<{ id: string; display_name: string; user_type: AuthUser['userType']; issuer: AuthUser['issuer'] }>('SELECT id, display_name, user_type, issuer FROM users WHERE email = $1', [email]))[0];
    return r ? { id: r.id, email, displayName: r.display_name, userType: r.user_type, issuer: r.issuer } : { id: email, email, displayName: email, userType: 'external', issuer: 'external' };
  }
}
