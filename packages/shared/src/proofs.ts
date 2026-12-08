/** Proofing: review a PDF or image attached to a row, with versions, pinned markups and approvals. */

export type ProofStatus = 'open' | 'changes_requested' | 'approved';
export type ProofDecision = 'approved' | 'changes_requested';

export const PROOF_DECISIONS: ProofDecision[] = ['approved', 'changes_requested'];
export const PROOF_ACCEPT = 'application/pdf,image/png,image/jpeg,image/gif,image/webp';
export const PROOF_TYPE_LABEL = 'PDF, PNG, JPEG, GIF or WebP';
export const MAX_PROOF_MARKUP_CHARS = 5000;

export interface ProofVersion {
  id: string;
  version: number;
  fileName: string;
  contentType: string;
  sizeBytes: number;
  uploadedBy: string;
  createdAt: string;
}

/** Position is a fraction (0..1) of the page width/height, so it survives zooming. w/h set means a rectangle, otherwise a pin. */
export interface ProofMarkup {
  id: string;
  versionId: string;
  parentId: string | null;
  authorEmail: string;
  authorName: string;
  page: number;
  x: number | null;
  y: number | null;
  w: number | null;
  h: number | null;
  body: string;
  resolvedAt: string | null;
  resolvedBy: string | null;
  createdAt: string;
}

export interface ProofDecisionEntry {
  versionId: string;
  email: string;
  name: string;
  decision: ProofDecision;
  createdAt: string;
}

export interface ProofReviewer {
  id: string;
  email: string;
  requestedBy: string;
  message: string | null;
  createdAt: string;
  expiresAt: string;
  revokedAt: string | null;
  /** Decision on the latest version, if any. */
  decision: ProofDecision | null;
}

export interface ProofSummary {
  id: string;
  rowId: string;
  name: string;
  status: ProofStatus;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  versionCount: number;
  currentVersion: ProofVersion;
  openMarkups: number;
}

export interface ProofDetail {
  id: string;
  sheetId: string;
  rowId: string;
  name: string;
  status: ProofStatus;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  versions: ProofVersion[];
  markups: ProofMarkup[];
  decisions: ProofDecisionEntry[];
  reviewers: ProofReviewer[];
}

/** What an emailed-link reviewer is allowed to see: no reviewer list, no sheet or row ids. */
export interface PublicProofView {
  sheetName: string;
  proofName: string;
  status: ProofStatus;
  reviewerEmail: string;
  requestedBy: string;
  message: string | null;
  expiresAt: string;
  versions: ProofVersion[];
  markups: ProofMarkup[];
  decisions: ProofDecisionEntry[];
}

export interface NewProofMarkup {
  versionId?: string;
  parentId?: string | null;
  page?: number;
  x?: number | null;
  y?: number | null;
  w?: number | null;
  h?: number | null;
  body: string;
}

/**
 * Status of a proof, from the decisions on its latest version and the review requests still waiting.
 * Any request for changes wins; otherwise the proof is approved once nobody is left to answer.
 */
export function computeProofStatus(decisions: ProofDecision[], pendingReviewers: number): ProofStatus {
  if (decisions.includes('changes_requested')) return 'changes_requested';
  if (pendingReviewers > 0) return 'open';
  return decisions.includes('approved') ? 'approved' : 'open';
}

/** Identify an allowed proof file by its first bytes (the client-supplied type is never trusted). SVG and everything else is refused. */
export function detectProofType(bytes: Uint8Array): string | null {
  const at = (i: number) => bytes[i];
  const ascii = (from: number, text: string) => text.split('').every((ch, i) => at(from + i) === ch.charCodeAt(0));
  if (bytes.length < 12) return null;
  if (ascii(0, '%PDF-')) return 'application/pdf';
  if (at(0) === 0x89 && ascii(1, 'PNG') && at(4) === 0x0d && at(5) === 0x0a && at(6) === 0x1a && at(7) === 0x0a) return 'image/png';
  if (at(0) === 0xff && at(1) === 0xd8 && at(2) === 0xff) return 'image/jpeg';
  if (ascii(0, 'GIF87a') || ascii(0, 'GIF89a')) return 'image/gif';
  if (ascii(0, 'RIFF') && ascii(8, 'WEBP')) return 'image/webp';
  return null;
}

export type MarkupGeometry = { page: number; x: number | null; y: number | null; w: number | null; h: number | null };

/** Validate and normalise markup placement. Returns an error message, or the cleaned geometry. */
export function checkMarkupGeometry(m: Pick<NewProofMarkup, 'page' | 'x' | 'y' | 'w' | 'h'>): MarkupGeometry | string {
  const page = m.page ?? 1;
  if (!Number.isInteger(page) || page < 1 || page > 10_000) return 'page must be a whole number from 1 to 10000.';
  const unit = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1;
  const hasX = m.x !== undefined && m.x !== null;
  const hasY = m.y !== undefined && m.y !== null;
  if (hasX !== hasY) return 'x and y must be given together.';
  if (!hasX) {
    if ((m.w ?? null) !== null || (m.h ?? null) !== null) return 'w and h need x and y.';
    return { page, x: null, y: null, w: null, h: null };
  }
  if (!unit(m.x) || !unit(m.y)) return 'x and y must be between 0 and 1.';
  const hasW = m.w !== undefined && m.w !== null;
  const hasH = m.h !== undefined && m.h !== null;
  if (hasW !== hasH) return 'w and h must be given together.';
  if (!hasW) return { page, x: m.x as number, y: m.y as number, w: null, h: null };
  if (!unit(m.w) || !unit(m.h) || (m.w as number) <= 0 || (m.h as number) <= 0) return 'w and h must be greater than 0 and at most 1.';
  if ((m.x as number) + (m.w as number) > 1.0001 || (m.y as number) + (m.h as number) > 1.0001) return 'The rectangle must fit on the page.';
  return { page, x: m.x as number, y: m.y as number, w: m.w as number, h: m.h as number };
}
