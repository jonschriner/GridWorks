import { useEffect, useMemo, useState } from 'react';
import type { PublicProofView } from '@gridworks/shared';
import { ProofViewer } from '../components/ProofViewer';
import { PRODUCT_NAME } from '../config';
import { api } from '../api';
import { tokenProofSource } from '../proofSources';

/** Public page for emailed proof-review links. No sign-in: the signed token is the credential. */
export function ProofReviewPage({ token }: { token: string }) {
  const [view, setView] = useState<PublicProofView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const source = useMemo(() => tokenProofSource(token, setView), [token]);

  useEffect(() => {
    api.publicProof(token).then(setView, (e) => setError(e.message));
  }, [token]);

  if (error) {
    return (
      <div className="page-error">
        <h2>{PRODUCT_NAME}</h2>
        <p>{error}</p>
      </div>
    );
  }
  if (!view) return <div className="loading">Loading proof…</div>;
  return (
    <>
      {view.message && (
        <div className="pv-banner">
          <strong>{view.requestedBy}</strong> asked you to review this: “{view.message}”
        </div>
      )}
      <ProofViewer source={source} me={view.reviewerEmail} />
    </>
  );
}
