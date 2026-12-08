import type { BrowseKind } from '@gridworks/shared';
import { toggleFavorite, useIsFavorite } from '../favorites';

/** A star that adds or removes an item from the person's favorites. */
export function FavoriteStar({ kind, id, name }: { kind: BrowseKind; id: string; name: string }) {
  const on = useIsFavorite(kind, id);
  return (
    <button
      type="button"
      className={`fav-star${on ? ' on' : ''}`}
      aria-pressed={on}
      aria-label={on ? `Remove ${name} from favorites` : `Add ${name} to favorites`}
      title={on ? 'Remove from favorites' : 'Add to favorites'}
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        void toggleFavorite(kind, id);
      }}
    >
      {on ? '★' : '☆'}
    </button>
  );
}
