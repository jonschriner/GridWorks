import { useCallback, useEffect, useState } from 'react';
import type { Me, ReportDefinition, ReportResult, ReportRow } from '@gridworks/shared';
import { roleRank } from '@gridworks/shared';
import { ErrorNote } from '../components/Modal';
import { ReportTable } from '../components/ReportTable';
import { ShareDialog } from '../components/ShareDialog';
import { relTime } from '../format';
import { Link, navigate } from '../router';
import { downloadReportCsv, reportsApi, type Asset } from '../reportsApi';
import { ReportBuilder } from './ReportBuilder';
import './reports.css';

export function ReportPage({ id, me, internalDomains, edit }: { id: string; me: Me; internalDomains: string[]; edit?: boolean }) {
  const [asset, setAsset] = useState<Asset<ReportDefinition> | null>(null);
  const [result, setResult] = useState<ReportResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sharing, setSharing] = useState(false);

  const load = useCallback(async () => {
    try {
      const [a, r] = await Promise.all([reportsApi.report(id), reportsApi.reportData(id)]);
      setAsset(a);
      setResult(r);
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    }
  }, [id]);
  useEffect(() => {
    setAsset(null);
    setResult(null);
    load();
  }, [load, me.email]);

  if (error && !asset) return <div className="page-error">{error}</div>;
  if (!asset || !result) return <div className="loading">Loading…</div>;
  const internal = me.userType === 'internal';
  const canEdit = internal && roleRank(asset.role) >= roleRank('editor');

  if (edit) {
    if (!canEdit) return <div className="page-error">You cannot edit this report.</div>;
    return <ReportBuilder initial={asset} />;
  }

  const onEdit = async (row: ReportRow, columnId: string, value: unknown) => {
    const updated = await reportsApi.editReportRow(id, row.id, { [columnId]: value });
    setResult((r) => (r ? { ...r, rows: r.rows.map((x) => (x.id === updated.id ? updated : x)) } : r));
    // Totals, grouping and filters may change with the edit; refresh quietly.
    reportsApi.reportData(id).then(setResult, () => undefined);
  };

  const def = asset.definition;
  return (
    <div className="asset-page">
      <div className="asset-head">
        <div>
          <h1>▤ {asset.name}</h1>
          <p className="muted small">
            {result.totalRows} row{result.totalRows === 1 ? '' : 's'} from {result.sheetCount} sheet{result.sheetCount === 1 ? '' : 's'} · in {asset.workspaceName} · {asset.role} · updated {relTime(asset.updatedAt)}
            {result.truncated && ' · showing the first rows only'}
          </p>
        </div>
        <span className="spacer" />
        <button onClick={() => load()}>Refresh</button>
        <button onClick={() => downloadReportCsv(id, asset.name).catch((e) => setError(e.message))}>Export CSV</button>
        {internal && roleRank(asset.role) >= roleRank('admin') && <button onClick={() => setSharing(true)}>Share</button>}
        {canEdit && (
          <button className="primary" onClick={() => navigate(`/reports/${id}/edit`)}>
            Edit report
          </button>
        )}
        {internal && asset.role === 'owner' && (
          <button
            className="danger"
            onClick={async () => {
              if (!confirm(`Delete report "${asset.name}"?`)) return;
              try {
                await reportsApi.deleteReport(id);
                navigate('/reports');
              } catch (e) {
                setError((e as Error).message);
              }
            }}
          >
            Delete
          </button>
        )}
      </div>
      <ErrorNote error={error} />
      <p className="muted small">
        You see rows from sheets you have access to. Double-click a cell to edit the source sheet; <Link to="/reports">all reports</Link>.
      </p>
      <ReportTable columns={def.columns} rows={result.rows} totals={result.totals} summaries={def.summaries} group={def.group} cfRules={def.cfRules} contactNames={result.contactNames} onEdit={onEdit} />
      {sharing && <ShareDialog scope="report" id={id} name={asset.name} myRole={asset.role} myType={me.userType} internalDomains={internalDomains} onClose={() => setSharing(false)} />}
    </div>
  );
}
