import { useEffect, useState } from 'react';
import { folderTree, roleRank, type CopyOptions, type CopyResult, type TemplateItem, type Workspace } from '@gridworks/shared';
import { api } from '../api';
import { ErrorNote, Modal } from './Modal';

export type LifecycleAction =
  | { kind: 'copy-sheet'; sheetId: string; name: string; workspaceId: string }
  | { kind: 'copy-workspace'; workspaceId: string; name: string }
  | { kind: 'move-sheet'; sheetId: string; name: string; workspaceId: string; folderId?: string | null }
  | { kind: 'from-template' };

interface Props {
  action: LifecycleAction;
  workspaces: Workspace[];
  onClose: () => void;
  /** Called with the new (or moved) item so the page can open it or reload. */
  onDone: (result: { id: string; kind: 'sheet' | 'workspace' }) => void;
}

const canCreate = (w: Workspace) => roleRank(w.role) >= roleRank('editor');

/** '' = let the server decide (same folder when staying in the workspace, otherwise the top), '__top__' = the top, else a folder id. */
const folderChoice = (v: string): string | null | undefined => (v === '' ? undefined : v === '__top__' ? null : v);

function FolderSelect({ workspace, value, onChange, defaultLabel }: { workspace: Workspace | undefined; value: string; onChange: (v: string) => void; defaultLabel: string }) {
  const tree = folderTree(workspace?.folders ?? []);
  return (
    <label className="field">
      <span>Folder</span>
      <select value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">{defaultLabel}</option>
        <option value="__top__">Top of the workspace</option>
        {tree.map(({ folder, depth }) => (
          <option key={folder.id} value={folder.id}>
            {'\u00a0\u00a0'.repeat(depth)}
            {folder.name}
          </option>
        ))}
      </select>
    </label>
  );
}

function IncludeOptions({ value, onChange, withData = true }: { value: CopyOptions; onChange: (v: CopyOptions) => void; withData?: boolean }) {
  const box = (key: keyof CopyOptions, label: string, hint?: string) => (
    <label className="check" title={hint}>
      <input type="checkbox" checked={!!value[key]} onChange={(e) => onChange({ ...value, [key]: e.target.checked })} /> {label}
    </label>
  );
  return (
    <fieldset className="copy-options">
      <legend>Include</legend>
      {withData && box('data', 'Rows and data', 'Off gives an empty sheet with the same columns, formulas, formatting and settings.')}
      {box('comments', 'Comments')}
      {box('attachments', 'Attachments')}
      {box('automations', 'Automations (switched off)', 'They are copied switched off so nothing is sent until you turn them on.')}
      {box('forms', 'Intake forms (inactive)', 'Copied inactive with new links.')}
      <p className="muted">Sharing and history are not copied. You become the owner.</p>
    </fieldset>
  );
}

export function LifecycleDialog({ action, workspaces, onClose, onDone }: Props) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [include, setInclude] = useState<CopyOptions>({ data: true, comments: false, attachments: false, automations: true, forms: true });
  const writable = workspaces.filter(canCreate);
  const [name, setName] = useState('name' in action ? (action.kind === 'move-sheet' ? action.name : `Copy of ${action.name}`) : '');
  const [dest, setDest] = useState('workspaceId' in action ? action.workspaceId : (writable[0]?.id ?? ''));
  const [templates, setTemplates] = useState<TemplateItem[] | null>(null);
  const [picked, setPicked] = useState<TemplateItem | null>(null);
  const [folder, setFolder] = useState('');
  useEffect(() => setFolder(''), [dest]);
  const destWorkspace = workspaces.find((w) => w.id === dest);

  useEffect(() => {
    if (action.kind !== 'from-template') return;
    api.templates().then(
      (t) => {
        setTemplates(t);
        setPicked(t[0] ?? null);
        if (t[0]) setName(t[0].name);
      },
      (e) => setError(e.message),
    );
  }, [action.kind]);

  const run = async (fn: () => Promise<{ id: string; kind: 'sheet' | 'workspace' }>) => {
    setBusy(true);
    setError(null);
    try {
      onDone(await fn());
      onClose();
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };

  const destSelect = (label: string) => (
    <label className="field">
      <span>{label}</span>
      <select value={dest} onChange={(e) => setDest(e.target.value)}>
        {writable.map((w) => (
          <option key={w.id} value={w.id}>
            {w.name}
          </option>
        ))}
      </select>
    </label>
  );

  if (action.kind === 'copy-sheet') {
    return (
      <Modal title="Copy sheet" onClose={onClose}>
        <label className="field">
          <span>New sheet name</span>
          <input value={name} onChange={(e) => setName(e.target.value)} autoFocus />
        </label>
        {destSelect('Put it in')}
        <FolderSelect workspace={destWorkspace} value={folder} onChange={setFolder} defaultLabel={dest === action.workspaceId ? 'Same folder as the original' : 'Top of the workspace'} />
        <IncludeOptions value={include} onChange={setInclude} />
        <ErrorNote error={error} />
        <div className="modal-actions">
          <span className="spacer" />
          <button onClick={onClose}>Cancel</button>
          <button className="primary" disabled={busy || !name.trim() || !dest} onClick={() => run(async () => ({ id: (await api.copySheet(action.sheetId, { name: name.trim(), workspaceId: dest, folderId: folderChoice(folder), include })).id, kind: 'sheet' }))}>
            {busy ? 'Copying…' : 'Copy'}
          </button>
        </div>
      </Modal>
    );
  }

  if (action.kind === 'copy-workspace') {
    return (
      <Modal title="Copy workspace" onClose={onClose}>
        <p className="muted">Copies every sheet you can open, plus the workspace's reports and dashboards, pointing at the new sheets.</p>
        <label className="field">
          <span>New workspace name</span>
          <input value={name} onChange={(e) => setName(e.target.value)} autoFocus />
        </label>
        <IncludeOptions value={include} onChange={setInclude} />
        <ErrorNote error={error} />
        <div className="modal-actions">
          <span className="spacer" />
          <button onClick={onClose}>Cancel</button>
          <button className="primary" disabled={busy || !name.trim()} onClick={() => run(async () => ({ id: (await api.copyWorkspace(action.workspaceId, { name: name.trim(), include })).id, kind: 'workspace' }))}>
            {busy ? 'Copying…' : 'Copy workspace'}
          </button>
        </div>
      </Modal>
    );
  }

  if (action.kind === 'move-sheet') {
    const target = dest || action.workspaceId;
    const targetWorkspace = workspaces.find((w) => w.id === target);
    return (
      <Modal title={`Move "${action.name}"`} onClose={onClose}>
        <label className="field">
          <span>Move to</span>
          <select value={target} onChange={(e) => setDest(e.target.value)}>
            {writable.map((w) => (
              <option key={w.id} value={w.id}>
                {w.name}
                {w.id === action.workspaceId ? ' (current)' : ''}
              </option>
            ))}
          </select>
        </label>
        <FolderSelect workspace={targetWorkspace} value={folder} onChange={setFolder} defaultLabel={target === action.workspaceId ? 'Keep the current folder' : 'Top of the workspace'} />
        {target !== action.workspaceId && <p className="muted">People who had access through the old workspace lose it; people shared on the sheet itself keep theirs, and the new workspace's members gain access.</p>}
        <ErrorNote error={error} />
        <div className="modal-actions">
          <span className="spacer" />
          <button onClick={onClose}>Cancel</button>
          <button
            className="primary"
            disabled={busy || !target}
            onClick={() => run(async () => ({ id: (await api.moveSheet(action.sheetId, target, folderChoice(folder))).id, kind: 'sheet' }))}
          >
            {busy ? 'Moving…' : 'Move'}
          </button>
        </div>
      </Modal>
    );
  }

  return (
    <Modal title="New from template" onClose={onClose}>
      {templates === null && !error && <p className="muted">Loading templates…</p>}
      {templates?.length === 0 && <p className="muted">There are no templates you can use yet. A sheet or workspace admin can mark one as a template from the Sheets page.</p>}
      {templates && templates.length > 0 && (
        <>
          <div className="template-list" role="radiogroup" aria-label="Templates">
            {templates.map((t) => (
              <label key={`${t.kind}-${t.id}`} className={`template-card${picked?.id === t.id ? ' on' : ''}`}>
                <input
                  type="radio"
                  name="template"
                  checked={picked?.id === t.id}
                  onChange={() => {
                    setPicked(t);
                    setName(t.name);
                  }}
                />
                <strong>{t.kind === 'workspace' ? 'Workspace' : 'Sheet'}: {t.name}</strong>
                <span className="muted">{t.kind === 'workspace' ? `${t.sheetCount} sheet${t.sheetCount === 1 ? '' : 's'}` : `in ${t.workspaceName}`}</span>
              </label>
            ))}
          </div>
          <label className="field">
            <span>Name</span>
            <input value={name} onChange={(e) => setName(e.target.value)} />
          </label>
          {picked?.kind === 'sheet' && destSelect('Put it in')}
          {picked?.kind === 'sheet' && <FolderSelect workspace={destWorkspace} value={folder} onChange={setFolder} defaultLabel="Top of the workspace" />}
          <IncludeOptions value={include} onChange={setInclude} />
        </>
      )}
      <ErrorNote error={error} />
      <div className="modal-actions">
        <span className="spacer" />
        <button onClick={onClose}>Cancel</button>
        <button
          className="primary"
          disabled={busy || !picked || !name.trim() || (picked.kind === 'sheet' && !dest)}
          onClick={() =>
            run(async () =>
              picked!.kind === 'sheet'
                ? { id: (await api.copySheet(picked!.id, { name: name.trim(), workspaceId: dest, folderId: folderChoice(folder), include })).id, kind: 'sheet' }
                : { id: (await api.copyWorkspace(picked!.id, { name: name.trim(), include })).id, kind: 'workspace' },
            )
          }
        >
          {busy ? 'Creating…' : 'Create'}
        </button>
      </div>
    </Modal>
  );
}

export type { CopyResult };
