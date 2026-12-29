import { useEffect, useState } from 'react';
import type { ApprovalDecision, PublicApprovalView } from '@gridworks/shared';
import { api } from '../api';
import { ErrorNote } from '../components/Modal';
import { PRODUCT_NAME } from '../config';

const STATUS_TEXT: Record<PublicApprovalView['status'], string> = {
  pending: 'Waiting for answers',
  approved: 'Approved',
  declined: 'Declined',
  expired: 'This request has expired',
  cancelled: 'This request was cancelled or replaced',
};

type ApprovalRef = { token: string } | { approvalId: string };

/** Approval page for emailed links (no sign-in; the signed token is the credential) and for the in-app inbox (signed in). The approver must open it before answering. */
export function ApprovalPage(ref: ApprovalRef) {
  const [view, setView] = useState<PublicApprovalView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [comment, setComment] = useState('');
  const [busy, setBusy] = useState(false);
  const key = 'token' in ref ? `t:${ref.token}` : `a:${ref.approvalId}`;

  useEffect(() => {
    const load = 'token' in ref ? api.publicApproval(ref.token) : api.reviewApproval(ref.approvalId);
    load.then(setView, (e) => setError((e as Error).message));
  }, [key]);

  const decide = async (decision: ApprovalDecision) => {
    setBusy(true);
    setError(null);
    try {
      const next = 'token' in ref ? await api.decidePublicApproval(ref.token, decision, comment.trim() || undefined) : await api.decideApproval(ref.approvalId, decision, comment.trim() || undefined);
      setView(next);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const open = view?.status === 'pending' && view.myStatus === 'pending' && view.myTurn;
  const waiting = view?.status === 'pending' && view.myStatus === 'pending' && !view.myTurn;
  return (
    <div className="public-page">
      <div className="public-card approval-card">
        <div className="brand">▦ {PRODUCT_NAME}</div>
        {!view && error && (
          <>
            <h1>Link unavailable</h1>
            <ErrorNote error={error} />
          </>
        )}
        {!view && !error && <div className="loading">Loading…</div>}
        {view && (
          <>
            <h1>Approval requested</h1>
            <p className="muted">
              <strong>{view.requestedBy}</strong> asked <strong>{view.approverEmail}</strong> to approve a row{view.sheetName && <> in “{view.sheetName}”</>}.
            </p>
            {view.message && <blockquote className="approval-message">{view.message}</blockquote>}
            <dl className="approval-fields">
              {view.fields.map((f) => (
                <div key={f.name}>
                  <dt>{f.name}</dt>
                  <dd>{f.value}</dd>
                </div>
              ))}
            </dl>
            <div className={`approval-state ${view.status}`} role="status">
              {STATUS_TEXT[view.status]}
              {view.total > 1 && view.status === 'pending' ? ` (${view.answered} of ${view.total} answered)` : ''}
            </div>
            {view.myStatus !== 'pending' && (
              <p>
                You {view.myStatus === 'approved' ? 'approved' : 'declined'} this{view.myComment ? `: “${view.myComment}”` : '.'}
              </p>
            )}
            {waiting && <p className="muted">It is not your turn yet. The people asked before you must approve first; you will get an email when it is your turn.</p>}
            {open && (
              <>
                <label className="field">
                  <span>Comment (optional)</span>
                  <textarea rows={3} value={comment} maxLength={2000} onChange={(e) => setComment(e.target.value)} />
                </label>
                <ErrorNote error={error} />
                <div className="approval-actions">
                  <button className="primary" disabled={busy} onClick={() => void decide('approved')}>
                    Approve
                  </button>
                  <button className="danger" disabled={busy} onClick={() => void decide('declined')}>
                    Decline
                  </button>
                </div>
                <p className="muted small">One decline settles the request. Everyone has to approve for it to be approved. Expires {new Date(view.expiresAt).toLocaleDateString()}.</p>
              </>
            )}
            {!open && <ErrorNote error={error} />}
          </>
        )}
      </div>
    </div>
  );
}
