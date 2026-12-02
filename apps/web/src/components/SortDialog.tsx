import { useState } from 'react';
import { MAX_SORT_KEYS, type Column, type SortKey } from '@gridworks/shared';
import { ErrorNote, Modal } from './Modal';

interface Props {
  columns: Column[];
  keys: SortKey[];
  canReorder: boolean;
  onClose: () => void;
  onApply: (keys: SortKey[]) => void;
  onApplyPermanently: (keys: SortKey[]) => Promise<void>;
}

export function SortDialog({ columns, keys, canReorder, onClose, onApply, onApplyPermanently }: Props) {
  const [levels, setLevels] = useState<SortKey[]>(keys.length ? keys : [{ columnId: columns[0]?.id ?? '', direction: 'asc' }]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const patch = (i: number, next: Partial<SortKey>) => setLevels((l) => l.map((k, j) => (j === i ? { ...k, ...next } : k)));
  const free = (i: number) => columns.filter((c) => c.id === levels[i].columnId || !levels.some((k) => k.columnId === c.id));
  const addLevel = () => {
    const next = columns.find((c) => !levels.some((k) => k.columnId === c.id));
    if (next) setLevels([...levels, { columnId: next.id, direction: 'asc' }]);
  };

  const permanent = async () => {
    if (!window.confirm('Reorder the rows of this sheet permanently for everyone? This changes row order and cannot be undone except by moving rows back.')) return;
    setBusy(true);
    setError(null);
    try {
      await onApplyPermanently(levels);
      onClose();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title="Sort rows" onClose={onClose}>
      <p className="muted small">Rows are sorted within their parent, so the hierarchy is kept. Sorting only changes your view unless you apply it permanently.</p>
      {levels.map((k, i) => (
        <div className="filter-cond" key={i} role="group" aria-label={`Sort level ${i + 1}`}>
          <span className="muted">{i === 0 ? 'Sort by' : 'Then by'}</span>
          <select aria-label={`Sort level ${i + 1} column`} value={k.columnId} onChange={(e) => patch(i, { columnId: e.target.value })}>
            {free(i).map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
          <select aria-label={`Sort level ${i + 1} direction`} value={k.direction} onChange={(e) => patch(i, { direction: e.target.value as SortKey['direction'] })}>
            <option value="asc">Ascending (A→Z, low→high)</option>
            <option value="desc">Descending (Z→A, high→low)</option>
          </select>
          {levels.length > 1 && (
            <button className="icon-btn" onClick={() => setLevels(levels.filter((_, j) => j !== i))} aria-label={`Remove sort level ${i + 1}`}>
              ✕
            </button>
          )}
        </div>
      ))}
      <button className="link" onClick={addLevel} disabled={levels.length >= MAX_SORT_KEYS || levels.length >= columns.length}>
        + Add level
      </button>
      <ErrorNote error={error} />
      <div className="modal-actions">
        <button
          className="primary"
          disabled={busy || !levels[0]?.columnId}
          onClick={() => {
            onApply(levels);
            onClose();
          }}
        >
          Sort view
        </button>
        {canReorder && (
          <button onClick={permanent} disabled={busy || !levels[0]?.columnId}>
            Apply sort permanently
          </button>
        )}
        <span className="spacer" />
        {keys.length > 0 && (
          <button
            onClick={() => {
              onApply([]);
              onClose();
            }}
          >
            Clear sort
          </button>
        )}
        <button onClick={onClose}>Cancel</button>
      </div>
    </Modal>
  );
}
