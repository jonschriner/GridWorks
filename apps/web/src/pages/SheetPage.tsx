import { useCallback, useEffect, useMemo, useState } from 'react';
import { can, type CellStyle, type CfRule, type Column, type Me, type Row, type SheetPayload, type SheetSettings } from '@gridworks/shared';
import { api, type Contact, type FormatPatch } from '../api';
import { CardView } from '../components/CardView';
import { ColumnDialog } from '../components/ColumnDialog';
import { ConditionalFormattingDialog } from '../components/ConditionalFormattingDialog';
import { FormatToolbar, type FormatScope } from '../components/FormatToolbar';
import { GanttView } from '../components/GanttView';
import { Grid, type RowCommand, type Selection } from '../components/Grid';
import { RowPanel } from '../components/RowPanel';
import { ShareDialog } from '../components/ShareDialog';
import { SummaryPanel } from '../components/SummaryPanel';
import { applyFormatChanges, useCellStyles } from '../formatting/cellStyles';
import { editorText, parseEditorText } from '../format';
import { Link } from '../router';

type View = 'grid' | 'gantt' | 'card';
const NO_STYLE: CellStyle = {};

export function SheetPage({ sheetId, me, internalDomains }: { sheetId: string; me: Me; internalDomains: string[] }) {
  const [data, setData] = useState<SheetPayload | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [view, setView] = useState<View>(() => (localStorage.getItem(`gridworks.view.${sheetId}`) as View) || 'grid');
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [selected, setSelected] = useState<Selection | null>(null);
  const [panel, setPanel] = useState<'row' | 'summary' | null>(null);
  const [panelRowId, setPanelRowId] = useState<string | null>(null);
  const [columnDialog, setColumnDialog] = useState<{ column: Column | null } | null>(null);
  const [sharing, setSharing] = useState(false);
  const [cfOpen, setCfOpen] = useState(false);
  const [contacts, setContacts] = useState<Contact[]>([]);
  const [formulaText, setFormulaText] = useState('');
  const [focusToken, setFocusToken] = useState(0);
  const refocus = () => setFocusToken((n) => n + 1);

  const load = useCallback(async () => {
    try {
      setData(await api.sheet(sheetId));
      setLoadError(null);
      api.contacts(sheetId).then(setContacts, () => undefined);
    } catch (e) {
      setLoadError((e as Error).message);
    }
  }, [sheetId]);
  useEffect(() => {
    setData(null);
    load();
  }, [load, me.email]);
  useEffect(() => localStorage.setItem(`gridworks.view.${sheetId}`, view), [view, sheetId]);

  const flash = (msg: string) => {
    setToast(msg);
    setTimeout(() => setToast((t) => (t === msg ? null : t)), 6000);
  };
  const guard = async <T,>(fn: () => Promise<T>): Promise<T | undefined> => {
    try {
      return await fn();
    } catch (e) {
      flash((e as Error).message);
      return undefined;
    }
  };
  const setRows = (next: Row[] | ((prev: Row[]) => Row[])) =>
    setData((d) => (d ? { ...d, rows: typeof next === 'function' ? next(d.rows) : next } : d));

  const rows = data?.rows ?? [];
  const columns = data?.columns ?? [];
  const hasChildren = useMemo(() => {
    const s = new Set<string>();
    rows.forEach((r, i) => {
      if (rows[i + 1] && rows[i + 1].depth > r.depth) s.add(r.id);
    });
    return s;
  }, [rows]);
  const visibleRows = useMemo(() => {
    const out: Row[] = [];
    let hideBelow = Infinity;
    for (const r of rows) {
      if (r.depth > hideBelow) continue;
      hideBelow = Infinity;
      out.push(r);
      if (collapsed.has(r.id)) hideBelow = r.depth;
    }
    return out;
  }, [rows, collapsed]);
  const cellStyles = useCellStyles(columns, data?.cfRules, data?.cellFormats);
  const rowNumbers = useMemo(() => new Map(rows.map((r, i) => [r.id, i + 1])), [rows]);

  const role = data?.role ?? null;
  const userType = data?.userType ?? me.userType;
  const perm = {
    editCells: can(role, userType, 'editCells'),
    editRows: can(role, userType, 'editRows'),
    comment: can(role, userType, 'comment'),
    attach: can(role, userType, 'attach'),
    editColumns: can(role, userType, 'editColumns'),
    share: can(role, userType, 'share'),
    rename: can(role, userType, 'renameSheet'),
    request: can(role, userType, 'sendUpdateRequest'),
    defineSummary: can(role, userType, 'editSummaryDefinitions'),
  };

  const selectedRow = rows.find((r) => r.id === selected?.rowId) ?? null;
  const selectedCol = columns.find((c) => c.id === selected?.colId) ?? null;
  useEffect(() => {
    if (!selectedRow || !selectedCol) return setFormulaText('');
    setFormulaText(selectedCol.type === 'formula' ? `=${selectedCol.formula ?? ''}` : editorText(selectedCol, selectedRow.cells[selectedCol.id]));
  }, [selectedRow, selectedCol]);

  if (loadError) {
    return (
      <div className="page-error">
        <h2>Can’t open this sheet</h2>
        <p>{loadError}</p>
        <Link to="/">← Back to sheets</Link>
      </div>
    );
  }
  if (!data) return <div className="loading">Loading sheet…</div>;

  const commitCell = (rowId: string, colId: string, value: unknown) =>
    guard(async () => {
      const r = await api.updateRow(sheetId, rowId, { [colId]: value });
      setRows(r.rows);
      if (columns.find((c) => c.id === colId)?.type === 'contact') api.contacts(sheetId).then(setContacts, () => undefined);
    });

  const applyFormat = (patch: FormatPatch, scope: FormatScope) => {
    if (!selected) return;
    const target =
      scope === 'row' ? { rowIds: [selected.rowId] } : scope === 'column' ? { columnIds: [selected.colId] } : { cells: [{ rowId: selected.rowId, columnId: selected.colId }] };
    return guard(async () => {
      const { changes } = await api.setFormats(sheetId, target, patch);
      setData((d) => (d ? { ...d, cellFormats: applyFormatChanges(d.cellFormats, changes) } : d));
      refocus();
    });
  };

  const primaryId = columns.find((c) => c.isPrimary)?.id ?? columns[0]?.id;
  const rowCommand = (cmd: RowCommand, rowId: string) =>
    guard(async () => {
      if (cmd === 'delete') {
        const row = rows.find((r) => r.id === rowId);
        const kids = hasChildren.has(rowId) ? ' and all of its child rows' : '';
        if (!confirm(`Delete row "${row?.values[primaryId] ?? ''}"${kids}?`)) return;
        setRows((await api.deleteRow(sheetId, rowId)).rows);
        setSelected(null);
        if (panelRowId === rowId) setPanel(null);
        return;
      }
      if (cmd.startsWith('insert-')) {
        const position = cmd.slice(7);
        const r = await api.addRow(sheetId, position, rowId);
        setRows(r.rows);
        if (position === 'child') setCollapsed((c) => new Set([...c].filter((x) => x !== rowId)));
        setSelected({ rowId: r.rowId, colId: primaryId });
        refocus();
        return;
      }
      setRows((await api.rowOp(sheetId, rowId, cmd as 'indent' | 'outdent' | 'move-up' | 'move-down')).rows);
      refocus();
    });

  const addRow = () =>
    guard(async () => {
      const r = selected ? await api.addRow(sheetId, 'below', selected.rowId) : await api.addRow(sheetId, 'bottom', null);
      setRows(r.rows);
      setSelected({ rowId: r.rowId, colId: primaryId });
      refocus();
    });

  const dropRow = (draggedId: string, targetId: string) =>
    guard(async () => {
      const target = rows.find((r) => r.id === targetId);
      if (!target) return;
      const siblings = rows.filter((r) => r.parentId === target.parentId && r.id !== draggedId);
      const index = siblings.findIndex((r) => r.id === targetId);
      setRows((await api.moveRow(sheetId, draggedId, target.parentId, index)).rows);
    });

  const saveSettings = (patch: SheetSettings) => {
    setData((d) => (d ? { ...d, sheet: { ...d.sheet, settings: { ...d.sheet.settings, ...patch } } } : d));
    if (perm.editCells) guard(() => api.updateSheet(sheetId, { settings: patch }));
  };

  const openRow = (rowId: string) => {
    setPanelRowId(rowId);
    setPanel('row');
    if (selected?.rowId !== rowId) setSelected({ rowId, colId: selected?.colId ?? primaryId });
  };

  const panelRow = rows.find((r) => r.id === (panel === 'row' ? panelRowId ?? selected?.rowId : null)) ?? null;
  const selRowId = selected?.rowId ?? null;

  return (
    <div className="sheet-page">
      <div className="sheet-head">
        <Link to="/" className="crumb">
          Sheets
        </Link>
        <span className="crumb-sep">/</span>
        <h1
          className={perm.rename ? 'editable' : ''}
          title={perm.rename ? 'Click to rename' : undefined}
          onClick={() => {
            if (!perm.rename) return;
            const name = prompt('Rename sheet', data.sheet.name);
            if (name && name !== data.sheet.name) guard(async () => setData({ ...data, sheet: await api.updateSheet(sheetId, { name }) }));
          }}
        >
          {data.sheet.name}
        </h1>
        <span className={`tag ${userType}`}>{userType === 'external' ? 'External' : 'HDR'}</span>
        <span className="tag">{role}</span>
        <span className="spacer" />
        <div className="seg">
          {(['grid', 'gantt', 'card'] as View[]).map((v) => (
            <button key={v} className={view === v ? 'on' : ''} onClick={() => setView(v)}>
              {v === 'grid' ? '▦ Grid' : v === 'gantt' ? '▤ Gantt' : '▥ Card'}
            </button>
          ))}
        </div>
        <button onClick={() => setPanel(panel === 'summary' ? null : 'summary')}>Summary</button>
        <button className="primary" onClick={() => setSharing(true)}>
          Share
        </button>
      </div>

      {view === 'grid' && (
        <div className="toolbar">
          <button onClick={addRow} disabled={!perm.editRows} title="Add row below the selection (or at the bottom)">
            + Row
          </button>
          <button onClick={() => selRowId && rowCommand('insert-above', selRowId)} disabled={!perm.editRows || !selRowId}>
            Insert above
          </button>
          <button onClick={() => selRowId && rowCommand('insert-child', selRowId)} disabled={!perm.editRows || !selRowId}>
            Add child
          </button>
          <span className="divider" />
          <button onClick={() => selRowId && rowCommand('outdent', selRowId)} disabled={!perm.editRows || !selRowId} title="Outdent (Shift+Tab)">
            ⇤ Outdent
          </button>
          <button onClick={() => selRowId && rowCommand('indent', selRowId)} disabled={!perm.editRows || !selRowId} title="Indent (Tab)">
            Indent ⇥
          </button>
          <button onClick={() => selRowId && rowCommand('move-up', selRowId)} disabled={!perm.editRows || !selRowId} title="Move up">
            ↑
          </button>
          <button onClick={() => selRowId && rowCommand('move-down', selRowId)} disabled={!perm.editRows || !selRowId} title="Move down">
            ↓
          </button>
          <button className="danger" onClick={() => selRowId && rowCommand('delete', selRowId)} disabled={!perm.editRows || !selRowId}>
            Delete row
          </button>
          <span className="divider" />
          <button onClick={() => setCollapsed(new Set())}>Expand all</button>
          <button onClick={() => setCollapsed(new Set(hasChildren))}>Collapse all</button>
          <span className="divider" />
          <FormatToolbar
            current={(selected && data.cellFormats[selected.rowId]?.[selected.colId]) || NO_STYLE}
            disabled={!perm.editCells || !selected}
            onApply={applyFormat}
          />
          <button onClick={() => setCfOpen(true)} title="Highlight rows and cells automatically based on their values">
            Conditional formatting
          </button>
          <span className="divider" />
          <button onClick={() => selRowId && openRow(selRowId)} disabled={!selRowId}>
            Row details
          </button>
          {perm.editColumns && <button onClick={() => setColumnDialog({ column: null })}>+ Column</button>}
        </div>
      )}
      {view === 'grid' && (
        <div className="formula-bar">
          <span className="fx">ƒx</span>
          <span className="cell-ref">{selectedCol ? `${selectedCol.name}${selected ? ` · row ${rowNumbers.get(selected.rowId)}` : ''}` : ''}</span>
          <input
            value={formulaText}
            disabled={!selectedCol || !selectedRow || selectedCol.type === 'formula' || !perm.editCells}
            placeholder={selectedCol?.type === 'formula' ? '' : 'Select a cell. Type a value or a formula like =SUM(CHILDREN())'}
            onChange={(e) => setFormulaText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && selectedRow && selectedCol) {
                commitCell(selectedRow.id, selectedCol.id, parseEditorText(selectedCol, formulaText));
              }
            }}
            aria-label="Formula bar"
          />
          {selectedCol?.type === 'formula' && <span className="muted small">column formula</span>}
        </div>
      )}

      <div className="sheet-body">
        <div className="view-area">
          {view === 'grid' && (
            <Grid
              columns={columns}
              rows={visibleRows}
              rowNumbers={rowNumbers}
              hasChildren={hasChildren}
              collapsed={collapsed}
              onToggle={(id) => setCollapsed((c) => (c.has(id) ? new Set([...c].filter((x) => x !== id)) : new Set([...c, id])))}
              selected={selected}
              onSelect={setSelected}
              canEdit={perm.editCells}
              canEditColumns={perm.editColumns}
              contacts={contacts}
              onCommit={commitCell}
              onRowCommand={rowCommand}
              onOpenRow={openRow}
              onColumnMenu={(colId) => setColumnDialog({ column: columns.find((c) => c.id === colId) ?? null })}
              onResizeColumn={(colId, width) => {
                setData((d) => (d ? { ...d, columns: d.columns.map((c) => (c.id === colId ? { ...c, width } : c)) } : d));
                if (perm.editCells) guard(() => api.updateColumn(sheetId, colId, { width }));
              }}
              onDropRow={dropRow}
              onAddColumn={() => setColumnDialog({ column: null })}
              focusToken={focusToken}
              cellStyles={cellStyles}
            />
          )}
          {view === 'gantt' && (
            <GanttView
              columns={columns}
              rows={visibleRows}
              hasChildren={hasChildren}
              collapsed={collapsed}
              onToggle={(id) => setCollapsed((c) => (c.has(id) ? new Set([...c].filter((x) => x !== id)) : new Set([...c, id])))}
              settings={data.sheet.settings.gantt}
              onSettings={(g) => saveSettings({ gantt: g })}
              selectedRowId={selRowId}
              onSelectRow={(id) => openRow(id)}
            />
          )}
          {view === 'card' && (
            <CardView
              columns={columns}
              rows={rows}
              hasChildren={hasChildren}
              settings={data.sheet.settings.card}
              onSettings={(c) => saveSettings({ card: c })}
              canEdit={perm.editCells}
              onCommit={commitCell}
              onOpenRow={openRow}
              contacts={contacts}
            />
          )}
        </div>
        {panel === 'row' && panelRow && (
          <RowPanel
            key={panelRow.id}
            sheetId={sheetId}
            row={panelRow}
            columns={columns}
            selectedColumnId={selected?.rowId === panelRow.id ? selected.colId : null}
            canComment={perm.comment}
            canAttach={perm.attach}
            canRequestUpdate={perm.request}
            isExternal={userType === 'external'}
            isAdmin={perm.share}
            me={me.email}
            onChanged={load}
            onClose={() => setPanel(null)}
          />
        )}
        {panel === 'summary' && (
          <SummaryPanel
            sheetId={sheetId}
            fields={data.summaryFields}
            canEdit={perm.editCells}
            canDefine={perm.defineSummary}
            onFields={(f) => setData((d) => (d ? { ...d, summaryFields: f } : d))}
            onClose={() => setPanel(null)}
          />
        )}
      </div>

      {toast && (
        <div className="toast" role="alert" onClick={() => setToast(null)}>
          {toast}
        </div>
      )}
      {columnDialog && (
        <ColumnDialog
          column={columnDialog.column}
          columns={columns}
          canEdit={perm.editColumns}
          onClose={() => setColumnDialog(null)}
          onSave={async (patch) => {
            const r = columnDialog.column
              ? await api.updateColumn(sheetId, columnDialog.column.id, patch)
              : await api.addColumn(sheetId, { ...patch, afterColumnId: selected?.colId });
            setData((d) => (d ? { ...d, columns: r.columns, rows: r.rows } : d));
          }}
          onDelete={
            columnDialog.column
              ? async () => {
                  const r = await api.deleteColumn(sheetId, columnDialog.column!.id);
                  setData((d) => (d ? { ...d, columns: r.columns, rows: r.rows } : d));
                }
              : undefined
          }
          onMove={
            columnDialog.column
              ? async (dir) => {
                  const ids = columns.map((c) => c.id);
                  const i = ids.indexOf(columnDialog.column!.id);
                  const j = i + dir;
                  if (j < 0 || j >= ids.length) return;
                  [ids[i], ids[j]] = [ids[j], ids[i]];
                  const r = await api.reorderColumns(sheetId, ids);
                  setData((d) => (d ? { ...d, columns: r.columns } : d));
                }
              : undefined
          }
        />
      )}
      {cfOpen && (
        <ConditionalFormattingDialog
          sheetId={sheetId}
          rules={data.cfRules}
          columns={columns}
          rows={rows}
          canEdit={perm.editCells}
          onRules={(cfRules: CfRule[]) => setData((d) => (d ? { ...d, cfRules } : d))}
          onClose={() => setCfOpen(false)}
        />
      )}
      {sharing && (
        <ShareDialog
          scope="sheet"
          id={sheetId}
          name={data.sheet.name}
          myRole={role}
          myType={userType}
          internalDomains={internalDomains}
          onClose={() => setSharing(false)}
        />
      )}
    </div>
  );
}
