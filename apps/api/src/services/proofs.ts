import {
  computeProofStatus,
  type ProofDecision,
  type ProofDecisionEntry,
  type ProofDetail,
  type ProofMarkup,
  type ProofReviewer,
  type ProofStatus,
  type ProofSummary,
  type ProofVersion,
} from '@gridworks/shared';
import { nameFromEmail } from '../auth/index.js';
import { iso, isoOrNull, num, type Queryable } from '../db/index.js';

type Row = Record<string, unknown>;

export const mapVersion = (r: Row): ProofVersion => ({
  id: r.id as string,
  version: num(r.version),
  fileName: r.file_name as string,
  contentType: r.content_type as string,
  sizeBytes: num(r.size_bytes),
  uploadedBy: r.uploaded_by as string,
  createdAt: iso(r.created_at),
});

const nullableNum = (v: unknown) => (v === null || v === undefined ? null : num(v));

export const mapMarkup = (r: Row): ProofMarkup => ({
  id: r.id as string,
  versionId: r.version_id as string,
  parentId: (r.parent_id as string | null) ?? null,
  authorEmail: r.author_email as string,
  authorName: (r.display_name as string | null) ?? nameFromEmail(r.author_email as string),
  page: num(r.page),
  x: nullableNum(r.x),
  y: nullableNum(r.y),
  w: nullableNum(r.w),
  h: nullableNum(r.h),
  body: r.body as string,
  resolvedAt: isoOrNull(r.resolved_at),
  resolvedBy: (r.resolved_by as string | null) ?? null,
  createdAt: iso(r.created_at),
});

export async function loadVersions(q: Queryable, proofId: string): Promise<ProofVersion[]> {
  return (await q.query<Row>('SELECT * FROM proof_versions WHERE proof_id = $1 ORDER BY version', [proofId])).map(mapVersion);
}

export async function loadMarkups(q: Queryable, proofId: string): Promise<ProofMarkup[]> {
  const rows = await q.query<Row>(
    `SELECT m.*, u.display_name FROM proof_markups m LEFT JOIN users u ON u.email = m.author_email
      WHERE m.proof_id = $1 ORDER BY m.created_at, m.id`,
    [proofId],
  );
  return rows.map(mapMarkup);
}

export async function loadDecisions(q: Queryable, proofId: string): Promise<ProofDecisionEntry[]> {
  const rows = await q.query<Row>(
    `SELECT d.*, u.display_name FROM proof_decisions d LEFT JOIN users u ON u.email = d.email
      WHERE d.proof_id = $1 ORDER BY d.created_at, d.id`,
    [proofId],
  );
  return rows.map((r) => ({
    versionId: r.version_id as string,
    email: r.email as string,
    name: (r.display_name as string | null) ?? nameFromEmail(r.email as string),
    decision: r.decision as ProofDecision,
    createdAt: iso(r.created_at),
  }));
}

export async function loadReviewers(q: Queryable, proofId: string, latestVersionId: string): Promise<ProofReviewer[]> {
  const rows = await q.query<Row>(
    `SELECT r.*, d.decision FROM proof_reviewers r
       LEFT JOIN proof_decisions d ON d.version_id = $2 AND d.email = r.email
      WHERE r.proof_id = $1 ORDER BY r.created_at, r.id`,
    [proofId, latestVersionId],
  );
  return rows.map((r) => ({
    id: r.id as string,
    email: r.email as string,
    requestedBy: r.requested_by as string,
    message: (r.message as string | null) ?? null,
    createdAt: iso(r.created_at),
    expiresAt: iso(r.expires_at),
    revokedAt: isoOrNull(r.revoked_at),
    decision: (r.decision as ProofDecision | null) ?? null,
  }));
}

export async function loadProofDetail(q: Queryable, sheetId: string, proofId: string): Promise<ProofDetail | null> {
  const p = (await q.query<Row>('SELECT * FROM proofs WHERE id = $1 AND sheet_id = $2', [proofId, sheetId]))[0];
  if (!p) return null;
  const versions = await loadVersions(q, proofId);
  const latest = versions[versions.length - 1];
  return {
    id: p.id as string,
    sheetId,
    rowId: p.row_id as string,
    name: p.name as string,
    status: p.status as ProofStatus,
    createdBy: p.created_by as string,
    createdAt: iso(p.created_at),
    updatedAt: iso(p.updated_at),
    versions,
    markups: await loadMarkups(q, proofId),
    decisions: await loadDecisions(q, proofId),
    reviewers: latest ? await loadReviewers(q, proofId, latest.id) : [],
  };
}

export async function listProofs(q: Queryable, sheetId: string, rowId: string): Promise<ProofSummary[]> {
  const proofs = await q.query<Row>('SELECT * FROM proofs WHERE sheet_id = $1 AND row_id = $2 ORDER BY created_at, id', [sheetId, rowId]);
  const out: ProofSummary[] = [];
  for (const p of proofs) {
    const versions = await loadVersions(q, p.id as string);
    const current = versions[versions.length - 1];
    if (!current) continue;
    const open = await q.query<{ n: unknown }>(
      'SELECT COUNT(*) AS n FROM proof_markups WHERE proof_id = $1 AND version_id = $2 AND parent_id IS NULL AND resolved_at IS NULL',
      [p.id, current.id],
    );
    out.push({
      id: p.id as string,
      rowId,
      name: p.name as string,
      status: p.status as ProofStatus,
      createdBy: p.created_by as string,
      createdAt: iso(p.created_at),
      updatedAt: iso(p.updated_at),
      versionCount: versions.length,
      currentVersion: current,
      openMarkups: num(open[0]?.n),
    });
  }
  return out;
}

/** Records that this person opened the latest version. Only the first open is kept. */
export async function markLatestViewed(q: Queryable, proofId: string, email: string): Promise<void> {
  await q.query(
    `INSERT INTO proof_views (version_id, email, viewed_at)
     SELECT id, $2, $3 FROM proof_versions WHERE proof_id = $1 ORDER BY version DESC LIMIT 1
     ON CONFLICT (version_id, email) DO NOTHING`,
    [proofId, email, new Date().toISOString()],
  );
}

export async function hasViewedLatest(q: Queryable, proofId: string, email: string): Promise<boolean> {
  const r = await q.query<{ n: number }>(
    `SELECT COUNT(*) AS n FROM proof_views pv JOIN proof_versions v ON v.id = pv.version_id
     WHERE v.proof_id = $1 AND pv.email = $2 AND v.version = (SELECT MAX(version) FROM proof_versions WHERE proof_id = $1)`,
    [proofId, email],
  );
  return num(r[0]?.n) > 0;
}

/** Recompute the stored status from the latest version's decisions and the review requests still waiting. */
export async function refreshProofStatus(q: Queryable, proofId: string): Promise<ProofStatus> {
  const latest = (await q.query<{ id: string }>('SELECT id FROM proof_versions WHERE proof_id = $1 ORDER BY version DESC LIMIT 1', [proofId]))[0];
  if (!latest) return 'open';
  const decisions = await q.query<{ email: string; decision: ProofDecision }>('SELECT email, decision FROM proof_decisions WHERE version_id = $1', [latest.id]);
  const answered = new Set(decisions.map((d) => d.email));
  const reviewers = await q.query<{ email: string }>('SELECT email FROM proof_reviewers WHERE proof_id = $1 AND revoked_at IS NULL AND expires_at > $2', [proofId, new Date().toISOString()]);
  const pending = new Set(reviewers.map((r) => r.email).filter((e) => !answered.has(e))).size;
  const status = computeProofStatus(decisions.map((d) => d.decision), pending);
  await q.query('UPDATE proofs SET status = $2, updated_at = $3 WHERE id = $1', [proofId, status, new Date().toISOString()]);
  return status;
}
