import type { PublicProofView } from '@gridworks/shared';
import { api } from './api';
import type { ProofModel, ProofSource } from './components/ProofViewer';

/** Which actions the signed-in user may attempt. The server checks every call again. */
export interface ProofPerms {
  comment: boolean;
  attach: boolean;
  requestReview: boolean;
}

export function sheetProofSource(sheetId: string, proofId: string, perms: ProofPerms): ProofSource {
  return {
    async load(): Promise<ProofModel> {
      const d = await api.proof(sheetId, proofId);
      return { name: d.name, status: d.status, versions: d.versions, markups: d.markups, decisions: d.decisions, reviewers: d.reviewers };
    },
    file: (versionId) => api.proofFile(sheetId, proofId, versionId),
    addMarkup: perms.comment ? (m) => api.addProofMarkup(sheetId, proofId, m) : undefined,
    decide: perms.comment ? (d) => api.decideProof(sheetId, proofId, d) : undefined,
    resolve: perms.attach ? (id, resolved) => api.resolveProofMarkup(sheetId, proofId, id, resolved) : undefined,
    deleteMarkup: perms.comment ? (id) => api.deleteProofMarkup(sheetId, proofId, id) : undefined,
    uploadVersion: perms.attach ? (f) => api.uploadProofVersion(sheetId, proofId, f) : undefined,
    requestReview: perms.requestReview ? (b) => api.requestProofReview(sheetId, proofId, b) : undefined,
    revokeReviewer: perms.requestReview ? (id) => api.revokeProofReviewer(sheetId, proofId, id) : undefined,
  };
}

/** An emailed-link reviewer can read, comment and decide; nothing else. */
export function tokenProofSource(token: string, onLoaded?: (v: PublicProofView) => void): ProofSource {
  return {
    async load(): Promise<ProofModel> {
      const v = await api.publicProof(token);
      onLoaded?.(v);
      return {
        name: v.proofName,
        subtitle: `${v.sheetName} · requested by ${v.requestedBy}`,
        status: v.status,
        versions: v.versions,
        markups: v.markups,
        decisions: v.decisions,
      };
    },
    file: (versionId) => api.publicProofFile(token, versionId),
    addMarkup: (m) => api.addPublicProofMarkup(token, m),
    decide: (d) => api.decidePublicProof(token, d),
  };
}
