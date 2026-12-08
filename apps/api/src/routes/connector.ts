import type { FastifyInstance, FastifyRequest } from 'fastify';
import { isCalculatedType, type Column, type Row, type SheetPayload, type Workspace } from '@gridworks/shared';
import type { AppContext } from '../context.js';
import { badRequest, notFound } from '../errors.js';
import { body, params, query } from './util.js';

/**
 * A friendlier face on the API for Power Automate and scripts: rows are keyed by column NAME instead of column id.
 * Every call is forwarded to the normal API as the same caller, so permissions, locking, formulas, history and
 * automations behave exactly as they do in the app.
 */
export function connectorRoutes(app: FastifyInstance, ctx: AppContext) {
  async function call<T>(req: FastifyRequest, method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: unknown): Promise<T> {
    const headers: Record<string, string> = {};
    for (const h of ['authorization', 'cookie', 'x-dev-user', 'x-gw-client']) {
      const v = req.headers[h];
      if (typeof v === 'string') headers[h] = v;
    }
    const res = await app.inject({ method, url, headers, payload: payload as never });
    if (res.statusCode >= 400) {
      const err = Object.assign(new Error((res.json() as { error?: string }).error ?? 'Request failed'), { statusCode: res.statusCode });
      throw err;
    }
    return (res.body ? res.json() : undefined) as T;
  }

  /** Column names must be unique to be usable as keys; repeat names get " (2)", " (3)". */
  const keys = (columns: Column[]) => {
    const seen = new Map<string, number>();
    const byKey = new Map<string, Column>();
    for (const c of columns) {
      const n = (seen.get(c.name) ?? 0) + 1;
      seen.set(c.name, n);
      byKey.set(n === 1 ? c.name : `${c.name} (${n})`, c);
    }
    return byKey;
  };

  const flatten = (payload: { columns: Column[] }, rows: Row[], numbers: Map<string, number>) => {
    const byKey = keys(payload.columns);
    return rows.map((r) => ({
      rowId: r.id,
      rowNumber: numbers.get(r.id) ?? null,
      parentRowId: r.parentId,
      modifiedAt: r.updatedAt,
      cells: Object.fromEntries([...byKey].map(([k, c]) => [k, r.values[c.id] ?? null])),
    }));
  };

  /** Turn { "Task Name": "x" } into { <columnId>: "x" }, refusing names that do not exist or cannot be typed into. */
  const toIds = (columns: Column[], cells: unknown): Record<string, unknown> => {
    if (!cells || typeof cells !== 'object' || Array.isArray(cells)) throw badRequest('cells must be an object of column name to value.');
    const byKey = keys(columns);
    const out: Record<string, unknown> = {};
    for (const [name, v] of Object.entries(cells as Record<string, unknown>)) {
      const col = byKey.get(name);
      if (!col) throw badRequest(`This sheet has no column named "${name}". Columns: ${[...byKey.keys()].join(', ')}.`);
      if (isCalculatedType(col.type)) throw badRequest(`"${name}" is calculated and cannot be set.`);
      out[col.id] = v;
    }
    return out;
  };

  const payloadOf = (req: FastifyRequest, sheetId: string) => call<SheetPayload>(req, 'GET', `/api/sheets/${encodeURIComponent(sheetId)}`);
  const numbering = (rows: Row[]) => new Map(rows.map((r, i) => [r.id, i + 1]));

  app.get('/api/connector/sheets', async (req) => {
    const workspaces = await call<Workspace[]>(req, 'GET', '/api/workspaces');
    return workspaces.flatMap((w) => w.sheets.map((s) => ({ id: s.id, name: s.name, workspaceId: w.id, workspaceName: w.name })));
  });

  app.get('/api/connector/sheets/:sheetId/columns', async (req) => {
    const p = await payloadOf(req, params<{ sheetId: string }>(req).sheetId);
    return [...keys(p.columns)].map(([key, c]) => ({ id: c.id, name: key, type: c.type, isPrimary: c.isPrimary, readOnly: isCalculatedType(c.type), choices: c.options.choices ?? null }));
  });

  app.get('/api/connector/sheets/:sheetId/rows', async (req) => {
    const { sheetId } = params<{ sheetId: string }>(req);
    const q = query<{ modifiedSince?: string; limit?: string; offset?: string }>(req);
    const limit = Math.min(1000, Math.max(1, Number(q.limit) || 200));
    const offset = Math.max(0, Number(q.offset) || 0);
    let since = 0;
    if (q.modifiedSince) {
      since = Date.parse(q.modifiedSince);
      if (!Number.isFinite(since)) throw badRequest('modifiedSince must be a date and time, e.g. 2026-01-31T09:00:00Z.');
    }
    const p = await payloadOf(req, sheetId);
    const numbers = numbering(p.rows);
    const matching = since ? p.rows.filter((r) => Date.parse(r.updatedAt) > since) : p.rows;
    return { total: matching.length, offset, rows: flatten(p, matching.slice(offset, offset + limit), numbers) };
  });

  app.get('/api/connector/sheets/:sheetId/rows/:rowId', async (req) => {
    const { sheetId, rowId } = params<{ sheetId: string; rowId: string }>(req);
    const p = await payloadOf(req, sheetId);
    const row = p.rows.find((r) => r.id === rowId);
    if (!row) throw notFound('Row not found');
    return flatten(p, [row], numbering(p.rows))[0];
  });

  app.post('/api/connector/sheets/:sheetId/rows', async (req, reply) => {
    const { sheetId } = params<{ sheetId: string }>(req);
    const b = body<{ cells: unknown; position: string; anchorRowId: string }>(req);
    const before = await payloadOf(req, sheetId);
    const cells = toIds(before.columns, b.cells ?? {});
    const r = await call<{ rows: Row[]; createdRowIds: string[] }>(req, 'POST', `/api/sheets/${encodeURIComponent(sheetId)}/cells/bulk`, {
      newRows: [{ cells, position: b.position ?? 'bottom', ...(b.anchorRowId ? { anchorRowId: b.anchorRowId } : {}) }],
    });
    const row = r.rows.find((x) => x.id === r.createdRowIds[0]);
    if (!row) throw notFound('The new row could not be read back.');
    return reply.code(201).send(flatten(before, [row], numbering(r.rows))[0]);
  });

  app.patch('/api/connector/sheets/:sheetId/rows/:rowId', async (req) => {
    const { sheetId, rowId } = params<{ sheetId: string; rowId: string }>(req);
    const b = body<{ cells: unknown }>(req);
    const before = await payloadOf(req, sheetId);
    if (!before.rows.some((r) => r.id === rowId)) throw notFound('Row not found');
    await call(req, 'PATCH', `/api/sheets/${encodeURIComponent(sheetId)}/rows/${encodeURIComponent(rowId)}`, { cells: toIds(before.columns, b.cells) });
    const after = await payloadOf(req, sheetId);
    return flatten(after, [after.rows.find((r) => r.id === rowId)!], numbering(after.rows))[0];
  });

  app.delete('/api/connector/sheets/:sheetId/rows/:rowId', async (req, reply) => {
    const { sheetId, rowId } = params<{ sheetId: string; rowId: string }>(req);
    await call(req, 'DELETE', `/api/sheets/${encodeURIComponent(sheetId)}/rows/${encodeURIComponent(rowId)}`);
    return reply.code(204).send();
  });

  /** Swagger 2.0 description that Power Automate / Logic Apps can import as a custom connector. Public: it describes, it does not expose. */
  app.get('/api/public/connector/swagger.json', async (_req, reply) => {
    const base = new URL(ctx.cfg.publicBaseUrl);
    const sheetId = { name: 'sheetId', in: 'path', required: true, type: 'string', 'x-ms-summary': 'Sheet', 'x-ms-dynamic-values': { operationId: 'ListSheets', 'value-path': 'id', 'value-title': 'name' } };
    const rowId = { name: 'rowId', in: 'path', required: true, type: 'string', 'x-ms-summary': 'Row ID' };
    const cellsBody = (summary: string) => ({ name: 'body', in: 'body', required: true, schema: { type: 'object', properties: { cells: { type: 'object', 'x-ms-summary': summary, description: 'Column name to value, e.g. {"Task Name": "Pour slab"}', additionalProperties: true } }, required: ['cells'] } });
    const row = { type: 'object', properties: { rowId: { type: 'string' }, rowNumber: { type: 'integer' }, parentRowId: { type: 'string' }, modifiedAt: { type: 'string', format: 'date-time' }, cells: { type: 'object', additionalProperties: true } } };
    reply.header('cache-control', 'public, max-age=300');
    return {
      swagger: '2.0',
      info: { title: 'GridWorks', description: 'Read and change GridWorks sheets, and react to changes, from Power Automate.', version: '1.0' },
      host: base.host,
      basePath: '/',
      schemes: [base.protocol.replace(':', '')],
      consumes: ['application/json'],
      produces: ['application/json'],
      securityDefinitions: { api_key: { type: 'apiKey', in: 'header', name: 'Authorization', description: 'Type "Bearer " followed by a personal API token from API access in GridWorks.' } },
      security: [{ api_key: [] }],
      paths: {
        '/api/connector/sheets': { get: { operationId: 'ListSheets', summary: 'List sheets', 'x-ms-visibility': 'important', responses: { 200: { description: 'OK', schema: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, name: { type: 'string' }, workspaceName: { type: 'string' } } } } } } } },
        '/api/connector/sheets/{sheetId}/columns': { get: { operationId: 'ListColumns', summary: 'List columns', parameters: [sheetId], responses: { 200: { description: 'OK', schema: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, name: { type: 'string' }, type: { type: 'string' }, readOnly: { type: 'boolean' } } } } } } } },
        '/api/connector/sheets/{sheetId}/rows': {
          get: {
            operationId: 'ListRows',
            summary: 'List rows',
            description: 'Rows keyed by column name. Use Modified since to get only recent changes.',
            parameters: [sheetId, { name: 'modifiedSince', in: 'query', required: false, type: 'string', format: 'date-time', 'x-ms-summary': 'Modified since' }, { name: 'limit', in: 'query', required: false, type: 'integer', default: 200 }, { name: 'offset', in: 'query', required: false, type: 'integer', default: 0 }],
            responses: { 200: { description: 'OK', schema: { type: 'object', properties: { total: { type: 'integer' }, offset: { type: 'integer' }, rows: { type: 'array', items: row } } } } },
          },
          post: { operationId: 'AddRow', summary: 'Add a row', parameters: [sheetId, cellsBody('Cell values')], responses: { 201: { description: 'Created', schema: row } } },
        },
        '/api/connector/sheets/{sheetId}/rows/{rowId}': {
          get: { operationId: 'GetRow', summary: 'Get a row', parameters: [sheetId, rowId], responses: { 200: { description: 'OK', schema: row } } },
          patch: { operationId: 'UpdateRow', summary: 'Update a row', parameters: [sheetId, rowId, cellsBody('Cell values to change')], responses: { 200: { description: 'OK', schema: row } } },
          delete: { operationId: 'DeleteRow', summary: 'Delete a row', parameters: [sheetId, rowId], responses: { 204: { description: 'Deleted' } } },
        },
        '/api/webhooks': {
          post: {
            operationId: 'WatchSheet',
            summary: 'When a sheet changes',
            description: 'Runs when rows, cells, comments or attachments on the sheet change. The payload lists what changed and who changed it; use List rows to read the values.',
            'x-ms-trigger': 'single',
            'x-ms-notification-content': { description: 'What changed', schema: { type: 'object', properties: { webhookId: { type: 'string' }, sheetId: { type: 'string' }, type: { type: 'string' }, events: { type: 'array', items: { type: 'object', properties: { objectType: { type: 'string' }, eventType: { type: 'string' }, action: { type: 'string' }, rowId: { type: 'string' }, columnId: { type: 'string' }, userEmail: { type: 'string' }, at: { type: 'string' } } } } } } },
            parameters: [{ name: 'body', in: 'body', required: true, schema: { type: 'object', required: ['sheetId', 'callbackUrl'], properties: { sheetId: { type: 'string', 'x-ms-summary': 'Sheet', 'x-ms-dynamic-values': { operationId: 'ListSheets', 'value-path': 'id', 'value-title': 'name' } }, callbackUrl: { type: 'string', 'x-ms-notification-url': true, 'x-ms-visibility': 'internal' } } } }],
            responses: { 201: { description: 'Subscribed' } },
          },
        },
      },
    };
  });
}
