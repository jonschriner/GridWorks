import { useSyncExternalStore } from 'react';
import type { BrowseKind } from '@gridworks/shared';
import { api } from './api';

/** The signed-in person's favorites, loaded once and shared by every star on the page. */
let favorites = new Set<string>();
let loaded = false;
let loading: Promise<void> | null = null;
const listeners = new Set<() => void>();
const key = (kind: BrowseKind, id: string) => `${kind}:${id}`;

const emit = () => {
  favorites = new Set(favorites);
  listeners.forEach((l) => l());
};

export function loadFavorites(force = false): Promise<void> {
  if (loaded && !force) return Promise.resolve();
  loading ??= api
    .favorites()
    .then((items) => {
      favorites = new Set(items.map((i) => key(i.kind, i.id)));
      loaded = true;
      emit();
    })
    .catch(() => undefined)
    .finally(() => {
      loading = null;
    });
  return loading;
}

/** Forget everything when someone else signs in (the dev switcher), so one person's stars never show for another. */
export function resetFavorites() {
  favorites = new Set();
  loaded = false;
  loading = null;
  emit();
}

export async function toggleFavorite(kind: BrowseKind, id: string): Promise<void> {
  const k = key(kind, id);
  const was = favorites.has(k);
  if (was) favorites.delete(k);
  else favorites.add(k);
  emit();
  try {
    if (was) await api.removeFavorite(kind, id);
    else await api.addFavorite(kind, id);
  } catch {
    if (was) favorites.add(k);
    else favorites.delete(k);
    emit();
  }
}

export function useIsFavorite(kind: BrowseKind, id: string): boolean {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      void loadFavorites();
      return () => listeners.delete(cb);
    },
    () => favorites.has(key(kind, id)),
  );
}
