import { useMemo, useState } from 'react';
import { groupRows, prepareRules, resolveRowStyles, type AggFn, type AggResult, type CellValue, type CfRuleDefinition, type GroupNode, type ReportColumn, type ReportRow, type SortKey } from '@gridworks/shared';
import { styleToCss, localToday } from '../formatting/cellStyles';
import { fmtAgg, toColumn, withPositions } from '../reportUi';
import { CellEditor } from './CellEditor';
import { CellView } from './CellView';
import { navigate } from '../router';

interface Props {
  columns: ReportColumn[];
  rows: ReportRow[];
  totals: Record<string, AggResult>;
  summaries: Record<string, AggFn>;
  group: SortKey[];
  cfRules: CfRuleDefinition[];
  contactNames: Record<string, string>;
  /** When set, cells of editable rows can be edited in place; resolves when the source sheet accepted the change. */
  onEdit?: (row: ReportRow, columnId: string, value: unknown) => Promise<void>;
}

const PAGE = 500;

export function ReportTable({ columns, rows, totals, summaries, group, cfRules, contactNames, onEdit }: Props) {
  const cols = useMemo(() => columns.map((c, i) => toColumn(c, i)), [columns]);
  const rules = useMemo(() => prepareRules(withPositions(cfRules)), [cfRules]);
  const today = localToday();
  const [limit, setLimit] = useState(PAGE);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [editing, setEditing] = useState<{ rowId: string; colId: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const names = useMemo(() => new Map(Object.entries(contactNames)), [contactNames]);
  const contacts = useMemo(() => Object.entries(contactNames).map(([email, displayName]) => ({ email, displayName })), [contactNames]);
  const tree = useMemo(() => (group.length ? groupRows(rows, cols, group, summaries, names) : []), [rows, cols, group, summaries, names]);
  const hasSummary = Object.keys(summaries).length > 0;

  const toggle = (key: string) =>
    setCollapsed((s) => {
      const n = new Set(s);
      if (!n.delete(key)) n.add(key);
      return n;
    });

  const commit = async (row: ReportRow, colId: string, value: unknown) => {
    setEditing(null);
    setError(null);
    try {
      await onEdit?.(row, colId, value);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  let rendered = 0;
  const dataRow = (r: ReportRow, indent: number) => {
    if (rendered >= limit) return null;
    rendered++;
    const styles = rules.length ? resolveRowStyles({ rules, columns: cols, values: r.values, ctx: { today } }) : {};
    return (
      <tr key={r.id} className={r.locked ? 'locked' : undefined}>
        {cols.map((c, i) => {
          const isEditing = editing?.rowId === r.id && editing.colId === c.id;
          const editable = !!onEdit && r.canEdit && !r.readOnly.includes(c.id) && c.type !== 'checkbox';
          return (
            <td
              key={c.id}
              data-col={c.id}
              style={{ ...(styles[c.id] ? styleToCss(styles[c.id]) : {}), paddingLeft: i === 0 ? 8 + indent * 16 : undefined }}
              className={editable ? 'editable' : undefined}
              onDoubleClick={() => editable && setEditing({ rowId: r.id, colId: c.id })}
            >
              {isEditing ? (
                <CellEditor column={c} raw={r.cells[c.id]} contacts={contacts} onCommit={(v) => commit(r, c.id, v)} onCancel={() => setEditing(null)} />
              ) : (
                <CellView
                  column={c}
                  value={r.values[c.id] as CellValue}
                  contactName={typeof r.values[c.id] === 'string' ? names.get(r.values[c.id] as string) : undefined}
                  readOnly={!(onEdit && r.canEdit && !r.readOnly.includes(c.id))}
                  onToggleCheckbox={() => commit(r, c.id, r.values[c.id] !== true)}
                />
              )}
            </td>
          );
        })}
        <td className="rt-source">
          <a href={`/sheets/${r.sheetId}?row=${r.id}`} title={`Open in ${r.sheetName}`} onClick={(e) => {
              if (e.metaKey || e.ctrlKey || e.button !== 0) return;
              e.preventDefault();
              navigate(`/sheets/${r.sheetId}?row=${r.id}`);
            }}>
            ↗ {r.sheetName}
          </a>
        </td>
      </tr>
    );
  };

  const renderGroup = (g: GroupNode<ReportRow>, path: string): React.ReactNode => {
    const key = `${path}/${g.key}`;
    const open = !collapsed.has(key);
    const col = columns.find((c) => c.id === g.columnId);
    return (
      <FragmentRows key={key}>
        <tr className="rt-group" style={{ ['--depth' as string]: g.depth }}>
          <td colSpan={1} onClick={() => toggle(key)}>
            <button className="link rt-toggle" aria-expanded={open} aria-label={`${open ? 'Collapse' : 'Expand'} ${g.label}`}>
              {open ? '▾' : '▸'}
            </button>{' '}
            <strong>{col?.name}:</strong> {g.label} <span className="muted">({g.rows.length})</span>
          </td>
          {columns.slice(1).map((c) => (
            <td key={c.id} className="rt-sum">
              {summaries[c.id] ? fmtAgg(summaries[c.id], toColumn(c), g.summary[c.id]) : ''}
            </td>
          ))}
          <td />
        </tr>
        {open && (g.children.length ? g.children.map((ch) => renderGroup(ch, key)) : g.rows.map((r) => dataRow(r, g.depth + 1)))}
      </FragmentRows>
    );
  };

  return (
    <div className="rt-wrap">
      {error && <div className="error-note">{error}</div>}
      <table className="rt">
        <thead>
          <tr>
            {columns.map((c) => (
              <th key={c.id} style={{ minWidth: c.width ?? 120 }}>
                {c.name}
              </th>
            ))}
            <th>Source</th>
          </tr>
        </thead>
        <tbody>
          {group.length ? tree.map((g) => renderGroup(g, '')) : rows.map((r) => dataRow(r, 0))}
          {rows.length === 0 && (
            <tr>
              <td colSpan={columns.length + 1} className="muted">
                No rows match this report.
              </td>
            </tr>
          )}
        </tbody>
        {hasSummary && (
          <tfoot>
            <tr>
              {columns.map((c, i) => (
                <td key={c.id} className="rt-sum">
                  {summaries[c.id] ? `${i === 0 ? 'Total · ' : ''}${fmtAgg(summaries[c.id], toColumn(c), totals[c.id] ?? null)}` : i === 0 ? 'Totals' : ''}
                </td>
              ))}
              <td />
            </tr>
          </tfoot>
        )}
      </table>
      {rendered >= limit && rows.length > limit && (
        <button className="link" onClick={() => setLimit((l) => l + PAGE)}>
          Show more rows
        </button>
      )}
    </div>
  );
}

function FragmentRows({ children }: { children: React.ReactNode }) {
  return <>{children}</>;
}
