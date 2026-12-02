import { useState } from 'react';
import type { Column, ScheduleSettings } from '@gridworks/shared';
import { ErrorNote, Modal } from './Modal';

interface Props {
  columns: Column[];
  current?: ScheduleSettings;
  onClose: () => void;
  onSave: (s: ScheduleSettings) => Promise<unknown>;
  onCreateColumn: (name: string, type: 'date' | 'text' | 'percent') => Promise<string | undefined>;
}

const NEW = '__new__';
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

export function ScheduleDialog({ columns, current, onClose, onSave, onCreateColumn }: Props) {
  const find = (names: string[], types: string[]) => columns.find((c) => types.includes(c.type) && names.includes(c.name.toLowerCase()))?.id ?? NEW;
  const [start, setStart] = useState(current?.startColumnId ?? find(['start', 'start date'], ['date']));
  const [end, setEnd] = useState(current?.endColumnId ?? find(['finish', 'end', 'end date', 'finish date'], ['date']));
  const [duration, setDuration] = useState(current?.durationColumnId ?? find(['duration'], ['text']));
  const [pred, setPred] = useState(current?.predecessorColumnId ?? find(['predecessors'], ['text']));
  const [pct, setPct] = useState(current?.percentColumnId ?? find(['% complete', 'percent complete', 'pct'], ['percent']));
  const [enabled, setEnabled] = useState(current?.enabled ?? true);
  const [workDays, setWorkDays] = useState<number[]>(current?.calendar?.workDays ?? [1, 2, 3, 4, 5]);
  const [holidays, setHolidays] = useState((current?.calendar?.holidays ?? []).join('\n'));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const picker = (label: string, value: string, set: (v: string) => void, types: string[], newLabel: string, optional = false) => (
    <label className="field">
      {label}
      <select value={value} onChange={(e) => set(e.target.value)} aria-label={label}>
        {optional && <option value="">None</option>}
        {columns
          .filter((c) => types.includes(c.type))
          .map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
        <option value={NEW}>+ Create “{newLabel}” column</option>
      </select>
    </label>
  );

  async function save() {
    setError(null);
    const list = holidays.split(/[\s,;]+/).filter(Boolean);
    const bad = list.find((h) => !/^\d{4}-\d{2}-\d{2}$/.test(h));
    if (bad) return setError(`Holiday "${bad}" is not a YYYY-MM-DD date.`);
    if (workDays.length === 0) return setError('Choose at least one working day.');
    setBusy(true);
    try {
      const resolve = async (v: string, name: string, type: 'date' | 'text' | 'percent') => {
        if (v !== NEW) return v;
        const id = await onCreateColumn(name, type);
        if (!id) throw new Error(`Could not create the ${name} column.`);
        return id;
      };
      const s: ScheduleSettings = {
        enabled,
        startColumnId: await resolve(start, 'Start', 'date'),
        endColumnId: await resolve(end, 'Finish', 'date'),
        durationColumnId: await resolve(duration, 'Duration', 'text'),
        predecessorColumnId: await resolve(pred, 'Predecessors', 'text'),
        ...(pct ? { percentColumnId: await resolve(pct, '% Complete', 'percent') } : {}),
        calendar: { workDays: [...workDays].sort(), holidays: [...new Set(list)].sort() },
      };
      await onSave(s);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal title="Dependencies & schedule" onClose={onClose}>
      <label className="check">
        <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} /> Enable dependencies
      </label>
      {picker('Start date', start, setStart, ['date'], 'Start')}
      {picker('End date', end, setEnd, ['date'], 'Finish')}
      {picker('Duration', duration, setDuration, ['text', 'number'], 'Duration')}
      {picker('Predecessors', pred, setPred, ['text'], 'Predecessors')}
      {picker('% Complete (optional)', pct, setPct, ['percent'], '% Complete', true)}
      <fieldset className="field">
        <legend>Working days</legend>
        {DAYS.map((d, i) => (
          <label key={d} className="check">
            <input type="checkbox" checked={workDays.includes(i)} onChange={(e) => setWorkDays(e.target.checked ? [...workDays, i] : workDays.filter((x) => x !== i))} /> {d}
          </label>
        ))}
      </fieldset>
      <label className="field">
        Holidays (YYYY-MM-DD, one per line)
        <textarea rows={4} value={holidays} onChange={(e) => setHolidays(e.target.value)} aria-label="Holidays" />
      </label>
      <ErrorNote error={error} />
      <div className="modal-actions">
        <button onClick={onClose}>Cancel</button>
        <button className="primary" disabled={busy} onClick={() => void save()}>
          {busy ? 'Saving…' : 'Save'}
        </button>
      </div>
    </Modal>
  );
}
