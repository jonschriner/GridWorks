import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { BrowseItem, GroupDetail, HomeData, SearchResults, SheetPayload } from '@gridworks/shared';
import { ALEX, CASEY, JON, SAM, setup, type TestEnv } from './helpers.js';

const NEW = 'new.hire@hdrinc.com';

describe('API search, favorites, recents and shared with me', () => {
  let env: TestEnv;
  const find = async (as: string, q: string, extra = '') => (await env.as(as).get(`/api/search?q=${encodeURIComponent(q)}${extra}`)).json<SearchResults>();
  const names = (r: SearchResults) => r.items.map((i) => `${i.kind}:${i.name}`);
  const sheetOf = async (as: string, id: string) => (await env.as(as).get(`/api/sheets/${id}`)).json<SheetPayload>();

  /** A private workspace and sheet only JON can open, with one row of recognisable text. */
  const secretSheet = async (name: string, text: string) => {
    const ws = (await env.as(JON).post('/api/workspaces', { name: `${name} workspace` })).json<{ id: string }>().id;
    const id = (await env.as(JON).post(`/api/workspaces/${ws}/sheets`, { name })).json<{ id: string }>().id;
    const p = await sheetOf(JON, id);
    await env.as(JON).patch(`/api/sheets/${id}/rows/${p.rows[0].id}`, { cells: { [p.columns[0].id]: text } });
    return { ws, id, rowId: p.rows[0].id, col: p.columns[0].id };
  };

  before(async () => {
    env = await setup();
  });
  after(() => env.close());

  describe('search by name', () => {
    it('finds sheets and workspaces the person can open, best matches first, ignoring case', async () => {
      const r = await find(SAM, 'dec project');
      assert.ok(names(r).includes('sheet:DEC Project Schedule'));
      const starts = await find(SAM, 'rfi');
      assert.equal(starts.items[0].name, 'RFI & Issue Tracker');
      assert.ok(names(await find(SAM, 'DEMO')).some((n) => n.startsWith('workspace:')));
      assert.equal((await find(SAM, 'zzzzqq')).items.length, 0);
      assert.deepEqual(await find(SAM, ''), { query: '', items: [], rows: [], truncated: false });
    });

    it('never shows sheets the person cannot open', async () => {
      const s = await secretSheet('Hidden budget', 'quarterly forecast');
      assert.ok(names(await find(JON, 'hidden budget')).includes('sheet:Hidden budget'));
      assert.equal((await find(SAM, 'hidden budget')).items.length, 0);
      assert.equal((await find('stranger@x.example', 'hidden')).items.length, 0);
      assert.equal((await find(CASEY, 'hidden')).items.length, 0);
      assert.ok(s.id);
    });

    it('outside collaborators only find what was shared with them', async () => {
      const r = await find(CASEY, 'schedule');
      assert.ok(names(r).includes('sheet:DEC Project Schedule'));
      assert.ok(r.items.every((i) => i.kind === 'sheet' || i.kind === 'workspace'));
      assert.equal((await find(CASEY, 'rfi')).items.length, 0, 'the tracker is not shared with them');
    });

    it('sheets in the trash are not found', async () => {
      const s = await secretSheet('Gone soon', 'delete me later');
      const sheets = async () => (await find(JON, 'gone soon')).items.filter((i) => i.kind === 'sheet');
      assert.equal((await sheets()).length, 1);
      await env.as(JON).del(`/api/sheets/${s.id}`);
      assert.equal((await sheets()).length, 0);
      assert.equal((await find(JON, 'delete me later')).rows.length, 0, 'and neither are their rows');
    });

    it('percent and underscore are searched as ordinary characters, not wildcards', async () => {
      assert.equal((await find(JON, '%%%')).items.length, 0);
      assert.equal((await find(JON, '___')).rows.length, 0);
      assert.equal((await find(JON, '100%')).rows.length, 0);
    });

    it('rejects absurdly long searches', async () => {
      assert.equal((await env.as(JON).get(`/api/search?q=${'a'.repeat(300)}`)).statusCode, 400);
    });
  });

  describe('search inside sheets', () => {
    it('finds rows by their cell text, with the row, column and a snippet', async () => {
      const r = await find(SAM, 'clinical equipment');
      const hit = r.rows.find((x) => x.title === 'Clinical equipment planning')!;
      assert.ok(hit, JSON.stringify(r.rows));
      assert.equal(hit.sheetName, 'DEC Project Schedule');
      assert.equal(hit.columnName, 'Task Name');
      assert.match(hit.snippet.toLowerCase(), /clinical equipment/);
      assert.ok(hit.rowId);
      const other = await find(SAM, 'VENDOR LIST');
      assert.ok(other.rows.some((x) => x.columnName === 'Notes'), 'finds text in other columns too');
    });

    it('needs three characters, and can be turned off', async () => {
      assert.equal((await find(SAM, 'cl')).rows.length, 0);
      assert.equal((await find(SAM, 'clinical', '&rows=0')).rows.length, 0);
    });

    it('only searches sheets the person can open', async () => {
      const s = await secretSheet('Secret sheet', 'unobtainium-7731');
      assert.equal((await find(JON, 'unobtainium-7731')).rows.length, 1);
      assert.equal((await find(SAM, 'unobtainium-7731')).rows.length, 0);
      assert.equal((await find(CASEY, 'unobtainium-7731')).rows.length, 0);
      assert.equal((await find(ALEX, 'unobtainium-7731')).rows.length, 0);
      assert.ok(s.id);
    });

    it('does not match formulas, column ids or other people’s data by accident', async () => {
      const p = await sheetOf(JON, env.scheduleId);
      assert.equal((await find(JON, p.columns[0].id.slice(0, 12))).rows.length, 0, 'ids are not content');
      assert.equal((await find(JON, 'SUM(CHILDREN')).rows.length, 0, 'formula text is not content');
    });

    it('caps the number of rows and says when there are more', async () => {
      const s = await secretSheet('Many rows', 'bulkmatch 0');
      const newRows = Array.from({ length: 60 }, (_, i) => ({ cells: { [s.col]: `bulkmatch ${i + 1}` } }));
      assert.equal((await env.as(JON).post(`/api/sheets/${s.id}/cells/bulk`, { newRows })).statusCode, 200);
      const r = await find(JON, 'bulkmatch');
      assert.equal(r.rows.length, 50);
      assert.equal(r.truncated, true);
    });

    it('group members search what their group can open', async () => {
      const s = await secretSheet('Group sheet', 'groupcontent-4242');
      const g = (await env.as(JON).post('/api/groups', { name: 'Search group', members: [NEW] })).json<GroupDetail>();
      assert.equal((await find(NEW, 'groupcontent-4242')).rows.length, 0);
      await env.as(JON).post(`/api/workspaces/${s.ws}/group-shares`, { groupId: g.id, role: 'viewer' });
      assert.equal((await find(NEW, 'groupcontent-4242')).rows.length, 1);
      assert.ok(names(await find(NEW, 'group sheet')).includes('sheet:Group sheet'));
    });
  });

  describe('favorites', () => {
    it('star and unstar sheets and workspaces; the list is per person', async () => {
      const star = (as: string, kind: string, id: string) => env.app.inject({ method: 'PUT', url: `/api/favorites/${kind}/${id}`, headers: { 'x-dev-user': as } });
      assert.equal((await star(SAM, 'sheet', env.scheduleId)).statusCode, 200);
      assert.equal((await star(SAM, 'sheet', env.scheduleId)).statusCode, 200, 'starring twice is fine');
      assert.equal((await star(SAM, 'workspace', env.workspaceId)).statusCode, 200);
      const mine = (await env.as(SAM).get('/api/favorites')).json<BrowseItem[]>();
      assert.deepEqual(mine.map((i) => `${i.kind}:${i.id}`).sort(), [`sheet:${env.scheduleId}`, `workspace:${env.workspaceId}`].sort());
      assert.deepEqual((await env.as(JON).get('/api/favorites')).json(), []);
      assert.equal((await env.as(SAM).del(`/api/favorites/sheet/${env.scheduleId}`)).statusCode, 204);
      assert.equal((await env.as(SAM).get('/api/favorites')).json<BrowseItem[]>().length, 1);
    });

    it('cannot favorite what you cannot open, and bad kinds are refused', async () => {
      const s = await secretSheet('Private fav', 'x');
      const star = (as: string, kind: string, id: string) => env.app.inject({ method: 'PUT', url: `/api/favorites/${kind}/${id}`, headers: { 'x-dev-user': as } });
      assert.equal((await star(SAM, 'sheet', s.id)).statusCode, 404);
      assert.equal((await star(SAM, 'bogus', s.id)).statusCode, 400);
      assert.equal((await star(JON, 'sheet', 'missing')).statusCode, 404);
    });

    it('favorites disappear when the item is trashed or no longer shared, and come back on restore', async () => {
      const s = await secretSheet('Fav lifecycle', 'x');
      await env.app.inject({ method: 'PUT', url: `/api/favorites/sheet/${s.id}`, headers: { 'x-dev-user': JON } });
      assert.ok((await env.as(JON).get('/api/favorites')).json<BrowseItem[]>().some((i) => i.id === s.id));
      await env.as(JON).del(`/api/sheets/${s.id}`);
      assert.ok(!(await env.as(JON).get('/api/favorites')).json<BrowseItem[]>().some((i) => i.id === s.id));
      await env.as(JON).post(`/api/trash/sheet/${s.id}/restore`, {});
      assert.ok((await env.as(JON).get('/api/favorites')).json<BrowseItem[]>().some((i) => i.id === s.id));
    });
  });

  describe('recents', () => {
    const open = (as: string, kind: string, id: string) => env.as(as).post('/api/recents', { kind, id });
    it('records what you open, newest first, once per item', async () => {
      assert.equal((await open(SAM, 'sheet', env.scheduleId)).statusCode, 204);
      await new Promise((r) => setTimeout(r, 12));
      assert.equal((await open(SAM, 'sheet', env.trackerId)).statusCode, 204);
      await new Promise((r) => setTimeout(r, 12));
      assert.equal((await open(SAM, 'sheet', env.scheduleId)).statusCode, 204);
      const list = (await env.as(SAM).get('/api/recents')).json<BrowseItem[]>();
      assert.deepEqual(list.map((i) => i.id), [env.scheduleId, env.trackerId]);
      assert.equal(list[0].workspaceName?.length ? true : false, true);
    });

    it('only items you can open are recorded; the list is private to you', async () => {
      const s = await secretSheet('Private recent', 'x');
      assert.equal((await open(SAM, 'sheet', s.id)).statusCode, 404);
      assert.equal((await open(SAM, 'nope', s.id)).statusCode, 400);
      assert.deepEqual((await env.as(CASEY).get('/api/recents')).json(), []);
    });

    it('keeps only the most recent 50', async () => {
      const ws = (await env.as(JON).post('/api/workspaces', { name: 'Many sheets' })).json<{ id: string }>().id;
      for (let i = 0; i < 55; i++) {
        const id = (await env.as(JON).post(`/api/workspaces/${ws}/sheets`, { name: `Recent ${i}` })).json<{ id: string }>().id;
        assert.equal((await open(JON, 'sheet', id)).statusCode, 204);
      }
      const n = (await env.ctx.db.query<{ n: unknown }>('SELECT COUNT(*) AS n FROM recent_items WHERE email = $1', [JON]))[0].n;
      assert.equal(Number(n), 50);
    });
  });

  describe('shared with me', () => {
    it('lists sheets and workspaces others shared with you, with who shared them', async () => {
      const s = await secretSheet('Shared to Sam', 'x');
      assert.ok(!(await env.as(SAM).get('/api/home')).json<HomeData>().sharedWithMe.some((i) => i.id === s.id));
      assert.equal((await env.as(JON).post(`/api/sheets/${s.id}/shares`, { email: SAM, role: 'viewer', expiresInDays: null })).statusCode, 201);
      const home = (await env.as(SAM).get('/api/home')).json<HomeData>();
      const item = home.sharedWithMe.find((i) => i.id === s.id)!;
      assert.equal(item.sharedBy, JON);
      assert.equal(item.role, 'viewer');
      assert.ok(!(await env.as(JON).get('/api/home')).json<HomeData>().sharedWithMe.some((i) => i.id === s.id), 'what you own is not shared with you');
    });

    it('includes things shared through a group, and drops them when access ends', async () => {
      const s = await secretSheet('Group to new hire', 'x');
      const g = (await env.as(JON).post('/api/groups', { name: 'Shared group', members: [NEW] })).json<GroupDetail>();
      const share = (await env.as(JON).post(`/api/sheets/${s.id}/group-shares`, { groupId: g.id, role: 'commenter' })).json<{ id: string }>();
      assert.ok((await env.as(NEW).get('/api/home')).json<HomeData>().sharedWithMe.some((i) => i.id === s.id));
      await env.as(JON).del(`/api/sheets/${s.id}/group-shares/${share.id}`);
      assert.ok(!(await env.as(NEW).get('/api/home')).json<HomeData>().sharedWithMe.some((i) => i.id === s.id));
    });

    it('the home data bundles favorites, recents and shared items, and works for outside collaborators', async () => {
      const home = (await env.as(CASEY).get('/api/home')).json<HomeData>();
      assert.ok(Array.isArray(home.favorites) && Array.isArray(home.recents) && Array.isArray(home.sharedWithMe));
      assert.ok(home.sharedWithMe.some((i) => i.id === env.scheduleId), 'the schedule was shared with them');
    });
  });
});
