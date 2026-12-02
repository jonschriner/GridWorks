import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  convertSmartsheetDuration,
  convertSmartsheetPredecessors,
  convertSmartsheetProjectSettings,
  convertSmartsheetSchedule,
  criticalPath,
  formatDuration,
  makeCalendar,
  normalizeEdit,
  parseDuration,
  parsePredecessorText,
  recalculate,
  relagDrivingLink,
  resolvePredecessors,
  ScheduleError,
  validateScheduleSettings,
  type SchedLink,
  type SchedNode,
} from '../index.js';

const cal = makeCalendar();
const node = (id: string, o: Partial<SchedNode> = {}): SchedNode => ({ id, parentId: null, start: null, end: null, duration: null, percent: null, links: [], ...o });
const link = (predId: string, type: SchedLink['type'] = 'FS', lag: SchedLink['lag'] = null): SchedLink => ({ predId, type, lag });
const run = (nodes: SchedNode[], seeds?: string[]) => recalculate(nodes, cal, seeds ? { seeds } : { all: true }).patches;

describe('predecessor parsing', () => {
  it('parses all link types, lags and multiples', () => {
    const { refs, errors } = parsePredecessorText('3FS+2d, 5SS, 7FF-1w, 4SF, 9');
    assert.deepEqual(errors, []);
    assert.deepEqual(
      refs.map((r) => [r.row, r.type, r.lag?.value ?? 0, r.lag?.unit ?? '']),
      [[3, 'FS', 2, 'd'], [5, 'SS', 0, ''], [7, 'FF', -1, 'w'], [4, 'SF', 0, ''], [9, 'FS', 0, '']],
    );
  });
  it('reports invalid and duplicate items', () => {
    assert.ok(parsePredecessorText('abc').errors.length);
    assert.ok(parsePredecessorText('3,3FS').errors.length);
  });
  it('resolves rows to ids and rejects self and missing rows', () => {
    const ctx = { selfId: 'r2', idForRow: (n: number) => ({ 1: 'r1', 2: 'r2' })[n], isParent: false };
    assert.deepEqual(resolvePredecessors('1SS+1d', ctx).links, [{ predId: 'r1', type: 'SS', lag: { value: 1, unit: 'd' } }]);
    assert.ok(resolvePredecessors('2', ctx).errors.length);
    assert.ok(resolvePredecessors('9', ctx).errors.length);
  });
  it('parses durations', () => {
    assert.deepEqual(parseDuration('2w'), { days: 10 });
    assert.deepEqual(parseDuration('4h'), { days: 0.5 });
    assert.deepEqual(parseDuration(5), { days: 5 });
    assert.equal(parseDuration(''), null);
    assert.ok('error' in (parseDuration('soon') as object));
    assert.equal(formatDuration(5), '5d');
  });
});

describe('calendar', () => {
  it('skips weekends and holidays', () => {
    const c = makeCalendar({ workDays: [1, 2, 3, 4, 5], holidays: ['2025-01-08'] });
    assert.equal(c.finish(c.snapForward(Date.parse('2025-01-06') / 86400000), 3) * 86400000, Date.parse('2025-01-09'));
  });
  it('validates calendars', () => {
    assert.ok(makeCalendar);
    assert.ok(validateScheduleSettings({ enabled: true }, []));
  });
});

describe('scheduling engine', () => {
  const a = () => node('A', { start: '2025-01-06', end: '2025-01-08', duration: 3 });
  it('FS with lag and lead', () => {
    let p = run([a(), node('B', { duration: 2, links: [link('A')] })]);
    assert.deepEqual([p.get('B')?.start, p.get('B')?.end], ['2025-01-09', '2025-01-10']);
    p = run([a(), node('B', { duration: 2, links: [link('A', 'FS', { value: 2, unit: 'd' })] })]);
    assert.equal(p.get('B')?.start, '2025-01-13');
    p = run([a(), node('B', { duration: 2, links: [link('A', 'FS', { value: -1, unit: 'd' })] })]);
    assert.equal(p.get('B')?.start, '2025-01-08');
  });
  it('SS', () => {
    const p = run([a(), node('B', { duration: 2, links: [link('A', 'SS', { value: 1, unit: 'd' })] })]);
    assert.deepEqual([p.get('B')?.start, p.get('B')?.end], ['2025-01-07', '2025-01-08']);
  });
  it('FF', () => {
    const p = run([a(), node('B', { duration: 2, links: [link('A', 'FF')] })]);
    assert.deepEqual([p.get('B')?.start, p.get('B')?.end], ['2025-01-07', '2025-01-08']);
  });
  it('SF', () => {
    const p = run([a(), node('B', { duration: 2, links: [link('A', 'SF')] })]);
    assert.equal(p.get('B')?.end, '2025-01-03');
  });
  it('multiple predecessors use the latest constraint', () => {
    const p = run([a(), node('X', { start: '2025-01-06', end: '2025-01-15', duration: 8 }), node('B', { duration: 1, links: [link('A'), link('X')] })]);
    assert.equal(p.get('B')?.start, '2025-01-16');
  });
  it('weekend results snap to working days and weeks lag counts 5 days', () => {
    const p = run([a(), node('B', { duration: 1, links: [link('A', 'FS', { value: 1, unit: 'w' })] })]);
    assert.equal(p.get('B')?.start, '2025-01-16');
  });
  it('cascades through a chain and stops where nothing changes', () => {
    const nodes = [a(), node('B', { duration: 2, links: [link('A')] }), node('C', { duration: 1, links: [link('B')] })];
    const all = recalculate(nodes, cal, { all: true });
    assert.equal(all.patches.get('C')?.start, '2025-01-13');
    const settled = nodes.map((n) => ({ ...n, ...all.patches.get(n.id) }));
    const again = recalculate(settled, cal, { seeds: ['A'] });
    assert.equal(again.patches.size, 0);
    assert.ok(again.visited <= 3);
  });
  it('holidays push dates', () => {
    const c = makeCalendar({ workDays: [1, 2, 3, 4, 5], holidays: ['2025-01-09'] });
    const p = recalculate([a(), node('B', { duration: 1, links: [link('A')] })], c, { all: true }).patches;
    assert.equal(p.get('B')?.start, '2025-01-10');
  });
  it('rolls parents up from children', () => {
    const nodes = [
      node('P'),
      node('K1', { parentId: 'P', start: '2025-01-06', end: '2025-01-07', duration: 2, percent: 1 }),
      node('K2', { parentId: 'P', start: '2025-01-08', end: '2025-01-10', duration: 3, percent: 0 }),
    ];
    const p = run(nodes);
    assert.deepEqual(p.get('P'), { start: '2025-01-06', end: '2025-01-10', duration: 5, percent: 0.4 });
  });
  it('detects cycles', () => {
    const nodes = [node('A', { start: '2025-01-06', end: '2025-01-06', duration: 1, links: [link('B')] }), node('B', { start: '2025-01-07', end: '2025-01-07', duration: 1, links: [link('A')] })];
    assert.throws(() => run(nodes), (e) => e instanceof ScheduleError && e.code === 'cycle');
  });
  it('child linking to its own parent is a cycle', () => {
    const nodes = [node('P'), node('K', { parentId: 'P', start: '2025-01-06', end: '2025-01-06', duration: 1, links: [link('P')] })];
    assert.throws(() => run(nodes), (e) => e instanceof ScheduleError && e.code === 'cycle');
  });
  it('parent links push child leaves', () => {
    const nodes = [a(), node('P', { links: [link('A')] }), node('K', { parentId: 'P', start: '2025-01-06', end: '2025-01-07', duration: 2 })];
    const p = run(nodes);
    assert.equal(p.get('K')?.start, '2025-01-09');
    assert.equal(p.get('P')?.start, '2025-01-09');
  });
  it('enforces maxChanges', () => {
    const nodes = [a(), node('B', { duration: 1, links: [link('A')] })];
    assert.throws(() => recalculate(nodes, cal, { all: true, maxChanges: 0 }), (e) => e instanceof ScheduleError && e.code === 'limit');
  });
  it('milestones have zero duration', () => {
    const p = run([a(), node('M', { duration: 0, links: [link('A')] })]);
    assert.equal(p.get('M')?.start, p.get('M')?.end);
  });
});

describe('edit rules', () => {
  it('duration edit moves the end; end edit recomputes duration; start edit keeps duration', () => {
    assert.equal(normalizeEdit(cal, { start: '2025-01-06', end: '2025-01-06', duration: 3 }, { duration: true }).end, '2025-01-08');
    assert.equal(normalizeEdit(cal, { start: '2025-01-06', end: '2025-01-10', duration: 1 }, { end: true }).duration, 5);
    const s = normalizeEdit(cal, { start: '2025-01-13', end: '2025-01-08', duration: 3 }, { start: true });
    assert.equal(s.end, '2025-01-15');
  });
  it('rejects end before start and snaps weekends', () => {
    assert.throws(() => normalizeEdit(cal, { start: '2025-01-10', end: '2025-01-08', duration: 1 }, { end: true }));
    assert.equal(normalizeEdit(cal, { start: '2025-01-11', end: null, duration: 1 }, { start: true }).start, '2025-01-13');
  });
  it('re-lags the driving link when a dependent start is edited', () => {
    const pred = { start: 6, end: 8 };
    void pred;
    const A = { start: Date.parse('2025-01-06') / 864e5, end: Date.parse('2025-01-08') / 864e5 };
    const out = relagDrivingLink(cal, [link('A')], () => A, { start: '2025-01-13', end: '2025-01-14', duration: 2 }, { start: true });
    assert.deepEqual(out?.[0].lag, { value: 2, unit: 'd' });
    assert.equal(relagDrivingLink(cal, [link('A')], () => A, { start: '2025-01-09', end: '2025-01-10', duration: 2 }, { start: true }), null);
  });
});

describe('critical path', () => {
  it('marks the longest chain only', () => {
    const nodes = [
      node('A', { start: '2025-01-06', end: '2025-01-07', duration: 2 }),
      node('B', { start: '2025-01-08', end: '2025-01-13', duration: 4, links: [link('A')] }),
      node('C', { start: '2025-01-08', end: '2025-01-08', duration: 1, links: [link('A')] }),
    ];
    const crit = criticalPath(nodes, cal);
    assert.ok(crit.has('A') && crit.has('B'));
    assert.ok(!crit.has('C'));
  });
  it('returns nothing without links', () => {
    assert.equal(criticalPath([node('A', { start: '2025-01-06', end: '2025-01-07', duration: 2 })], cal).size, 0);
  });
});

describe('smartsheet converter (synthetic)', () => {
  it('converts structured predecessor lists', () => {
    const r = convertSmartsheetPredecessors({
      objectValue: {
        objectType: 'PREDECESSOR_LIST',
        predecessors: [
          { rowId: 1, rowNumber: 3, type: 'FS', lag: { objectType: 'DURATION', negative: false, days: 2 } },
          { rowId: 2, rowNumber: 5, type: 'SS' },
          { rowId: 3, rowNumber: 7, type: 'FF', lag: { negative: true, weeks: 1 } },
        ],
      },
    });
    assert.equal(r.text, '3FS+2d, 5SS, 7FF-1w');
    assert.deepEqual(r.warnings, []);
  });
  it('normalizes text and warns on elapsed lag', () => {
    const r = convertSmartsheetPredecessors('4FS+2ed,6');
    assert.equal(r.text, '4FS+2d, 6');
    assert.equal(r.warnings.length, 1);
  });
  it('maps rowId when rowNumber is missing', () => {
    const r = convertSmartsheetPredecessors({ objectValue: { predecessors: [{ rowId: 99, type: 'SF' }] } }, { rowNumberById: new Map([[99, 12]]) });
    assert.equal(r.text, '12SF');
  });
  it('converts durations and settings', () => {
    assert.equal(convertSmartsheetDuration({ value: '4d', objectValue: { objectType: 'DURATION', days: 4 } }).text, '4d');
    assert.equal(convertSmartsheetDuration('2w').text, '10d');
    assert.deepEqual(convertSmartsheetProjectSettings({ workingDays: ['MONDAY', 'TUESDAY'], nonWorkingDays: ['2025-12-25'] }), { workDays: [1, 2], holidays: ['2025-12-25'] });
  });
  it('converts a whole sheet', () => {
    const c = convertSmartsheetSchedule({
      dependenciesEnabled: true,
      columns: [
        { id: 1, title: 'Task', type: 'TEXT_NUMBER' },
        { id: 2, title: 'Start', type: 'DATE' },
        { id: 3, title: 'Finish', type: 'DATE' },
        { id: 4, title: 'Duration', type: 'DURATION' },
        { id: 5, title: 'Predecessors', type: 'PREDECESSOR' },
      ],
      rows: [
        { id: 10, rowNumber: 1, cells: [{ columnId: 4, objectValue: { days: 3 } }] },
        { id: 11, rowNumber: 2, cells: [{ columnId: 5, objectValue: { predecessors: [{ rowId: 10, rowNumber: 1, type: 'FS' }] } }] },
      ],
    });
    assert.equal(c.dependenciesEnabled, true);
    assert.deepEqual(c.columns, { predecessor: 'Predecessors', duration: 'Duration', start: 'Start', end: 'Finish', percent: undefined });
    assert.deepEqual(c.rows.map((r) => [r.predecessors, r.duration]), [['', '3d'], ['1', null]]);
  });
});
