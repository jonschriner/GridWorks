import { useCallback, useEffect, useState } from 'react';
import type { AutomationDefinition, AutomationRule, AutomationRun, Column } from '@gridworks/shared';
import { api } from '../api';
import { AutomationRuleEditor, type SheetChoice } from './AutomationRuleEditor';
import { RUN_STATUS_LABEL, describeAction, describeTrigger } from './automationText';
import { ErrorNote, Modal } from './Modal';

type Mode = { kind: 'list' } | { kind: 'edit'; rule: AutomationRule | null } | { kind: 'history'; rule: AutomationRule };

const when = (iso: string) => new Date(iso).toLocaleString();

function RunHistory({ sheetId, rule, onBack }: { sheetId: string; rule: AutomationRule; onBack: () => void }) {
  const [runs, setRuns] = useState<AutomationRun[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api.automationRuns(sheetId, rule.id).then(setRuns, (e: Error) => setError(e.message));
  }, [sheetId, rule.id]);
  return (
    <div>
      <button className="link" onClick={onBack}>
        ← All rules
      </button>
      <h3>Run history · {rule.name}</h3>
      <ErrorNote error={error} />
      {runs && runs.length === 0 && <p className="muted">This rule has not run yet.</p>}
      {runs && runs.length > 0 && (
        <table className="auto-table">
          <thead>
            <tr>
              <th>When</th>
              <th>Trigger</th>
              <th>Result</th>
              <th>Details</th>
            </tr>
          </thead>
          <tbody>
            {runs.map((r) => (
              <tr key={r.id}>
                <td>{when(r.ts)}</td>
                <td>{r.trigger.replace('_', ' ')}</td>
                <td>
                  <span className={`auto-status ${r.status}`}>{RUN_STATUS_LABEL[r.status]}</span>
                </td>
                <td>{r.error ?? r.actions.map((a) => `${a.ok ? '✓' : '✗'} ${a.message}`).join(' · ')}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

export function AutomationDialog({ sheetId, columns, onClose }: { sheetId: string; columns: Column[]; onClose: () => void }) {
  const [rules, setRules] = useState<AutomationRule[] | null>(null);
  const [sheets, setSheets] = useState<SheetChoice[]>([]);
  const [mode, setMode] = useState<Mode>({ kind: 'list' });
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => api.automations(sheetId).then(setRules, (e: Error) => setError(e.message)), [sheetId]);
  useEffect(() => {
    load();
    api.workspaces().then((ws) => setSheets(ws.flatMap((w) => w.sheets).filter((s) => s.id !== sheetId && (s.role === 'editor' || s.role === 'admin' || s.role === 'owner')).map((s) => ({ id: s.id, name: s.name }))), () => undefined);
  }, [load, sheetId]);

  const run = async (fn: () => Promise<unknown>) => {
    setError(null);
    try {
      await fn();
      await load();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const save = async (rule: AutomationRule | null, name: string, definition: AutomationDefinition) => {
    if (rule) await api.updateAutomation(sheetId, rule.id, { name, definition });
    else await api.createAutomation(sheetId, { name, enabled: false, definition });
    await load();
    setMode({ kind: 'list' });
  };

  return (
    <Modal title="Automation" onClose={onClose} wide>
      {mode.kind === 'edit' && (
        <AutomationRuleEditor
          columns={columns}
          sheets={sheets}
          initial={mode.rule && { name: mode.rule.name, definition: mode.rule.definition, gaps: mode.rule.gaps }}
          onSave={(name, definition) => save(mode.rule, name, definition)}
          onCancel={() => setMode({ kind: 'list' })}
        />
      )}
      {mode.kind === 'history' && <RunHistory sheetId={sheetId} rule={mode.rule} onBack={() => setMode({ kind: 'list' })} />}
      {mode.kind === 'list' && (
        <>
          <div className="auto-head">
            <p className="muted">Rules run automatically when rows change or dates arrive. They act with the permissions of the person who last turned them on.</p>
            <button className="primary" onClick={() => setMode({ kind: 'edit', rule: null })}>
              + New rule
            </button>
          </div>
          <ErrorNote error={error} />
          {rules === null && !error && <p className="muted">Loading…</p>}
          {rules && rules.length === 0 && <p className="muted">No automation rules yet. Create one to alert people, request updates, move rows and more.</p>}
          <ul className="auto-list">
            {rules?.map((r) => (
              <li key={r.id} className="auto-item">
                <label className="auto-toggle" title={r.gaps.length && !r.enabled ? `Finish the rule first: ${r.gaps[0]}` : undefined}>
                  <input type="checkbox" role="switch" checked={r.enabled} disabled={!r.enabled && r.gaps.length > 0} aria-label={`${r.enabled ? 'Disable' : 'Enable'} ${r.name}`} onChange={(e) => run(() => api.updateAutomation(sheetId, r.id, { enabled: e.target.checked }))} />
                </label>
                <div className="auto-summary">
                  <strong>{r.name}</strong>
                  <div className="muted">
                    {describeTrigger(r.definition, columns)} → {r.definition.actions.map((a) => describeAction(a, columns)).join('; ')}
                  </div>
                  <div className="auto-meta">
                    {r.gaps.length > 0 && <span className="auto-status skipped">Needs setup ({r.gaps.length})</span>}{' '}
                    {r.lastRun ? (
                      <span className={`auto-status ${r.lastRun.status}`}>
                        Last run {RUN_STATUS_LABEL[r.lastRun.status].toLowerCase()} · {when(r.lastRun.ts)}
                      </span>
                    ) : (
                      <span className="muted">Never run</span>
                    )}
                  </div>
                </div>
                <div className="auto-buttons">
                  <button className="link" onClick={() => setMode({ kind: 'history', rule: r })}>
                    History
                  </button>
                  <button className="link" onClick={() => setMode({ kind: 'edit', rule: r })}>
                    Edit
                  </button>
                  <button
                    className="link danger"
                    onClick={() => {
                      if (confirm(`Delete the rule “${r.name}”? Its run history is deleted too.`)) run(() => api.deleteAutomation(sheetId, r.id));
                    }}
                  >
                    Delete
                  </button>
                </div>
              </li>
            ))}
          </ul>
        </>
      )}
    </Modal>
  );
}
