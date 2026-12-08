import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { AutomationRule, CopyResult, SheetPayload, TemplateItem, TrashItem, Workspace } from '@gridworks/shared';
import { purgeExpired } from '../services/trash.js';
import { ALEX, CASEY, JON, PAT, SAM, rowNamed, setup, type TestEnv } from './helpers.js';

const idle = { match: 'all', conditions: [] };

describe('API sheet lifecycle: recycle bin, copy, move, templates', () => {
  let env: TestEnv;
  const sheetOf = async (as: string, id: string) => (await env.as(as).get(`/api/sheets/${id}`)).json<SheetPayload>();
  const workspaces = async (as: string) => (await env.as(as).get('/api/workspaces')).json<Workspace[]>();
  const trash = async (as: string) => (await env.as(as).get('/api/trash')).json<{ items: TrashItem[]; retentionDays: number }>();
  const newSheet = async (as: string, name: string) => (await env.as(as).post(`/api/workspaces/${env.workspaceId}/sheets`, { name })).json<{ id: string }>().id;

  before(async () => {
    env = await setup();
  });
  after(() => env.close());

  describe('recycle bin', () => {
    it('deleting a sheet hides it from everyone, and the owner finds it in the bin', async () => {
      const id = await newSheet(JON, 'Disposable');
      assert.equal((await env.as(JON).del(`/api/sheets/${id}`)).statusCode, 204);
      for (const who of [JON, SAM, PAT]) assert.equal((await env.as(who).get(`/api/sheets/${id}`)).statusCode, 404, who);
      assert.ok(!(await workspaces(JON))[0].sheets.some((s) => s.id === id));
      const items = (await trash(JON)).items;
      const item = items.find((i) => i.id === id)!;
      assert.equal(item.kind, 'sheet');
      assert.equal(item.deletedBy, JON);
      assert.equal(item.workspaceDeleted, false);
      assert.ok(Date.parse(item.purgeAt) > Date.now() + 29 * 86_400_000);
    });

    it('only people who deleted or own it can see it in the bin', async () => {
      const id = await newSheet(SAM, 'Sam sheet');
      await env.as(SAM).del(`/api/sheets/${id}`);
      assert.ok((await trash(SAM)).items.some((i) => i.id === id), 'who deleted it');
      assert.ok(!(await trash(CASEY)).items.some((i) => i.id === id), 'strangers do not see it');
      assert.equal((await env.as(CASEY).post(`/api/trash/sheet/${id}/restore`, {})).statusCode, 404);
      assert.equal((await env.as(CASEY).del(`/api/trash/sheet/${id}`)).statusCode, 404);
    });

    it('restoring brings back every row, column and share exactly as they were', async () => {
      const before = await sheetOf(JON, env.scheduleId);
      assert.equal((await env.as(JON).del(`/api/sheets/${env.scheduleId}`)).statusCode, 204);
      assert.equal((await env.as(ALEX).get(`/api/sheets/${env.scheduleId}`)).statusCode, 404, 'external editor loses access while it is in the bin');
      const r = await env.as(JON).post(`/api/trash/sheet/${env.scheduleId}/restore`, {});
      assert.equal(r.statusCode, 200, r.body);
      const after = await sheetOf(JON, env.scheduleId);
      assert.equal(after.rows.length, before.rows.length);
      assert.deepEqual(after.columns.map((c) => c.id), before.columns.map((c) => c.id));
      assert.deepEqual(after.rows.map((x) => x.values), before.rows.map((x) => x.values));
      assert.equal((await env.as(ALEX).get(`/api/sheets/${env.scheduleId}`)).statusCode, 200, 'shares survive');
      assert.ok(!(await trash(JON)).items.some((i) => i.id === env.scheduleId));
    });

    it('emailed and public links of a trashed sheet stop working, and work again after restore', async () => {
      const sheet = await sheetOf(JON, env.scheduleId);
      const rowId = rowNamed(sheet, 'Clinical equipment planning').id;
      const made = await env.as(SAM).post(`/api/sheets/${env.scheduleId}/rows/${rowId}/update-requests`, { email: 'vendor@x.example' });
      const token = made.json().link.split('/u/')[1];
      assert.equal((await env.as(null).get(`/api/public/update-requests/${token}`)).statusCode, 200);
      await env.as(JON).del(`/api/sheets/${env.scheduleId}`);
      assert.equal((await env.as(null).get(`/api/public/update-requests/${token}`)).statusCode, 410);
      await env.as(JON).post(`/api/trash/sheet/${env.scheduleId}/restore`, {});
      assert.equal((await env.as(null).get(`/api/public/update-requests/${token}`)).statusCode, 200);
    });

    it('deleting a workspace hides its sheets; restoring the sheet alone needs another workspace', async () => {
      const ws = (await env.as(JON).post('/api/workspaces', { name: 'Project X' })).json<{ id: string }>().id;
      const s = (await env.as(JON).post(`/api/workspaces/${ws}/sheets`, { name: 'Inside X' })).json<{ id: string }>().id;
      assert.equal((await env.as(JON).del(`/api/workspaces/${ws}`)).statusCode, 204);
      assert.equal((await env.as(JON).get(`/api/sheets/${s}`)).statusCode, 404);
      assert.ok(!(await workspaces(JON)).some((w) => w.id === ws));
      assert.equal((await env.as(JON).del(`/api/sheets/${s}`)).statusCode, 404, 'cannot delete what is already gone');
      const items = (await trash(JON)).items;
      assert.ok(items.some((i) => i.kind === 'workspace' && i.id === ws));
      assert.equal((await env.as(JON).post(`/api/trash/workspace/${ws}/restore`, {})).statusCode, 200);
      assert.equal((await env.as(JON).get(`/api/sheets/${s}`)).statusCode, 200, 'sheets come back with their workspace');
    });

    it('a sheet trashed on its own inside a trashed workspace restores into another workspace', async () => {
      const ws = (await env.as(JON).post('/api/workspaces', { name: 'Project Y' })).json<{ id: string }>().id;
      const s = (await env.as(JON).post(`/api/workspaces/${ws}/sheets`, { name: 'Y sheet' })).json<{ id: string }>().id;
      await env.as(JON).del(`/api/sheets/${s}`);
      await env.as(JON).del(`/api/workspaces/${ws}`);
      const item = (await trash(JON)).items.find((i) => i.id === s)!;
      assert.equal(item.workspaceDeleted, true);
      assert.equal((await env.as(JON).post(`/api/trash/sheet/${s}/restore`, {})).statusCode, 409);
      const r = await env.as(JON).post(`/api/trash/sheet/${s}/restore`, { workspaceId: env.workspaceId });
      assert.equal(r.statusCode, 200, r.body);
      assert.equal((await sheetOf(JON, s)).sheet.workspaceId, env.workspaceId);
    });

    it('permanent delete removes rows and files; expiry does it automatically', async () => {
      const id = await newSheet(JON, 'Forever');
      const sheet = await sheetOf(JON, id);
      const row = sheet.rows[0].id;
      const up = await env.as(JON).post(`/api/sheets/${id}/rows/${row}/attachments?fileName=a.txt&contentType=text/plain`, Buffer.from('hello'), { 'content-type': 'application/octet-stream' });
      assert.equal(up.statusCode, 201, up.body);
      const [{ storage_key }] = await env.ctx.db.query<{ storage_key: string }>('SELECT storage_key FROM attachments WHERE sheet_id = $1', [id]);
      await env.as(JON).del(`/api/sheets/${id}`);
      const kept = await env.ctx.storage.get(storage_key);
      kept.destroy();
      assert.ok(kept, 'the file is kept while the sheet is in the bin');
      assert.equal((await env.as(JON).del(`/api/trash/sheet/${id}`)).statusCode, 204);
      assert.equal((await env.ctx.db.query('SELECT 1 FROM sheets WHERE id = $1', [id])).length, 0);
      await assert.rejects(env.ctx.storage.get(storage_key));

      const old = await newSheet(JON, 'Expires');
      await env.as(JON).del(`/api/sheets/${old}`);
      assert.equal(await purgeExpired({ db: env.ctx.db, storage: env.ctx.storage, retentionDays: 30 }), 0, 'recent items stay');
      await env.ctx.db.query(`UPDATE sheets SET deleted_at = now() - interval '31 days' WHERE id = $1`, [old]);
      assert.equal(await purgeExpired({ db: env.ctx.db, storage: env.ctx.storage, retentionDays: 30 }), 1);
      assert.equal((await env.ctx.db.query('SELECT 1 FROM sheets WHERE id = $1', [old])).length, 0);
    });

    it('the bin is audited', async () => {
      const id = await newSheet(JON, 'Audited');
      await env.as(JON).del(`/api/sheets/${id}`);
      await env.as(JON).post(`/api/trash/sheet/${id}/restore`, {});
      const actions = (await env.ctx.db.query<{ action: string }>('SELECT action FROM audit_log WHERE sheet_id = $1 ORDER BY created_at, id', [id])).map((r) => r.action);
      assert.ok(actions.includes('sheet.trash') && actions.includes('sheet.restore'), actions.join());
    });

    it('rejects an unknown kind', async () => {
      assert.equal((await env.as(JON).post('/api/trash/bogus/abc/restore', {})).statusCode, 400);
    });
  });

  describe('copy a sheet', () => {
    let source: SheetPayload;
    let autoRule: AutomationRule;
    before(async () => {
      const post = await env.as(JON).post(`/api/sheets/${env.scheduleId}/automations`, {
        name: 'Lock new rows',
        enabled: true,
        definition: { trigger: { type: 'row_added', when: idle }, conditions: idle, actions: [{ type: 'lock_row' }] },
      });
      assert.equal(post.statusCode, 201, post.body);
      autoRule = post.json();
      source = await sheetOf(JON, env.scheduleId);
    });

    it('copies columns, rows, hierarchy and values, and names it "Copy of …"', async () => {
      const r = await env.as(JON).post(`/api/sheets/${env.scheduleId}/copy`, {});
      assert.equal(r.statusCode, 201, r.body);
      const copy = r.json<CopyResult>();
      assert.equal(copy.name, 'Copy of DEC Project Schedule');
      const c = await sheetOf(JON, copy.id);
      assert.equal(c.rows.length, source.rows.length);
      assert.deepEqual(c.columns.map((x) => x.name), source.columns.map((x) => x.name));
      assert.deepEqual(c.rows.map((x) => x.depth), source.rows.map((x) => x.depth), 'hierarchy preserved');
      const newIdOf = new Map(source.columns.map((sc) => [sc.id, c.columns.find((cc) => cc.name === sc.name)!.id]));
      assert.deepEqual(
        c.rows.map((x) => x.values),
        source.rows.map((x) => Object.fromEntries(Object.entries(x.values).map(([k, v]) => [newIdOf.get(k)!, v]))),
        'values identical under the new column ids',
      );
      const ids = new Set(source.columns.map((x) => x.id));
      assert.ok(c.columns.every((x) => !ids.has(x.id)), 'columns have their own ids');
      assert.equal(c.sheet.createdBy, JON);
    });

    it('a second copy gets "(2)"; the original is untouched by edits to the copy', async () => {
      const again = (await env.as(JON).post(`/api/sheets/${env.scheduleId}/copy`, {})).json<CopyResult>();
      assert.equal(again.name, 'Copy of DEC Project Schedule (2)');
      const c = await sheetOf(JON, again.id);
      const notes = c.columns.find((x) => x.name === 'Notes')!.id;
      const row = rowNamed(c, 'Client DD review');
      assert.equal((await env.as(JON).patch(`/api/sheets/${again.id}/rows/${row.id}`, { cells: { [notes]: 'only in the copy' } })).statusCode, 200);
      const orig = await sheetOf(JON, env.scheduleId);
      assert.notEqual(rowNamed(orig, 'Client DD review').values[orig.columns.find((x) => x.name === 'Notes')!.id], 'only in the copy');
    });

    it('formulas still work in the copy and column-formula references stay by name', async () => {
      const copy = (await env.as(JON).post(`/api/sheets/${env.scheduleId}/copy`, { name: 'Formula check' })).json<CopyResult>();
      const c = await sheetOf(JON, copy.id);
      const total = c.columns.find((x) => x.name === 'Total Cost')!.id;
      const orig = await sheetOf(JON, env.scheduleId);
      const origTotal = orig.columns.find((x) => x.name === 'Total Cost')!.id;
      assert.deepEqual(c.rows.map((r) => r.values[total]), orig.rows.map((r) => r.values[origTotal]));
    });

    it('does not copy sharing: only the person who copied owns it', async () => {
      const copy = (await env.as(SAM).post(`/api/sheets/${env.scheduleId}/copy`, { name: 'Sam copy' })).json<CopyResult>();
      assert.equal((await env.as(ALEX).get(`/api/sheets/${copy.id}`)).statusCode, 404, 'the outside editor of the original has no access to the copy');
      const shares = (await env.as(SAM).get(`/api/sheets/${copy.id}/shares`)).json<{ email: string; role: string; inherited: boolean }[]>();
      assert.ok(shares.some((s) => s.email === SAM && s.role === 'owner'));
      assert.ok(!shares.some((s) => s.email === ALEX));
    });

    it('automations arrive switched off and are remapped to the copy’s columns', async () => {
      const copy = (await env.as(JON).post(`/api/sheets/${env.scheduleId}/copy`, { name: 'With rules' })).json<CopyResult>();
      const rules = (await env.as(JON).get(`/api/sheets/${copy.id}/automations`)).json<AutomationRule[]>();
      assert.equal(rules.length, 1);
      assert.equal(rules[0].name, autoRule.name);
      assert.equal(rules[0].enabled, false);
      const none = (await env.as(JON).post(`/api/sheets/${env.scheduleId}/copy`, { name: 'No rules', include: { automations: false } })).json<CopyResult>();
      assert.equal((await env.as(JON).get(`/api/sheets/${none.id}/automations`)).json().length, 0);
    });

    it('without data you get the structure only, with summary fields and settings', async () => {
      const copy = (await env.as(JON).post(`/api/sheets/${env.scheduleId}/copy`, { name: 'Empty', include: { data: false } })).json<CopyResult>();
      const c = await sheetOf(JON, copy.id);
      assert.equal(c.rows.length, 0);
      assert.equal(c.columns.length, source.columns.length);
      assert.equal(c.summaryFields.length, source.summaryFields.length);
      assert.equal(c.sheet.settings.schedule === undefined, source.sheet.settings.schedule === undefined);
    });

    it('cell formats, links, locks, comments and attachments come along when asked', async () => {
      const row = rowNamed(source, 'Geotechnical investigation');
      const notes = source.columns.find((x) => x.name === 'Notes')!.id;
      assert.equal((await env.as(JON).patch(`/api/sheets/${env.scheduleId}/rows/${row.id}`, { cells: { [notes]: 'see spec' } })).statusCode, 200);
      assert.equal((await env.app.inject({ method: 'PUT', url: `/api/sheets/${env.scheduleId}/links`, headers: { 'x-dev-user': JON }, payload: { rowId: row.id, columnId: notes, url: 'https://example.com/spec' } as never })).statusCode, 200);
      assert.equal((await env.as(JON).post(`/api/sheets/${env.scheduleId}/formats`, { cells: [{ rowId: row.id, columnId: notes }], style: { bold: true } })).statusCode, 200);
      assert.equal((await env.as(JON).post(`/api/sheets/${env.scheduleId}/rows/${row.id}/comments`, { body: 'check this' })).statusCode, 201);
      const up = await env.as(JON).post(`/api/sheets/${env.scheduleId}/rows/${row.id}/attachments?fileName=spec.txt&contentType=text/plain`, Buffer.from('spec text'), { 'content-type': 'application/octet-stream' });
      assert.equal(up.statusCode, 201, up.body);

      const plain = (await env.as(JON).post(`/api/sheets/${env.scheduleId}/copy`, { name: 'Plain copy' })).json<CopyResult>();
      const rich = (await env.as(JON).post(`/api/sheets/${env.scheduleId}/copy`, { name: 'Rich copy', include: { comments: true, attachments: true } })).json<CopyResult>();
      for (const id of [plain.id, rich.id]) {
        const c = await sheetOf(JON, id);
        const r = rowNamed(c, 'Geotechnical investigation');
        const n = c.columns.find((x) => x.name === 'Notes')!.id;
        assert.equal(c.cellLinks[r.id][n], 'https://example.com/spec', 'links copied');
        assert.equal((c.cellFormats[r.id]?.[n] as { bold?: boolean })?.bold, true, 'formats copied');
      }
      const richSheet = await sheetOf(JON, rich.id);
      const rr = rowNamed(richSheet, 'Geotechnical investigation');
      const origRow = rowNamed(await sheetOf(JON, env.scheduleId), 'Geotechnical investigation');
      assert.ok(origRow.commentCount >= 1 && origRow.attachmentCount === 1);
      assert.equal(rr.commentCount, origRow.commentCount, 'comments copied');
      assert.equal(rr.attachmentCount, origRow.attachmentCount, 'attachments copied');
      const [att] = (await env.as(JON).get(`/api/sheets/${rich.id}/rows/${rr.id}/attachments`)).json<{ id: string }[]>();
      assert.equal((await env.as(JON).get(`/api/sheets/${rich.id}/attachments/${att.id}/download`)).rawPayload.toString(), 'spec text');
      const plainSheet = await sheetOf(JON, plain.id);
      assert.equal(rowNamed(plainSheet, 'Geotechnical investigation').commentCount, 0, 'not copied unless asked');
      assert.equal(rowNamed(plainSheet, 'Geotechnical investigation').attachmentCount, 0);
    });

    it('auto-numbers keep their numbers in the copy', async () => {
      const col = (await env.as(JON).post(`/api/sheets/${env.scheduleId}/columns`, { name: 'Ref', type: 'autoNumber', options: { autoNumber: { prefix: 'R-', digits: 3 } } })).json<{ column: { id: string } }>().column.id;
      const orig = await sheetOf(JON, env.scheduleId);
      const copy = (await env.as(JON).post(`/api/sheets/${env.scheduleId}/copy`, { name: 'Numbered' })).json<CopyResult>();
      const c = await sheetOf(JON, copy.id);
      const cref = c.columns.find((x) => x.name === 'Ref')!.id;
      assert.deepEqual(c.rows.map((r) => r.values[cref]), orig.rows.map((r) => r.values[col]));
    });

    it('needs permission on both ends: viewers cannot copy into a place they cannot create', async () => {
      assert.equal((await env.as(CASEY).post(`/api/sheets/${env.scheduleId}/copy`, {})).statusCode, 404, 'no access to the workspace it would land in');
      assert.equal((await env.as(ALEX).post(`/api/sheets/${env.scheduleId}/copy`, {})).statusCode, 404);
      assert.equal((await env.as('stranger@x.example').post(`/api/sheets/${env.scheduleId}/copy`, {})).statusCode, 404);
      assert.equal((await env.as(JON).post(`/api/sheets/${env.scheduleId}/copy`, { include: { bogus: true } })).statusCode, 400);
      assert.equal((await env.as(JON).post(`/api/sheets/${env.scheduleId}/copy`, { workspaceId: 'nope' })).statusCode, 404);
    });
  });

  describe('copy a workspace', () => {
    it('copies every sheet, points cross-sheet references at the copies, and leaves the original alone', async () => {
      const schedule = await sheetOf(JON, env.scheduleId);
      const cost = schedule.columns.find((c) => c.name === 'Cost')!;
      const ref = await env.as(JON).post(`/api/sheets/${env.trackerId}/xrefs`, { name: 'Sched cost', sourceSheetId: env.scheduleId, columnIds: [cost.id] });
      assert.equal(ref.statusCode, 201, ref.body);

      const r = await env.as(JON).post(`/api/workspaces/${env.workspaceId}/copy`, { name: 'Project copy' });
      assert.equal(r.statusCode, 201, r.body);
      const copy = r.json<CopyResult>();
      assert.equal(copy.name, 'Project copy');
      assert.equal(copy.skippedCount, 0);
      const ws = (await workspaces(JON)).find((w) => w.id === copy.id)!;
      assert.equal(ws.role, 'owner');
      for (const n of ['DEC Project Schedule', 'RFI & Issue Tracker']) assert.ok(ws.sheets.some((s) => s.name === n), n);
      const originalIds = new Set((await workspaces(JON)).find((w) => w.id === env.workspaceId)!.sheets.map((s) => s.id));
      assert.ok(ws.sheets.every((s) => !originalIds.has(s.id)), 'the copies have their own ids');

      const newSchedule = ws.sheets.find((s) => s.name === 'DEC Project Schedule')!.id;
      const newTracker = ws.sheets.find((s) => s.name === 'RFI & Issue Tracker')!.id;
      const xr = (await env.as(JON).get(`/api/sheets/${newTracker}/xrefs`)).json<{ xrefs: { name: string; sourceSheetId: string; sourceColumnIds: string[] }[] }>().xrefs.find((x) => x.name === 'Sched cost')!;
      assert.equal(xr.sourceSheetId, newSchedule, 'points at the copied sheet, not the original');
      const nc = (await sheetOf(JON, newSchedule)).columns.find((c) => c.name === 'Cost')!.id;
      assert.deepEqual(xr.sourceColumnIds, [nc]);
    });

    it('a person with only a share on one sheet cannot copy the whole workspace', async () => {
      const ws = (await env.as(JON).post('/api/workspaces', { name: 'Mixed' })).json<{ id: string }>().id;
      const only = (await env.as(JON).post(`/api/workspaces/${ws}/sheets`, { name: 'Shared one' })).json<{ id: string }>().id;
      await env.as(JON).post(`/api/workspaces/${ws}/sheets`, { name: 'Not shared' });
      const share = await env.as(JON).post(`/api/sheets/${only}/shares`, { email: SAM, role: 'editor', expiresInDays: null });
      assert.equal(share.statusCode, 201, share.body);
      assert.equal((await env.as(SAM).get(`/api/sheets/${only}`)).statusCode, 200);
      assert.equal((await env.as(SAM).post(`/api/workspaces/${ws}/copy`, {})).statusCode, 404);
    });

    it('outside collaborators cannot copy a workspace', async () => {
      assert.equal((await env.as(ALEX).post(`/api/workspaces/${env.workspaceId}/copy`, {})).statusCode, 403);
    });
  });

  describe('move a sheet', () => {
    it('moves it to another workspace; needs admin on the sheet and create rights on the destination', async () => {
      const dest = (await env.as(JON).post('/api/workspaces', { name: 'Destination' })).json<{ id: string }>().id;
      const id = await newSheet(JON, 'Wanderer');
      assert.equal((await env.as(CASEY).post(`/api/sheets/${id}/move`, { workspaceId: dest })).statusCode, 404);
      assert.equal((await env.as(JON).post(`/api/sheets/${id}/move`, { workspaceId: 'nope' })).statusCode, 404);
      const r = await env.as(JON).post(`/api/sheets/${id}/move`, { workspaceId: dest });
      assert.equal(r.statusCode, 200, r.body);
      assert.equal((await sheetOf(JON, id)).sheet.workspaceId, dest);
      assert.ok((await workspaces(JON)).find((w) => w.id === dest)!.sheets.some((s) => s.id === id));
      assert.ok(!(await workspaces(JON)).find((w) => w.id === env.workspaceId)!.sheets.some((s) => s.id === id));
    });

    it('access follows the new workspace', async () => {
      const dest = (await env.as(JON).post('/api/workspaces', { name: 'Closed' })).json<{ id: string }>().id;
      const id = await newSheet(JON, 'Inherited');
      const before = await env.as(PAT).get(`/api/sheets/${id}`);
      assert.equal(before.statusCode, 200, 'workspace admin sees it where it is');
      await env.as(JON).post(`/api/sheets/${id}/move`, { workspaceId: dest });
      assert.equal((await env.as(PAT).get(`/api/sheets/${id}`)).statusCode, 404, 'and loses it when it moves to a workspace they are not in');
    });
  });

  describe('templates', () => {
    it('admins mark sheets and workspaces as templates; people who can open them find them', async () => {
      const r = await env.app.inject({ method: 'PUT', url: `/api/sheets/${env.trackerId}/template`, headers: { 'x-dev-user': SAM }, payload: { isTemplate: true } as never });
      assert.equal(r.statusCode, 403, 'editors cannot');
      const ok = await env.app.inject({ method: 'PUT', url: `/api/sheets/${env.trackerId}/template`, headers: { 'x-dev-user': JON }, payload: { isTemplate: true } as never });
      assert.equal(ok.statusCode, 200, ok.body);
      const ws = await env.app.inject({ method: 'PUT', url: `/api/workspaces/${env.workspaceId}/template`, headers: { 'x-dev-user': JON }, payload: { isTemplate: true } as never });
      assert.equal(ws.statusCode, 200, ws.body);
      const list = (await env.as(SAM).get('/api/templates')).json<TemplateItem[]>();
      assert.ok(list.some((t) => t.kind === 'sheet' && t.id === env.trackerId));
      assert.ok(list.some((t) => t.kind === 'workspace' && t.id === env.workspaceId));
      assert.deepEqual((await env.as('stranger@x.example').get('/api/templates')).json(), [], 'nobody sees templates they cannot open');
      const flagged = (await workspaces(JON)).find((w) => w.id === env.workspaceId)!;
      assert.equal(flagged.isTemplate, true);
      assert.equal(flagged.sheets.find((s) => s.id === env.trackerId)!.isTemplate, true);
    });

    it('a template is started from with the ordinary copy endpoints, and the copy is not itself a template', async () => {
      const copy = (await env.as(SAM).post(`/api/sheets/${env.trackerId}/copy`, { name: 'From template' })).json<CopyResult>();
      const ws = (await workspaces(SAM)).find((w) => w.id === copy.workspaceId)!;
      assert.equal(ws.sheets.find((s) => s.id === copy.id)!.isTemplate, false);
    });

    it('unmarking removes it from the list; the flag must be true or false', async () => {
      const off = await env.app.inject({ method: 'PUT', url: `/api/sheets/${env.trackerId}/template`, headers: { 'x-dev-user': JON }, payload: { isTemplate: false } as never });
      assert.equal(off.statusCode, 200);
      assert.ok(!(await env.as(JON).get('/api/templates')).json<TemplateItem[]>().some((t) => t.id === env.trackerId));
      const bad = await env.app.inject({ method: 'PUT', url: `/api/sheets/${env.trackerId}/template`, headers: { 'x-dev-user': JON }, payload: { isTemplate: 'yes' } as never });
      assert.equal(bad.statusCode, 400);
    });
  });
});
