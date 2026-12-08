import { Component, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist';
import {
  MAX_PROOF_MARKUP_CHARS,
  PROOF_ACCEPT,
  type NewProofMarkup,
  type ProofDecision,
  type ProofDecisionEntry,
  type ProofMarkup,
  type ProofReviewer,
  type ProofStatus,
  type ProofVersion,
} from '@gridworks/shared';
import { relTime } from '../format';
import { ErrorNote } from './Modal';

export interface ProofModel {
  name: string;
  subtitle?: string;
  status: ProofStatus;
  versions: ProofVersion[];
  markups: ProofMarkup[];
  decisions: ProofDecisionEntry[];
  reviewers?: ProofReviewer[];
}

/** What the viewer can do is whatever the source provides: the server stays the authority on every call. */
export interface ProofSource {
  load(): Promise<ProofModel>;
  file(versionId: string): Promise<Blob>;
  addMarkup?(m: NewProofMarkup): Promise<unknown>;
  decide?(d: ProofDecision): Promise<unknown>;
  resolve?(markupId: string, resolved: boolean): Promise<unknown>;
  deleteMarkup?(markupId: string): Promise<unknown>;
  uploadVersion?(file: File): Promise<unknown>;
  requestReview?(body: { email: string; message?: string; expiresInDays?: number }): Promise<{ link: string; expiresAt: string }>;
  revokeReviewer?(reviewerId: string): Promise<unknown>;
}

interface Props {
  source: ProofSource;
  me: string;
  /** Sheet admins can delete anyone's markup. */
  canDeleteAny?: boolean;
  onClose?: () => void;
  onChanged?: () => void;
}

type Tool = 'view' | 'pin' | 'box';
interface Draft {
  page: number;
  x: number | null;
  y: number | null;
  w: number | null;
  h: number | null;
}
type LoadedDoc = { versionId: string; kind: 'pdf'; pdf: PDFDocumentProxy; pages: PDFPageProxy[] } | { versionId: string; kind: 'image'; url: string; width: number; height: number };

class ViewerBoundary extends Component<{ onClose?: () => void; children: ReactNode }, { failed: string | null }> {
  state = { failed: null as string | null };
  static getDerivedStateFromError(e: Error) {
    return { failed: e.message || 'unknown error' };
  }
  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div className="proof-viewer" role="alert">
        <div className="pv-scroll">
          <div className="error-note">The proof viewer hit an error ({this.state.failed}). Close it and open the proof again.</div>
          {this.props.onClose && <button onClick={this.props.onClose}>Close</button>}
        </div>
      </div>
    );
  }
}

/** A failure inside the viewer never takes the rest of the app down with it. */
export function ProofViewer(props: Props) {
  return (
    <ViewerBoundary onClose={props.onClose}>
      <ProofViewerInner {...props} />
    </ViewerBoundary>
  );
}


const STATUS_LABEL: Record<ProofStatus, string> = { open: 'In review', changes_requested: 'Changes requested', approved: 'Approved' };
const ZOOMS = [0.5, 0.75, 1, 1.25, 1.5, 2, 3];

let pdfjsPromise: Promise<typeof import('pdfjs-dist')> | null = null;
function loadPdfjs() {
  pdfjsPromise ??= (async () => {
    const pdfjs = await import('pdfjs-dist');
    pdfjs.GlobalWorkerOptions.workerSrc = (await import('pdfjs-dist/build/pdf.worker.min.mjs?url')).default;
    return pdfjs;
  })();
  return pdfjsPromise;
}

function ProofViewerInner({ source, me, canDeleteAny, onClose, onChanged }: Props) {
  const [model, setModel] = useState<ProofModel | null>(null);
  const [versionId, setVersionId] = useState<string | null>(null);
  const [doc, setDoc] = useState<LoadedDoc | null>(null);
  const [docError, setDocError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tool, setTool] = useState<Tool>('view');
  const [draft, setDraft] = useState<Draft | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [zoom, setZoom] = useState(1);
  const [showResolved, setShowResolved] = useState(false);
  const [side, setSide] = useState<'markups' | 'reviewers'>('markups');
  const [busy, setBusy] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(800);

  const reload = useCallback(async () => {
    try {
      const m = await source.load();
      setModel(m);
      setVersionId((v) => (v && m.versions.some((x) => x.id === v) ? v : m.versions[m.versions.length - 1]?.id ?? null));
      return m;
    } catch (e) {
      setError((e as Error).message);
      return null;
    }
  }, [source]);

  useEffect(() => {
    void reload();
  }, [reload]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWidth(Math.max(280, Math.min(el.clientWidth - 48, 1100))));
    ro.observe(el);
    return () => ro.disconnect();
  }, [model === null]);

  const version = model?.versions.find((v) => v.id === versionId) ?? null;
  const latest = model?.versions[model.versions.length - 1] ?? null;
  const isLatest = !!version && version.id === latest?.id;

  useEffect(() => {
    if (!versionId) return;
    let cancelled = false;
    let pdf: PDFDocumentProxy | null = null;
    let url: string | null = null;
    setDoc(null);
    setDocError(null);
    setDraft(null);
    (async () => {
      try {
        const blob = await source.file(versionId);
        if (cancelled) return;
        if (blob.type === 'application/pdf') {
          const pdfjs = await loadPdfjs();
          pdf = await pdfjs.getDocument({ data: new Uint8Array(await blob.arrayBuffer()) }).promise;
          const pages: PDFPageProxy[] = [];
          for (let i = 1; i <= pdf.numPages; i++) pages.push(await pdf.getPage(i));
          if (cancelled) return void pdf.destroy();
          setDoc({ versionId, kind: 'pdf', pdf, pages });
        } else {
          url = URL.createObjectURL(blob);
          const dims = await new Promise<{ width: number; height: number }>((resolve, reject) => {
            const img = new Image();
            img.onload = () => resolve({ width: img.naturalWidth, height: img.naturalHeight });
            img.onerror = () => reject(new Error('This image could not be displayed.'));
            img.src = url!;
          });
          if (cancelled) return;
          setDoc({ versionId, kind: 'image', url, ...dims });
        }
      } catch (e) {
        if (!cancelled) setDocError((e as Error).message || 'This file could not be displayed.');
      }
    })();
    return () => {
      cancelled = true;
      if (pdf) void pdf.destroy();
      if (url) URL.revokeObjectURL(url);
    };
  }, [versionId, source]);

  const roots = useMemo(() => (model?.markups ?? []).filter((m) => m.versionId === versionId && !m.parentId), [model, versionId]);
  const numbered = useMemo(() => {
    const map = new Map<string, number>();
    roots.filter((m) => m.x !== null).forEach((m, i) => map.set(m.id, i + 1));
    return map;
  }, [roots]);
  const repliesOf = (id: string) => (model?.markups ?? []).filter((m) => m.parentId === id);
  const myDecision = model?.decisions.find((d) => d.versionId === latest?.id && d.email === me)?.decision ?? null;
  const canMarkup = !!source.addMarkup && isLatest;

  const guard = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      await reload();
      onChanged?.();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const post = (text: string, parentId?: string) =>
    guard(async () => {
      const payload: NewProofMarkup = parentId ? { parentId, body: text } : { versionId: versionId ?? undefined, body: text, ...(draft ?? { page: 1 }) };
      await source.addMarkup!(payload);
      if (!parentId) {
        setDraft(null);
        setTool('view');
      }
    });

  const selectMarkup = (id: string) => {
    setSelected(id);
    setSide('markups');
    document.getElementById(`pm-card-${id}`)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    const m = model?.markups.find((x) => x.id === id);
    if (m) document.getElementById(`proof-page-${m.page}`)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  };

  const download = async () => {
    if (!version) return;
    try {
      const url = URL.createObjectURL(await source.file(version.id));
      const a = document.createElement('a');
      a.href = url;
      a.download = version.fileName;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const visibleRoots = roots.filter((m) => showResolved || !m.resolvedAt);
  const resolvedCount = roots.filter((m) => m.resolvedAt).length;
  // A document is only shown for the version it was loaded for: after a version switch the old one is already destroyed.
  const shown = doc && doc.versionId === versionId ? doc : null;
  const pageCount = shown?.kind === 'pdf' ? shown.pages.length : 1;

  return (
    <div className="proof-viewer" role="dialog" aria-label="Proof viewer">
      <header className="pv-head">
        <div className="pv-title">
          <strong title={model?.name}>{model?.name ?? 'Loading…'}</strong>
          {model && <span className={`pv-status ${model.status}`}>{STATUS_LABEL[model.status]}</span>}
          {model?.subtitle && <span className="muted">{model.subtitle}</span>}
        </div>
        <div className="pv-actions">
          {model && model.versions.length > 0 && (
            <select aria-label="Version" value={versionId ?? ''} onChange={(e) => setVersionId(e.target.value)}>
              {model.versions.map((v) => (
                <option key={v.id} value={v.id}>
                  v{v.version}
                  {v.id === latest?.id ? ' (latest)' : ''} · {v.fileName}
                </option>
              ))}
            </select>
          )}
          {source.uploadVersion && (
            <label className="upload small">
              <input
                type="file"
                accept={PROOF_ACCEPT}
                disabled={busy}
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  e.target.value = '';
                  if (f) void guard(async () => { await source.uploadVersion!(f); setVersionId(null); });
                }}
              />
              Upload new version
            </label>
          )}
          <button onClick={download} disabled={!version}>
            Download
          </button>
          {source.decide && isLatest && (
            <>
              <button className={myDecision === 'changes_requested' ? 'on-warn' : ''} disabled={busy} onClick={() => guard(() => source.decide!('changes_requested'))}>
                Request changes
              </button>
              <button className={myDecision === 'approved' ? 'on-ok' : 'primary'} disabled={busy} onClick={() => guard(() => source.decide!('approved'))}>
                {myDecision === 'approved' ? '✓ Approved' : 'Approve'}
              </button>
            </>
          )}
          {onClose && (
            <button className="icon-btn" onClick={onClose} aria-label="Close proof">
              ✕
            </button>
          )}
        </div>
      </header>

      <div className="pv-body">
        <div className="pv-stage">
          <div className="pv-toolbar">
            {canMarkup && (
              <div className="seg" role="group" aria-label="Markup tool">
                <button className={tool === 'view' ? 'on' : ''} onClick={() => setTool('view')} title="Scroll and select">
                  Select
                </button>
                <button className={tool === 'pin' ? 'on' : ''} onClick={() => setTool('pin')} title="Click the page to drop a pin">
                  Pin
                </button>
                <button className={tool === 'box' ? 'on' : ''} onClick={() => setTool('box')} title="Drag on the page to draw a box">
                  Box
                </button>
              </div>
            )}
            <div className="seg" role="group" aria-label="Zoom">
              <button onClick={() => setZoom((z) => ZOOMS[Math.max(0, ZOOMS.indexOf(z) - 1)] ?? z)} aria-label="Zoom out">
                −
              </button>
              <button onClick={() => setZoom(1)} title="Fit width">
                {Math.round(zoom * 100)}%
              </button>
              <button onClick={() => setZoom((z) => ZOOMS[Math.min(ZOOMS.length - 1, ZOOMS.indexOf(z) + 1)] ?? z)} aria-label="Zoom in">
                +
              </button>
            </div>
            {pageCount > 1 && <span className="muted">{pageCount} pages</span>}
            {tool !== 'view' && <span className="pv-hint">{tool === 'pin' ? 'Click where the comment belongs.' : 'Drag to outline the area.'}</span>}
            {!isLatest && version && <span className="pv-hint warn">You are viewing v{version.version}; the latest is v{latest?.version}. Open the latest version to comment or approve.</span>}
          </div>
          <div className="pv-scroll" ref={scrollRef}>
            {docError && <div className="error-note">{docError}</div>}
            {!shown && !docError && <p className="muted pv-loading">Loading proof…</p>}
            {shown?.kind === 'pdf' &&
              shown.pages.map((p, i) => (
                <PageView key={`${versionId}-${i}`} pageNo={i + 1} pdfPage={p} width={width * zoom} {...pageProps()} />
              ))}
            {shown?.kind === 'image' && <PageView key={versionId} pageNo={1} image={shown} width={width * zoom} {...pageProps()} />}
          </div>
        </div>

        <aside className="pv-side">
          <div className="tabs">
            <button className={side === 'markups' ? 'on' : ''} onClick={() => setSide('markups')}>
              Markups{roots.length ? ` (${roots.length})` : ''}
            </button>
            {source.requestReview && (
              <button className={side === 'reviewers' ? 'on' : ''} onClick={() => setSide('reviewers')}>
                Reviewers{model?.reviewers?.length ? ` (${model.reviewers.length})` : ''}
              </button>
            )}
          </div>
          <div className="pv-side-body">
            <ErrorNote error={error} />
            {side === 'markups' && (
              <>
                {draft && (
                  <DraftForm
                    draft={draft}
                    busy={busy}
                    onCancel={() => {
                      setDraft(null);
                      setTool('view');
                    }}
                    onPost={(t) => post(t)}
                  />
                )}
                {canMarkup && !draft && (
                  <button className="link" onClick={() => setDraft({ page: 1, x: null, y: null, w: null, h: null })}>
                    + General comment
                  </button>
                )}
                {resolvedCount > 0 && (
                  <label className="pv-check">
                    <input type="checkbox" checked={showResolved} onChange={(e) => setShowResolved(e.target.checked)} /> Show {resolvedCount} resolved
                  </label>
                )}
                {visibleRoots.length === 0 && !draft && <p className="muted">{roots.length ? 'All markups are resolved.' : canMarkup ? 'No markups yet. Use Pin or Box, or add a general comment.' : 'No markups yet.'}</p>}
                {visibleRoots.map((m) => (
                  <ThreadCard
                    key={m.id}
                    m={m}
                    n={numbered.get(m.id)}
                    replies={repliesOf(m.id)}
                    selected={selected === m.id}
                    me={me}
                    canDeleteAny={!!canDeleteAny}
                    busy={busy}
                    canReply={canMarkup}
                    source={source}
                    onSelect={() => selectMarkup(m.id)}
                    onReply={(t) => post(t, m.id)}
                    onResolve={(r) => guard(() => source.resolve!(m.id, r))}
                    onDelete={(id) => confirm('Delete this markup?') && guard(() => source.deleteMarkup!(id))}
                  />
                ))}
              </>
            )}
            {side === 'reviewers' && model && <Reviewers model={model} source={source} busy={busy} guard={guard} latestId={latest?.id ?? ''} />}
          </div>
        </aside>
      </div>
    </div>
  );

  function pageProps() {
    return {
      markups: roots.filter((m) => m.x !== null),
      replies: model?.markups.filter((m) => m.parentId) ?? [],
      numbered,
      selected,
      tool: canMarkup ? tool : 'view',
      draft,
      onSelect: selectMarkup,
      onDraft: (d: Draft) => setDraft(d),
      showResolved,
    } satisfies Omit<PageViewProps, 'pageNo' | 'width' | 'pdfPage' | 'image'>;
  }
}

/* ------------------------------------------------------------------ page ----- */

interface PageViewProps {
  pageNo: number;
  width: number;
  pdfPage?: PDFPageProxy;
  image?: { url: string; width: number; height: number };
  markups: ProofMarkup[];
  replies: ProofMarkup[];
  numbered: Map<string, number>;
  selected: string | null;
  tool: Tool;
  draft: Draft | null;
  showResolved: boolean;
  onSelect: (id: string) => void;
  onDraft: (d: Draft) => void;
}

function PageView({ pageNo, width, pdfPage, image, markups, numbered, selected, tool, draft, showResolved, onSelect, onDraft }: PageViewProps) {
  const base = pdfPage ? pdfPage.getViewport({ scale: 1 }) : { width: image!.width, height: image!.height };
  const scale = width / base.width;
  const height = base.height * scale;
  const hostRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [visible, setVisible] = useState(pageNo <= 2);
  const [drag, setDrag] = useState<{ x0: number; y0: number; x1: number; y1: number } | null>(null);

  useEffect(() => {
    const el = hostRef.current;
    if (!el || typeof IntersectionObserver === 'undefined') return setVisible(true);
    const io = new IntersectionObserver((entries) => entries.some((e) => e.isIntersecting) && setVisible(true), { rootMargin: '900px 0px' });
    io.observe(el);
    return () => io.disconnect();
  }, []);

  useEffect(() => {
    if (!pdfPage || !visible || !canvasRef.current) return;
    const canvas = canvasRef.current;
    const ratio = window.devicePixelRatio || 1;
    const viewport = pdfPage.getViewport({ scale: scale * ratio });
    canvas.width = Math.floor(viewport.width);
    canvas.height = Math.floor(viewport.height);
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    try {
      const task = pdfPage.render({ canvasContext: ctx, viewport });
      task.promise.catch(() => undefined);
      return () => task.cancel();
    } catch {
      return undefined; // the document was closed underneath us (version switch or viewer closing)
    }
  }, [pdfPage, visible, scale]);

  const point = (e: React.MouseEvent) => {
    const r = e.currentTarget.getBoundingClientRect();
    return { x: Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)), y: Math.min(1, Math.max(0, (e.clientY - r.top) / r.height)) };
  };
  const finish = (d: { x0: number; y0: number; x1: number; y1: number }) => {
    const x = Math.min(d.x0, d.x1);
    const y = Math.min(d.y0, d.y1);
    const w = Math.abs(d.x1 - d.x0);
    const h = Math.abs(d.y1 - d.y0);
    if (tool === 'box' && w > 0.006 && h > 0.006) onDraft({ page: pageNo, x, y, w, h });
    else onDraft({ page: pageNo, x: d.x0, y: d.y0, w: null, h: null });
  };

  const here = markups.filter((m) => m.page === pageNo && (showResolved || !m.resolvedAt));
  const pct = (v: number | null) => `${(v ?? 0) * 100}%`;

  return (
    <div className="proof-page" id={`proof-page-${pageNo}`} ref={hostRef} style={{ width, height }}>
      {pdfPage ? <canvas ref={canvasRef} style={{ width, height }} /> : <img src={image!.url} alt={`Page ${pageNo}`} draggable={false} style={{ width, height }} />}
      <div
        className={`pv-overlay ${tool !== 'view' ? 'drawing' : ''}`}
        onMouseDown={(e) => {
          if (tool === 'view' || e.button !== 0) return;
          const p = point(e);
          setDrag({ x0: p.x, y0: p.y, x1: p.x, y1: p.y });
        }}
        onMouseMove={(e) => drag && setDrag({ ...drag, ...(() => { const p = point(e); return { x1: p.x, y1: p.y }; })() })}
        onMouseUp={() => {
          if (!drag) return;
          finish(drag);
          setDrag(null);
        }}
        onMouseLeave={() => setDrag(null)}
      >
        {here.map((m) => {
          const n = numbered.get(m.id);
          const cls = `pm ${m.w !== null ? 'rect' : 'pin'}${selected === m.id ? ' sel' : ''}${m.resolvedAt ? ' done' : ''}`;
          return (
            <button
              key={m.id}
              className={cls}
              style={{ left: pct(m.x), top: pct(m.y), ...(m.w !== null ? { width: pct(m.w), height: pct(m.h) } : {}) }}
              onMouseDown={(e) => e.stopPropagation()}
              onClick={() => onSelect(m.id)}
              aria-label={`Markup ${n}`}
            >
              <span className="pm-n">{n}</span>
            </button>
          );
        })}
        {draft && draft.page === pageNo && draft.x !== null && (
          <div className={`pm draft ${draft.w !== null ? 'rect' : 'pin'}`} style={{ left: pct(draft.x), top: pct(draft.y), ...(draft.w !== null ? { width: pct(draft.w), height: pct(draft.h) } : {}) }}>
            <span className="pm-n">+</span>
          </div>
        )}
        {drag && tool === 'box' && <div className="pm draft rect" style={{ left: pct(Math.min(drag.x0, drag.x1)), top: pct(Math.min(drag.y0, drag.y1)), width: pct(Math.abs(drag.x1 - drag.x0)), height: pct(Math.abs(drag.y1 - drag.y0)) }} />}
      </div>
      <span className="pv-pageno">{pageNo}</span>
    </div>
  );
}

/* ------------------------------------------------------------------ side ----- */

function DraftForm({ draft, busy, onCancel, onPost }: { draft: Draft; busy: boolean; onCancel: () => void; onPost: (t: string) => void }) {
  const [text, setText] = useState('');
  return (
    <form
      className="pv-draft"
      onSubmit={(e) => {
        e.preventDefault();
        if (text.trim()) onPost(text.trim());
      }}
    >
      <div className="muted">{draft.x === null ? 'General comment' : `New markup on page ${draft.page}`}</div>
      <textarea autoFocus rows={3} maxLength={MAX_PROOF_MARKUP_CHARS} value={text} onChange={(e) => setText(e.target.value)} placeholder="Add your comment…" />
      <div className="pv-row">
        <button type="button" onClick={onCancel}>
          Cancel
        </button>
        <button className="primary" type="submit" disabled={busy || !text.trim()}>
          Post
        </button>
      </div>
    </form>
  );
}

function ThreadCard(props: {
  m: ProofMarkup;
  n: number | undefined;
  replies: ProofMarkup[];
  selected: boolean;
  me: string;
  canDeleteAny: boolean;
  canReply: boolean;
  busy: boolean;
  source: ProofSource;
  onSelect: () => void;
  onReply: (t: string) => void;
  onResolve: (r: boolean) => void;
  onDelete: (id: string) => void;
}) {
  const { m, n, replies, selected, source } = props;
  const [replying, setReplying] = useState(false);
  const [text, setText] = useState('');
  const mine = (x: ProofMarkup) => !!x.authorEmail && x.authorEmail === props.me;
  const canDelete = (x: ProofMarkup) => !!source.deleteMarkup && (mine(x) || props.canDeleteAny);
  const entry = (x: ProofMarkup, root: boolean) => (
    <div className="pv-entry" key={x.id}>
      <div className="pv-meta">
        <strong>{x.authorName}</strong> <span className="muted">{relTime(x.createdAt)}</span>
        {canDelete(x) && (
          <button className="link danger" onClick={() => props.onDelete(x.id)}>
            delete
          </button>
        )}
      </div>
      <div className="pv-text">{x.body}</div>
      {root && x.resolvedAt && <div className="muted">Resolved {relTime(x.resolvedAt)}</div>}
    </div>
  );
  return (
    <div id={`pm-card-${m.id}`} className={`pv-card${selected ? ' sel' : ''}${m.resolvedAt ? ' done' : ''}`} onClick={props.onSelect}>
      <div className="pv-card-head">
        <span className={`pm-badge${m.w !== null ? ' rect' : ''}`}>{n ?? '•'}</span>
        <span className="muted">{m.x === null ? 'General' : `Page ${m.page}`}</span>
        {source.resolve && (
          <button
            className="link"
            disabled={props.busy}
            onClick={(e) => {
              e.stopPropagation();
              props.onResolve(!m.resolvedAt);
            }}
          >
            {m.resolvedAt ? 'Reopen' : 'Resolve'}
          </button>
        )}
      </div>
      {entry(m, true)}
      {replies.map((r) => entry(r, false))}
      {props.canReply && (
        <div onClick={(e) => e.stopPropagation()}>
          {replying ? (
            <form
              className="pv-draft"
              onSubmit={(e) => {
                e.preventDefault();
                if (!text.trim()) return;
                props.onReply(text.trim());
                setText('');
                setReplying(false);
              }}
            >
              <textarea autoFocus rows={2} maxLength={MAX_PROOF_MARKUP_CHARS} value={text} onChange={(e) => setText(e.target.value)} placeholder="Reply…" />
              <div className="pv-row">
                <button type="button" onClick={() => setReplying(false)}>
                  Cancel
                </button>
                <button className="primary" type="submit" disabled={props.busy || !text.trim()}>
                  Reply
                </button>
              </div>
            </form>
          ) : (
            <button className="link" onClick={() => setReplying(true)}>
              Reply
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function Reviewers({ model, source, busy, guard, latestId }: { model: ProofModel; source: ProofSource; busy: boolean; guard: (fn: () => Promise<unknown>) => Promise<void>; latestId: string }) {
  const [email, setEmail] = useState('');
  const [message, setMessage] = useState('');
  const [days, setDays] = useState(14);
  const [link, setLink] = useState<string | null>(null);
  const stateOf = (r: ProofReviewer) => {
    if (r.revokedAt) return 'Cancelled';
    if (Date.parse(r.expiresAt) <= Date.now()) return 'Expired';
    if (r.decision) return r.decision === 'approved' ? 'Approved' : 'Requested changes';
    return 'Waiting';
  };
  const done = model.decisions.filter((d) => d.versionId === latestId);
  return (
    <div>
      <form
        className="pv-draft"
        onSubmit={(e) => {
          e.preventDefault();
          void guard(async () => {
            const r = await source.requestReview!({ email, message: message || undefined, expiresInDays: days });
            setLink(r.link);
            setEmail('');
            setMessage('');
          });
        }}
      >
        <strong>Request a review</strong>
        <input type="email" required placeholder="reviewer@example.com" value={email} onChange={(e) => setEmail(e.target.value)} />
        <textarea rows={2} placeholder="Message (optional)" value={message} onChange={(e) => setMessage(e.target.value)} />
        <div className="pv-row">
          <label className="muted">
            Link expires in{' '}
            <select value={days} onChange={(e) => setDays(Number(e.target.value))}>
              {[7, 14, 30, 60].map((d) => (
                <option key={d} value={d}>
                  {d} days
                </option>
              ))}
            </select>
          </label>
          <button className="primary" type="submit" disabled={busy || !email}>
            Send
          </button>
        </div>
        <span className="muted">They get an emailed link and do not need to sign in.</span>
      </form>
      {link && (
        <div className="pv-link">
          <div className="muted">Review link (also emailed):</div>
          <input readOnly value={link} onFocus={(e) => e.target.select()} />
          <button className="link" onClick={() => navigator.clipboard?.writeText(link)}>
            Copy
          </button>
        </div>
      )}
      <h4>Reviews on the latest version</h4>
      {(model.reviewers ?? []).length === 0 && <p className="muted">Nobody has been asked yet.</p>}
      {(model.reviewers ?? []).map((r) => (
        <div className="pv-entry" key={r.id}>
          <div className="pv-meta">
            <strong>{r.email}</strong>
            <span className={`tag ${stateOf(r) === 'Waiting' ? 'pending' : stateOf(r) === 'Approved' ? 'completed' : 'revoked'}`}>{stateOf(r)}</span>
            {!r.revokedAt && source.revokeReviewer && (
              <button className="link danger" onClick={() => guard(() => source.revokeReviewer!(r.id))}>
                cancel
              </button>
            )}
          </div>
          <div className="muted">
            asked by {r.requestedBy} {relTime(r.createdAt)}
          </div>
        </div>
      ))}
      {done.length > 0 && (
        <>
          <h4>Decisions</h4>
          {done.map((d) => (
            <div className="pv-entry" key={d.email + d.versionId}>
              <strong>{d.name}</strong> {d.decision === 'approved' ? 'approved' : 'requested changes'} <span className="muted">{relTime(d.createdAt)}</span>
            </div>
          ))}
        </>
      )}
    </div>
  );
}
