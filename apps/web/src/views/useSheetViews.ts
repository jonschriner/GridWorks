import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { diffViewState, reconcileCollapsed, reconcileViewState, type Column, type SavedView, type ViewDifference, type ViewState } from '@gridworks/shared';
import { api } from '../api';

interface Options {
  sheetId: string;
  email: string;
  /** Sheet data (and so the columns) has loaded; views are applied only then. */
  ready: boolean;
  columns: Column[];
  /** Rows that currently have children; collapsed ids of other rows are stale and ignored. */
  parentIds: ReadonlySet<string>;
  /** The display state on screen right now. */
  current: ViewState;
  apply: (state: ViewState, view: SavedView) => void;
  /** Return to the sheet's own defaults (no view). */
  reset: () => void;
  notify: (message: string) => void;
}

export interface SheetViewsApi {
  views: SavedView[];
  defaultViewId: string | null;
  loaded: boolean;
  active: SavedView | null;
  /** What differs between the active view and the screen; empty when unmodified. */
  differences: ViewDifference[];
  /** Settings in the active view that pointed at deleted columns and are ignored. */
  droppedRefs: number;
  select: (view: SavedView) => void;
  clear: () => void;
  revert: () => void;
  create: (name: string, shared: boolean, includeCollapsed: boolean) => Promise<void>;
  update: () => Promise<void>;
  rename: (view: SavedView, name: string) => Promise<void>;
  remove: (view: SavedView) => Promise<void>;
  setDefault: (viewId: string | null) => Promise<void>;
  linkFor: (view: SavedView) => string;
}

const byName = (a: SavedView, b: SavedView) => a.name.localeCompare(b.name);

function syncUrl(viewId: string | null) {
  const url = new URL(window.location.href);
  if (viewId) url.searchParams.set('view', viewId);
  else url.searchParams.delete('view');
  window.history.replaceState(window.history.state, '', url);
}

/**
 * Saved views for one sheet. The page owns the display state; this hook decides which view is active, applies it
 * through `apply`, and keeps the URL (?view=<id>) and localStorage in step. Views never change sheet data or settings.
 */
export function useSheetViews(o: Options): SheetViewsApi {
  const activeKey = `gridworks.activeView.${o.email}.${o.sheetId}`;
  const [views, setViews] = useState<SavedView[]>([]);
  const [defaultViewId, setDefaultViewId] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [activeId, setActiveId] = useState<string | null>(null);
  const latest = useRef(o);
  latest.current = o;
  const started = useRef(false);

  const activate = useCallback(
    (id: string | null) => {
      setActiveId(id);
      if (id) localStorage.setItem(activeKey, id);
      else localStorage.removeItem(activeKey);
      syncUrl(id);
    },
    [activeKey],
  );

  const applyView = useCallback((view: SavedView) => {
    const { apply, columns, notify, parentIds } = latest.current;
    const r = reconcileViewState(view.state, columns);
    apply(r.state.collapsedRowIds ? { ...r.state, collapsedRowIds: reconcileCollapsed(r.state.collapsedRowIds, parentIds) } : r.state, view);
    if (r.droppedRefs) notify(`View "${view.name}" referred to ${r.droppedRefs} deleted column setting${r.droppedRefs === 1 ? '' : 's'}; those were skipped.`);
  }, []);

  useEffect(() => {
    if (!o.ready || started.current) return;
    started.current = true;
    api.views(o.sheetId).then(
      (res) => {
        setViews(res.views);
        setDefaultViewId(res.defaultViewId);
        setLoaded(true);
        const stored = localStorage.getItem(activeKey);
        const linked = new URLSearchParams(window.location.search).get('view');
        if (linked && !res.views.some((v) => v.id === linked)) latest.current.notify('That view is not available to you.');
        const wanted = [linked, res.defaultViewId, stored].find((id) => id && res.views.some((v) => v.id === id)) ?? null;
        const view = res.views.find((v) => v.id === wanted);
        // The screen state is already persisted for the view the user was last in; re-applying would drop their unsaved tweaks.
        if (view && view.id !== stored) applyView(view);
        activate(view?.id ?? null);
      },
      () => setLoaded(true),
    );
  }, [o.ready, o.sheetId, activeKey, activate, applyView]);

  const active = useMemo(() => views.find((v) => v.id === activeId) ?? null, [views, activeId]);
  const differences = useMemo(() => (active ? diffViewState(active.state.collapsedRowIds ? { ...active.state, collapsedRowIds: reconcileCollapsed(active.state.collapsedRowIds, o.parentIds) } : active.state, o.current, o.columns) : []), [active, o.current, o.columns, o.parentIds]);
  const droppedRefs = useMemo(() => (active ? reconcileViewState(active.state, o.columns).droppedRefs : 0), [active, o.columns]);

  const snapshot = (includeCollapsed: boolean): ViewState => {
    const { current, columns } = latest.current;
    const s = reconcileViewState(current, columns).state;
    return { ...s, filter: s.filter && s.filter.conditions.length ? s.filter : null, collapsedRowIds: includeCollapsed ? current.collapsedRowIds ?? [] : null };
  };
  const upsert = (v: SavedView) => setViews((list) => [...list.filter((x) => x.id !== v.id), v].sort(byName));

  return {
    views,
    defaultViewId,
    loaded,
    active,
    differences,
    droppedRefs,
    select: (view) => {
      activate(view.id);
      applyView(view);
    },
    clear: () => {
      activate(null);
      latest.current.reset();
    },
    revert: () => active && applyView(active),
    create: async (name, shared, includeCollapsed) => {
      const v = await api.createView(o.sheetId, { name, shared, state: snapshot(includeCollapsed) });
      upsert(v);
      activate(v.id);
    },
    update: async () => {
      if (!active) return;
      upsert(await api.updateView(o.sheetId, active.id, { state: snapshot(active.state.collapsedRowIds !== null) }));
    },
    rename: async (view, name) => upsert(await api.updateView(o.sheetId, view.id, { name })),
    remove: async (view) => {
      await api.deleteView(o.sheetId, view.id);
      setViews((list) => list.filter((x) => x.id !== view.id));
      if (defaultViewId === view.id) setDefaultViewId(null);
      if (activeId === view.id) activate(null);
    },
    setDefault: async (viewId) => setDefaultViewId((await api.setDefaultView(o.sheetId, viewId)).defaultViewId),
    linkFor: (view) => `${window.location.origin}/sheets/${encodeURIComponent(o.sheetId)}?view=${encodeURIComponent(view.id)}`,
  };
}
