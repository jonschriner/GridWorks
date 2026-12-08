import { useEffect, useMemo, useState } from 'react';
import { PROOF_ACCEPT, PROOF_TYPE_LABEL, type ApprovalInfo, type ApprovalOrder, type Attachment, type AuditEntry, type Column, type Comment, type ProofSummary, type Row } from '@gridworks/shared';
import { api, type UpdateRequestInfo } from '../api';
import { formatValue, initials, relTime } from '../format';
import { sheetProofSource } from '../proofSources';
import { ErrorNote } from './Modal';
import { ProofViewer } from './ProofViewer';

interface Props {
  sheetId: string;
  row: Row;
  columns: Column[];
  selectedColumnId: string | null;
  canComment: boolean;
  canAttach: boolean;
  canRequestUpdate: boolean;
  isExternal: boolean;
  me: string;
  isAdmin: boolean;
  onChanged: () => void;
  onClose: () => void;
}

type Tab = 'comments' | 'attachments' | 'proofs' | 'history' | 'request' | 'approval';

export function RowPanel(props: Props) {
  const { sheetId, row, columns } = props;
  const [tab, setTab] = useState<Tab>('comments');
  const primary = columns.find((c) => c.isPrimary);
  const title = primary ? String(row.values[primary.id] ?? '(untitled row)') : 'Row';
  return (
    <aside className="side-panel">
      <div className="panel-head">
        <h3 title={title}>{title}</h3>
        <button className="icon-btn" onClick={props.onClose} aria-label="Close panel">
          ✕
        </button>
      </div>
      <div className="tabs">
        <button className={tab === 'comments' ? 'on' : ''} onClick={() => setTab('comments')}>
          Comments{row.commentCount ? ` (${row.commentCount})` : ''}
        </button>
        <button className={tab === 'attachments' ? 'on' : ''} onClick={() => setTab('attachments')}>
          Files{row.attachmentCount ? ` (${row.attachmentCount})` : ''}
        </button>
        <button className={tab === 'proofs' ? 'on' : ''} onClick={() => setTab('proofs')}>
          Proofs
        </button>
        <button className={tab === 'history' ? 'on' : ''} onClick={() => setTab('history')}>
          History
        </button>
        <button className={tab === 'approval' ? 'on' : ''} onClick={() => setTab('approval')}>
          Approvals
        </button>
        {props.canRequestUpdate && (
          <button className={tab === 'request' ? 'on' : ''} onClick={() => setTab('request')}>
            Request update
          </button>
        )}
      </div>
      <div className="panel-body">
        {tab === 'comments' && <Comments {...props} />}
        {tab === 'attachments' && <Attachments {...props} />}
        {tab === 'proofs' && <Proofs {...props} />}
        {tab === 'history' && <History {...props} />}
        {tab === 'request' && <RequestUpdate {...props} />}
        {tab === 'approval' && <Approvals {...props} />}
      </div>
    </aside>
  );
}

function Comments({ sheetId, row, canComment, me, isAdmin, onChanged }: Props) {
  const [items, setItems] = useState<Comment[]>([]);
  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const load = () => api.comments(sheetId, row.id).then(setItems, (e) => setError(e.message));
  useEffect(() => {
    load();
  }, [row.id, row.commentCount]);
  const post = async () => {
    try {
      await api.addComment(sheetId, row.id, text);
      setText('');
      await load();
      onChanged();
    } catch (e) {
      setError((e as Error).message);
    }
  };
  return (
    <div>
      {items.length === 0 && <p className="muted">No comments yet.</p>}
      <ul className="comments">
        {items.map((c) => (
          <li key={c.id}>
            <span className="avatar">{initials(c.authorName ?? c.authorEmail)}</span>
            <div>
              <div className="meta">
                <b>{c.authorName ?? c.authorEmail}</b> · {relTime(c.createdAt)}
                {(c.authorEmail === me || isAdmin) && (
                  <button
                    className="link danger"
                    onClick={async () => {
                      await api.deleteComment(sheetId, c.id).catch((e) => setError(e.message));
                      await load();
                      onChanged();
                    }}
                  >
                    delete
                  </button>
                )}
              </div>
              <div className="body">{c.body}</div>
            </div>
          </li>
        ))}
      </ul>
      <ErrorNote error={error} />
      {canComment ? (
        <div className="compose">
          <textarea rows={3} placeholder="Add a comment… (mention someone with @name@company.com)" value={text} onChange={(e) => setText(e.target.value)} />
          <button className="primary" disabled={!text.trim()} onClick={post}>
            Comment
          </button>
        </div>
      ) : (
        <p className="muted">Viewers cannot comment.</p>
      )}
    </div>
  );
}

function Attachments({ sheetId, row, canAttach, onChanged }: Props) {
  const [items, setItems] = useState<Attachment[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const load = () => api.attachments(sheetId, row.id).then(setItems, (e) => setError(e.message));
  useEffect(() => {
    load();
  }, [row.id]);
  const upload = async (files: FileList | null) => {
    if (!files?.length) return;
    setBusy(true);
    setError(null);
    try {
      for (const f of Array.from(files)) await api.uploadAttachment(sheetId, row.id, f);
      await load();
      onChanged();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div>
      {items.length === 0 && <p className="muted">No files attached.</p>}
      <ul className="files">
        {items.map((a) => (
          <li key={a.id}>
            <button className="link" onClick={() => api.downloadAttachment(sheetId, a).catch((e) => setError(e.message))}>
              📄 {a.fileName}
            </button>
            <span className="muted">
              {(a.sizeBytes / 1024).toFixed(1)} KB · {a.uploadedBy} · {relTime(a.createdAt)}
            </span>
            {canAttach && (
              <button
                className="link danger"
                onClick={async () => {
                  if (!confirm(`Delete ${a.fileName}?`)) return;
                  await api.deleteAttachment(sheetId, a.id).catch((e) => setError(e.message));
                  await load();
                  onChanged();
                }}
              >
                delete
              </button>
            )}
          </li>
        ))}
      </ul>
      <ErrorNote error={error} />
      {canAttach && (
        <label className="upload">
          <input type="file" multiple disabled={busy} onChange={(e) => upload(e.target.files)} />
          {busy ? 'Uploading…' : 'Upload files'}
        </label>
      )}
    </div>
  );
}

const PROOF_STATUS_LABEL = { open: 'In review', changes_requested: 'Changes requested', approved: 'Approved' } as const;

function Proofs({ sheetId, row, canComment, canAttach, canRequestUpdate, me, isAdmin, onChanged }: Props) {
  const [items, setItems] = useState<ProofSummary[]>([]);
  const [openId, setOpenId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const load = () => api.proofs(sheetId, row.id).then(setItems, (e) => setError(e.message));
  useEffect(() => {
    void load();
  }, [row.id]);
  const source = useMemo(
    () => (openId ? sheetProofSource(sheetId, openId, { comment: canComment, attach: canAttach, requestReview: canRequestUpdate }) : null),
    [sheetId, openId, canComment, canAttach, canRequestUpdate],
  );
  const upload = async (files: File[]) => {
    if (!files.length) return;
    setBusy(true);
    setError(null);
    try {
      let last: ProofSummary | null = null;
      for (const f of files) last = await api.uploadProof(sheetId, row.id, f);
      await load();
      onChanged();
      if (files.length === 1 && last) setOpenId(last.id);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div>
      {items.length === 0 && <p className="muted">No proofs on this row. A proof is a {PROOF_TYPE_LABEL} file people can mark up and approve.</p>}
      <ul className="files">
        {items.map((p) => (
          <li key={p.id} className="proof-item">
            <button className="link" onClick={() => setOpenId(p.id)}>
              {p.name}
            </button>
            <span className={`pv-status ${p.status}`}>{PROOF_STATUS_LABEL[p.status]}</span>
            <span className="muted">
              v{p.currentVersion.version} · {p.openMarkups} open markup{p.openMarkups === 1 ? '' : 's'} · {relTime(p.updatedAt)}
            </span>
            {canAttach && (
              <button
                className="link danger"
                onClick={async () => {
                  if (!confirm(`Delete the proof "${p.name}" with all its versions and markups?`)) return;
                  await api.deleteProof(sheetId, p.id).catch((e) => setError(e.message));
                  await load();
                  onChanged();
                }}
              >
                delete
              </button>
            )}
          </li>
        ))}
      </ul>
      <ErrorNote error={error} />
      {canAttach && (
        <label className="upload">
          <input type="file" accept={PROOF_ACCEPT} multiple disabled={busy} onChange={(e) => { const picked = Array.from(e.target.files ?? []); e.target.value = ''; void upload(picked); }} />
          {busy ? 'Uploading…' : 'Upload a proof'}
        </label>
      )}
      {source && (
        <ProofViewer
          source={source}
          me={me}
          canDeleteAny={isAdmin}
          onChanged={() => void load()}
          onClose={() => {
            setOpenId(null);
            void load();
          }}
        />
      )}
    </div>
  );
}

function History({ sheetId, row, columns, selectedColumnId }: Props) {
  const [items, setItems] = useState<AuditEntry[]>([]);
  const [allColumns, setAllColumns] = useState(!selectedColumnId);
  const [error, setError] = useState<string | null>(null);
  const col = columns.find((c) => c.id === selectedColumnId) ?? null;
  useEffect(() => {
    api.history(sheetId, row.id, allColumns ? undefined : selectedColumnId ?? undefined).then(setItems, (e) => setError(e.message));
  }, [row.id, selectedColumnId, allColumns, row.updatedAt]);
  const colName = (id: string | null) => columns.find((c) => c.id === id)?.name ?? '(deleted column)';
  const show = (colId: string | null, v: unknown) => {
    const c = columns.find((x) => x.id === colId);
    if (v === null || v === undefined || v === '') return <i className="muted">blank</i>;
    return c ? formatValue(c, v as never) || String(v) : String(v);
  };
  return (
    <div>
      <div className="history-scope">
        {col ? (
          <label className="check">
            <input type="checkbox" checked={allColumns} onChange={(e) => setAllColumns(e.target.checked)} /> Whole row (otherwise cell “{col.name}”)
          </label>
        ) : (
          <span className="muted">Select a cell to see its history. Showing the whole row.</span>
        )}
      </div>
      <ErrorNote error={error} />
      {items.length === 0 && <p className="muted">No changes recorded.</p>}
      <ul className="history">
        {items.map((h) => (
          <li key={h.id}>
            <div className="meta">
              <b>{h.userEmail}</b> · {new Date(h.createdAt).toLocaleString()}
              {h.via === 'update_request' && <span className="tag">via update request</span>}
            </div>
            {h.action === 'cell.update' ? (
              <div>
                {(allColumns || !col) && <span className="muted">{colName(h.columnId)}: </span>}
                <span className="old">{show(h.columnId, h.oldValue)}</span> → <span className="new">{show(h.columnId, h.newValue)}</span>
              </div>
            ) : (
              <div className="muted">{h.action.replace('.', ' ')}</div>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

const APPROVAL_LABEL: Record<ApprovalInfo['status'], string> = { pending: 'waiting', approved: 'approved', declined: 'declined', expired: 'expired', cancelled: 'cancelled' };

function Approvals({ sheetId, row, columns, canRequestUpdate, onChanged }: Props) {
  const [items, setItems] = useState<ApprovalInfo[]>([]);
  const [emails, setEmails] = useState('');
  const [message, setMessage] = useState('');
  const [days, setDays] = useState('14');
  const [statusColumnId, setStatusColumnId] = useState('');
  const [order, setOrder] = useState<ApprovalOrder>('parallel');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const load = () => api.approvals(sheetId, row.id).then(setItems, () => undefined);
  useEffect(() => {
    void load();
  }, [row.id]);
  const statusCols = columns.filter((c) => (c.type === 'text' || c.type === 'dropdown') && !c.isPrimary);
  const recipients = emails.split(/[\s,;]+/).filter((e) => e.includes('@'));
  const send = async () => {
    setError(null);
    setBusy(true);
    try {
      await api.requestApproval(sheetId, row.id, { recipients, message: message.trim() || undefined, expiresInDays: Number(days), statusColumnId: statusColumnId || undefined, order });
      setEmails('');
      setMessage('');
      await load();
      onChanged();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const cancel = async (id: string) => {
    setError(null);
    try {
      await api.cancelApproval(sheetId, id);
      await load();
    } catch (e) {
      setError((e as Error).message);
    }
  };
  return (
    <div className="request approvals">
      {canRequestUpdate ? (
        <>
          <p className="muted">Ask people to approve or decline this row. Each gets a link; no sign-in needed. Everyone must approve; one decline settles it.</p>
          <label className="field">
            <span>Approvers' emails</span>
            <textarea rows={2} value={emails} onChange={(e) => setEmails(e.target.value)} placeholder="boss@hdrinc.com, client@example.com" aria-label="Approver emails" />
          </label>
          <label className="field">
            <span>Order</span>
            <select value={order} onChange={(e) => setOrder(e.target.value as ApprovalOrder)} aria-label="Approval order">
              <option value="parallel">Everyone at once</option>
              <option value="sequence">In the order listed, one at a time</option>
            </select>
          </label>
          <label className="field">
            <span>Message</span>
            <textarea rows={2} value={message} onChange={(e) => setMessage(e.target.value)} />
          </label>
          <label className="field">
            <span>Keep the status in a column (optional)</span>
            <select value={statusColumnId} onChange={(e) => setStatusColumnId(e.target.value)} aria-label="Status column">
              <option value="">Do not record in the sheet</option>
              {statusCols.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </label>
          <label className="field inline">
            <span>Expires in</span>
            <input className="days" type="number" min={1} max={60} value={days} onChange={(e) => setDays(e.target.value)} /> days
          </label>
          <ErrorNote error={error} />
          <button className="primary" disabled={busy || recipients.length === 0} onClick={() => void send()}>
            Request approval
          </button>
        </>
      ) : (
        <p className="muted">Only HDR editors can request approvals.</p>
      )}
      {items.length > 0 && <h4>Requests for this row</h4>}
      <ul className="files">
        {items.map((a) => (
          <li key={a.id}>
            <span className={`tag ${a.status}`}>{APPROVAL_LABEL[a.status]}</span> {a.viaAutomation ? 'automation' : a.requestedBy} · {relTime(a.createdAt)}
            {a.order === 'sequence' && <span className="muted"> · one at a time</span>}
            <ul className="approvers">
              {a.approvers.map((p) => (
                <li key={p.email}>
                  {p.email}: <strong>{p.status === 'pending' ? 'no answer yet' : p.status}</strong>
                  {p.comment ? <span className="muted"> — “{p.comment}”</span> : null}
                </li>
              ))}
            </ul>
            {a.status === 'pending' && canRequestUpdate && (
              <button className="link" onClick={() => void cancel(a.id)}>
                Cancel
              </button>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

function RequestUpdate({ sheetId, row, columns, onChanged }: Props) {
  const editable = columns.filter((c) => c.type !== 'formula');
  const [email, setEmail] = useState('');
  const [selected, setSelected] = useState<Set<string>>(new Set(editable.filter((c) => !c.isPrimary).map((c) => c.id)));
  const [message, setMessage] = useState('');
  const [days, setDays] = useState('14');
  const [result, setResult] = useState<{ link: string; expiresAt: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [existing, setExisting] = useState<UpdateRequestInfo[]>([]);
  const load = () => api.updateRequests(sheetId).then((l) => setExisting(l.filter((r) => r.rowId === row.id)), () => undefined);
  useEffect(() => {
    load();
  }, [row.id]);
  const send = async () => {
    setError(null);
    try {
      const r = await api.sendUpdateRequest(sheetId, row.id, { email, columnIds: [...selected], message: message || undefined, expiresInDays: Number(days) });
      setResult(r);
      load();
      onChanged();
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const status = (r: UpdateRequestInfo) => (r.revokedAt ? 'revoked' : r.completedAt ? 'completed' : Date.parse(r.expiresAt) < Date.now() ? 'expired' : 'pending');
  return (
    <div className="request">
      <p className="muted">Send a link that lets someone update just this row without signing in.</p>
      <label className="field">
        <span>Recipient email</span>
        <input value={email} onChange={(e) => setEmail(e.target.value.trim())} placeholder="someone@client.com" />
      </label>
      <fieldset>
        <legend>Fields they can edit</legend>
        {editable.map((c) => (
          <label key={c.id} className="check">
            <input
              type="checkbox"
              checked={selected.has(c.id)}
              onChange={(e) => {
                const n = new Set(selected);
                if (e.target.checked) n.add(c.id);
                else n.delete(c.id);
                setSelected(n);
              }}
            />
            {c.name}
          </label>
        ))}
      </fieldset>
      <label className="field">
        <span>Message</span>
        <textarea rows={2} value={message} onChange={(e) => setMessage(e.target.value)} />
      </label>
      <label className="field inline">
        <span>Link expires in</span>
        <input className="days" type="number" min={1} max={60} value={days} onChange={(e) => setDays(e.target.value)} /> days
      </label>
      <ErrorNote error={error} />
      <button className="primary" disabled={!email.includes('@') || selected.size === 0} onClick={send}>
        Send update request
      </button>
      {result && (
        <div className="ok-note">
          Sent. Link (also logged by the dev email driver):
          <br />
          <a href={result.link} target="_blank" rel="noreferrer">
            {result.link}
          </a>
        </div>
      )}
      {existing.length > 0 && (
        <>
          <h4>Requests for this row</h4>
          <ul className="files">
            {existing.map((r) => (
              <li key={r.id}>
                {r.recipientEmail} <span className={`tag ${status(r)}`}>{status(r)}</span>
                <span className="muted">expires {r.expiresAt.slice(0, 10)}</span>
                {status(r) === 'pending' && (
                  <button
                    className="link danger"
                    onClick={async () => {
                      await api.revokeUpdateRequest(sheetId, r.id);
                      load();
                    }}
                  >
                    revoke
                  </button>
                )}
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}
