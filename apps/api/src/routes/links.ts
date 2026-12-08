import type { FastifyInstance } from 'fastify';
import { atLeast, isCalculatedType, normalizeLink } from '@gridworks/shared';
import type { AppContext } from '../context.js';
import { badRequest, notFound } from '../errors.js';
import { requireSheet } from '../services/access.js';
import { writeAudit } from '../services/audit.js';
import { lockedColumnError, lockedError } from '../services/cells.js';
import { loadColumns } from '../services/sheetData.js';
import { body, currentUser, nowIso, params, requireString } from './util.js';

export function linkRoutes(app: FastifyInstance, ctx: AppContext) {
  const { db } = ctx;

  /** Set or clear the hyperlink on one cell. The cell's text is left alone. */
  app.put('/api/sheets/:sheetId/links', async (req) => {
    const user = currentUser(req);
    const { sheetId } = params<{ sheetId: string }>(req);
    const { role } = await requireSheet(db, user, sheetId, 'editCells');
    const b = body<{ rowId: string; columnId: string; url: string | null }>(req);
    const rowId = requireString(b.rowId, 'rowId', 100);
    const columnId = requireString(b.columnId, 'columnId', 100);
    const admin = atLeast(role, 'admin');
    let url: string | null = null;
    if (b.url !== null && b.url !== undefined && b.url !== '') {
      const r = normalizeLink(b.url);
      if (!r.ok) throw badRequest(r.error);
      url = r.url;
    }
    return db.tx(async (q) => {
      const row = (await q.query<{ locked: unknown }>('SELECT locked FROM sheet_rows WHERE id = $1 AND sheet_id = $2', [rowId, sheetId]))[0];
      if (!row) throw notFound('Row not found');
      if (row.locked && !admin) throw lockedError();
      const col = (await loadColumns(q, sheetId)).find((c) => c.id === columnId);
      if (!col) throw notFound('Column not found');
      if (isCalculatedType(col.type)) throw badRequest(`"${col.name}" is a formula or system column and cannot hold a link.`);
      if (col.options.locked && !admin) throw lockedColumnError(col.name);
      const old = (await q.query<{ url: string }>('SELECT url FROM cell_links WHERE row_id = $1 AND column_id = $2', [rowId, columnId]))[0]?.url ?? null;
      if (url === null) await q.query('DELETE FROM cell_links WHERE row_id = $1 AND column_id = $2', [rowId, columnId]);
      else {
        await q.query(
          `INSERT INTO cell_links (sheet_id, row_id, column_id, url, updated_by, updated_at) VALUES ($1, $2, $3, $4, $5, $6)
           ON CONFLICT (row_id, column_id) DO UPDATE SET url = EXCLUDED.url, updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at`,
          [sheetId, rowId, columnId, url, user.email, nowIso()],
        );
      }
      if (old !== url) await writeAudit(q, [{ sheetId, rowId, columnId, action: 'cell.link', oldValue: old, newValue: url, userEmail: user.email }]);
      return { rowId, columnId, url };
    });
  });
}
