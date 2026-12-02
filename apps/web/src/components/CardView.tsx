import { useMemo, useState } from 'react';
import type { Column, Row, SheetSettings } from '@gridworks/shared';
import { CellView } from './CellView';

interface Props {
  columns: Column[];
  rows: Row[]; // all rows in tree order
  hasChildren: Set<string>;
  settings: SheetSettings['card'];
  onSettings: (c: NonNullable<SheetSettings['card']>) => void;
  canEdit: boolean;
  onCommit: (rowId: string, colId: string, value: unknown) => void;
  onOpenRow: (rowId: string) => void;
  contacts: { email: string; displayName: string | null }[];
}

const UNCATEGORIZED = '__none__';

export function CardView(props: Props) {
  const { columns, rows } = props;
  const groupable = columns.filter((c) => c.type === 'dropdown');
  const group = groupable.find((c) => c.id === props.settings?.groupColumnId) ?? groupable[0];
  const primary = columns.find((c) => c.isPrimary);
  const [hideParents, setHideParents] = useState(true);
  const [dragId, setDragId] = useState<string | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const names = useMemo(() => new Map(props.contacts.map((c) => [c.email, c.displayName])), [props.contacts]);
  const detailCols = columns.filter((c) => c !== primary && c !== group && ['contact', 'date', 'percent'].includes(c.type)).slice(0, 4);

  if (!group) return <div className="empty-view">Add a Dropdown column to use the Card view.</div>;
  const lanes = [...(group.options.choices ?? []), UNCATEGORIZED];
  const visible = rows.filter((r) => !(hideParents && props.hasChildren.has(r.id)));
  const laneOf = (r: Row) => {
    const v = r.values[group.id];
    return typeof v === 'string' && lanes.includes(v) ? v : UNCATEGORIZED;
  };

  return (
    <div className="card-wrap">
      <div className="view-toolbar">
        <label>
          Group by
          <select value={group.id} onChange={(e) => props.onSettings({ groupColumnId: e.target.value })}>
            {groupable.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </label>
        <label className="check">
          <input type="checkbox" checked={hideParents} onChange={(e) => setHideParents(e.target.checked)} /> Hide parent rows
        </label>
        {!props.canEdit && <span className="muted">Read-only: you can’t move cards.</span>}
      </div>
      <div className="lanes">
        {lanes.map((lane) => {
          const cards = visible.filter((r) => laneOf(r) === lane);
          return (
            <section
              key={lane}
              className={`lane${over === lane ? ' over' : ''}`}
              onDragOver={(e) => {
                if (dragId && props.canEdit) {
                  e.preventDefault();
                  setOver(lane);
                }
              }}
              onDragLeave={() => setOver((o) => (o === lane ? null : o))}
              onDrop={(e) => {
                e.preventDefault();
                const id = dragId ?? e.dataTransfer.getData('text/plain');
                const row = rows.find((r) => r.id === id);
                if (row && laneOf(row) !== lane) props.onCommit(id, group.id, lane === UNCATEGORIZED ? null : lane);
                setDragId(null);
                setOver(null);
              }}
            >
              <header>
                <span>{lane === UNCATEGORIZED ? 'Uncategorized' : lane}</span>
                <span className="count">{cards.length}</span>
              </header>
              {cards.map((r) => (
                <article
                  key={r.id}
                  className="card"
                  draggable={props.canEdit}
                  onDragStart={(e) => {
                    setDragId(r.id);
                    e.dataTransfer.setData('text/plain', r.id);
                  }}
                  onDragEnd={() => setDragId(null)}
                  onClick={() => props.onOpenRow(r.id)}
                >
                  <div className="card-title">{String(r.values[primary?.id ?? ''] ?? '(untitled)')}</div>
                  {detailCols.map((c) =>
                    r.values[c.id] === null || r.values[c.id] === undefined || r.values[c.id] === '' ? null : (
                      <div key={c.id} className="card-field">
                        <span className="muted">{c.name}</span>
                        <CellView column={c} value={r.values[c.id]} contactName={names.get(String(r.values[c.id])) ?? null} readOnly />
                      </div>
                    ),
                  )}
                  {(r.commentCount > 0 || r.attachmentCount > 0) && (
                    <div className="card-foot">
                      {r.commentCount > 0 && <span>💬 {r.commentCount}</span>}
                      {r.attachmentCount > 0 && <span>📎 {r.attachmentCount}</span>}
                    </div>
                  )}
                </article>
              ))}
            </section>
          );
        })}
      </div>
    </div>
  );
}
