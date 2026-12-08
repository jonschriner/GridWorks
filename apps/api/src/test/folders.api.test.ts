import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { CopyResult, FolderNode, SearchResults, Workspace } from '@gridworks/shared';
import { CASEY, JON, SAM, setup, type TestEnv } from './helpers.js';

describe('API folders', () => {
  let env: TestEnv;
  const NEW = 'folder.visitor@hdrinc.com';
  const patch = (as: string, url: string, payload: unknown) => env.app.inject({ method: 'PATCH', url, headers: { 'x-dev-user': as }, payload: payload as never });
  const put = (as: string, url: string, payload: unknown) => env.app.inject({ method: 'PUT', url, headers: { 'x-dev-user': as }, payload: payload as never });
  const mkFolder = async (as: string, ws: string, name: string, parentId: string | null = null) => {
    const r = await env.as(as).post(`/api/workspaces/${ws}/folders`, { name, parentId });
    assert.equal(r.statusCode, 201, r.body);
    return r.json<FolderNode>();
  };
  const mkSheet = async (as: string, ws: string, name: string, folderId?: string | null) => (await env.as(as).post(`/api/workspaces/${ws}/sheets`, { name, folderId })).json<{ id: string }>().id;
  const workspace = async (as: string, id: string) => (await env.as(as).get('/api/workspaces')).json<Workspace[]>().find((w) => w.id === id)!;
  const newWorkspace = async (name: string) => (await env.as(JON).post('/api/workspaces', { name })).json<{ id: string }>().id;

  before(async () => {
    env = await setup();
  });
  after(() => env.close());

  it('creates nested folders that come back with the workspace, and sheets know their folder', async () => {
    const ws = await newWorkspace('Folders A');
    const design = await mkFolder(JON, ws, 'Design');
    const drawings = await mkFolder(JON, ws, 'Drawings', design.id);
    const s = await mkSheet(JON, ws, 'Plan set', drawings.id);
    const loose = await mkSheet(JON, ws, 'Loose');
    const w = await workspace(JON, ws);
    assert.deepEqual(w.folders!.map((f) => [f.name, f.parentId]).sort(), [['Design', null], ['Drawings', design.id]].sort());
    assert.equal(w.sheets.find((x) => x.id === s)!.folderId, drawings.id);
    assert.equal(w.sheets.find((x) => x.id === loose)!.folderId, null);
  });

  it('folder names are unique within the same parent, ignoring case, and cannot contain slashes', async () => {
    const ws = await newWorkspace('Folders B');
    const a = await mkFolder(JON, ws, 'Reports');
    assert.equal((await env.as(JON).post(`/api/workspaces/${ws}/folders`, { name: 'reports' })).statusCode, 409);
    assert.equal((await mkFolder(JON, ws, 'Reports', a.id)).name, 'Reports', 'same name one level down is fine');
    assert.equal((await env.as(JON).post(`/api/workspaces/${ws}/folders`, { name: 'a/b' })).statusCode, 400);
    assert.equal((await env.as(JON).post(`/api/workspaces/${ws}/folders`, { name: '   ' })).statusCode, 400);
    assert.equal((await env.as(JON).post(`/api/workspaces/${ws}/folders`, { name: 'x', parentId: 'nope' })).statusCode, 400);
  });

  it('folders can be nested up to eight levels', async () => {
    const ws = await newWorkspace('Folders C');
    let parent: string | null = null;
    for (let i = 1; i <= 8; i++) parent = (await mkFolder(JON, ws, `Level ${i}`, parent)).id;
    assert.equal((await env.as(JON).post(`/api/workspaces/${ws}/folders`, { name: 'Level 9', parentId: parent })).statusCode, 400);
  });

  it('only people who can add things to the workspace can create or change folders', async () => {
    const ws = await newWorkspace('Folders D');
    assert.equal((await env.as(CASEY).post(`/api/workspaces/${ws}/folders`, { name: 'Nope' })).statusCode, 404, 'no access at all');
    assert.equal((await env.as(CASEY).post(`/api/workspaces/${env.workspaceId}/folders`, { name: 'Nope' })).statusCode, 404, 'outside collaborators have no workspace role');
    assert.equal((await env.as(SAM).post(`/api/workspaces/${env.workspaceId}/folders`, { name: 'Sam folder' })).statusCode, 201, 'a workspace editor can');
    const f = await mkFolder(JON, ws, 'Mine');
    assert.equal((await patch(SAM, `/api/folders/${f.id}`, { name: 'Taken' })).statusCode, 404, 'a stranger cannot even see it');
    assert.equal((await env.as(SAM).del(`/api/folders/${f.id}`)).statusCode, 404);
  });

  it('rename, move into another folder or back to the top, with loops refused', async () => {
    const ws = await newWorkspace('Folders E');
    const a = await mkFolder(JON, ws, 'A');
    const b = await mkFolder(JON, ws, 'B', a.id);
    const c = await mkFolder(JON, ws, 'C', b.id);
    assert.equal((await patch(JON, `/api/folders/${a.id}`, { name: 'Alpha' })).statusCode, 200);
    assert.equal((await patch(JON, `/api/folders/${a.id}`, { parentId: c.id })).statusCode, 400, 'into its own descendant');
    assert.equal((await patch(JON, `/api/folders/${a.id}`, { parentId: a.id })).statusCode, 400, 'into itself');
    assert.equal((await patch(JON, `/api/folders/${c.id}`, { parentId: null })).statusCode, 200, 'back to the top');
    const w = await workspace(JON, ws);
    assert.equal(w.folders!.find((f) => f.id === c.id)!.parentId, null);
    const other = await mkFolder(JON, ws, 'Other');
    assert.equal((await patch(JON, `/api/folders/${b.id}`, { parentId: other.id })).statusCode, 200);
    assert.equal((await patch(JON, `/api/folders/${other.id}`, { name: 'alpha' })).statusCode, 409, 'name clash at the top');
  });

  it('moving a folder cannot push its contents below the depth limit', async () => {
    const ws = await newWorkspace('Folders F');
    let deep: string | null = null;
    for (let i = 1; i <= 7; i++) deep = (await mkFolder(JON, ws, `D${i}`, deep)).id;
    const branch = await mkFolder(JON, ws, 'Branch');
    await mkFolder(JON, ws, 'Twig', branch.id);
    assert.equal((await patch(JON, `/api/folders/${branch.id}`, { parentId: deep })).statusCode, 400);
  });

  it('putting a sheet in a folder, and back at the top; the folder must be in the same workspace', async () => {
    const ws = await newWorkspace('Folders G');
    const f = await mkFolder(JON, ws, 'Here');
    const s = await mkSheet(JON, ws, 'Movable');
    assert.equal((await put(JON, `/api/sheets/${s}/folder`, { folderId: f.id })).statusCode, 200);
    assert.equal((await workspace(JON, ws)).sheets.find((x) => x.id === s)!.folderId, f.id);
    const elsewhere = await newWorkspace('Folders G2');
    const foreign = await mkFolder(JON, elsewhere, 'Foreign');
    assert.equal((await put(JON, `/api/sheets/${s}/folder`, { folderId: foreign.id })).statusCode, 400);
    assert.equal((await env.as(JON).post(`/api/workspaces/${ws}/sheets`, { name: 'Bad', folderId: foreign.id })).statusCode, 400);
    assert.equal((await put(JON, `/api/sheets/${s}/folder`, { folderId: null })).statusCode, 200);
    assert.equal((await workspace(JON, ws)).sheets.find((x) => x.id === s)!.folderId, null);
  });

  it('deleting a folder never deletes what is in it: sheets and subfolders move up a level', async () => {
    const ws = await newWorkspace('Folders H');
    const outer = await mkFolder(JON, ws, 'Outer');
    const inner = await mkFolder(JON, ws, 'Inner', outer.id);
    const sheetInInner = await mkSheet(JON, ws, 'Deep sheet', inner.id);
    const sheetInOuter = await mkSheet(JON, ws, 'Outer sheet', outer.id);
    assert.equal((await env.as(JON).del(`/api/folders/${outer.id}`)).statusCode, 204);
    const w = await workspace(JON, ws);
    assert.equal(w.folders!.length, 1);
    assert.equal(w.folders![0].parentId, null, 'the subfolder moved to the top');
    assert.equal(w.sheets.find((x) => x.id === sheetInOuter)!.folderId, null);
    assert.equal(w.sheets.find((x) => x.id === sheetInInner)!.folderId, inner.id);
    assert.equal(w.sheets.length, 2, 'no sheet was lost');
  });

  it('deleting a folder is refused when a subfolder would clash with a folder one level up', async () => {
    const ws = await newWorkspace('Folders I');
    const outer = await mkFolder(JON, ws, 'Outer');
    await mkFolder(JON, ws, 'Shared name');
    await mkFolder(JON, ws, 'Shared name', outer.id);
    const r = await env.as(JON).del(`/api/folders/${outer.id}`);
    assert.equal(r.statusCode, 409);
    assert.equal((await workspace(JON, ws)).folders!.length, 3, 'nothing changed');
  });

  it('someone shared on single sheets sees only the folders those sheets are in', async () => {
    const ws = await newWorkspace('Folders J');
    const a = await mkFolder(JON, ws, 'Visible parent');
    const b = await mkFolder(JON, ws, 'Visible child', a.id);
    await mkFolder(JON, ws, 'Secret folder');
    const shared = await mkSheet(JON, ws, 'Shared sheet', b.id);
    assert.equal((await env.as(JON).post(`/api/sheets/${shared}/shares`, { email: NEW, role: 'viewer', expiresInDays: null })).statusCode, 201);
    const w = await workspace(NEW, ws);
    assert.deepEqual(w.folders!.map((f) => f.name).sort(), ['Visible child', 'Visible parent']);
    assert.equal(w.sheets.length, 1);
    assert.equal(w.role, null);
  });

  it('a copy stays in the original’s folder; into another workspace it goes to the top unless a folder is named', async () => {
    const ws = await newWorkspace('Folders K');
    const f = await mkFolder(JON, ws, 'Home folder');
    const s = await mkSheet(JON, ws, 'Original', f.id);
    const same = (await env.as(JON).post(`/api/sheets/${s}/copy`, { name: 'Same place' })).json<CopyResult>();
    assert.equal((await workspace(JON, ws)).sheets.find((x) => x.id === same.id)!.folderId, f.id);
    const dest = await newWorkspace('Folders K2');
    const df = await mkFolder(JON, dest, 'Dest folder');
    const away = (await env.as(JON).post(`/api/sheets/${s}/copy`, { name: 'Away', workspaceId: dest })).json<CopyResult>();
    assert.equal((await workspace(JON, dest)).sheets.find((x) => x.id === away.id)!.folderId, null);
    const named = (await env.as(JON).post(`/api/sheets/${s}/copy`, { name: 'Named', workspaceId: dest, folderId: df.id })).json<CopyResult>();
    assert.equal((await workspace(JON, dest)).sheets.find((x) => x.id === named.id)!.folderId, df.id);
    assert.equal((await env.as(JON).post(`/api/sheets/${s}/copy`, { workspaceId: dest, folderId: f.id })).statusCode, 400, 'a folder of the wrong workspace');
  });

  it('moving a sheet can name a folder in the destination; otherwise it keeps or loses its folder sensibly', async () => {
    const ws = await newWorkspace('Folders L');
    const f = await mkFolder(JON, ws, 'Starts here');
    const s = await mkSheet(JON, ws, 'Traveller', f.id);
    const dest = await newWorkspace('Folders L2');
    const df = await mkFolder(JON, dest, 'Lands here');
    assert.equal((await env.as(JON).post(`/api/sheets/${s}/move`, { workspaceId: dest, folderId: df.id })).statusCode, 200);
    assert.equal((await workspace(JON, dest)).sheets.find((x) => x.id === s)!.folderId, df.id);
    assert.equal((await env.as(JON).post(`/api/sheets/${s}/move`, { workspaceId: ws })).statusCode, 200);
    assert.equal((await workspace(JON, ws)).sheets.find((x) => x.id === s)!.folderId, null, 'a move to another workspace without a folder goes to the top');
    assert.equal((await env.as(JON).post(`/api/sheets/${s}/move`, { workspaceId: ws, folderId: f.id })).statusCode, 200, 'moving within a workspace to a folder');
    assert.equal((await workspace(JON, ws)).sheets.find((x) => x.id === s)!.folderId, f.id);
  });

  it('copying a workspace copies the folder tree and puts the copied sheets in the matching folders', async () => {
    const ws = await newWorkspace('Folders M');
    const a = await mkFolder(JON, ws, 'Phase 1');
    const b = await mkFolder(JON, ws, 'Drawings', a.id);
    await mkSheet(JON, ws, 'In drawings', b.id);
    await mkSheet(JON, ws, 'In phase', a.id);
    await mkSheet(JON, ws, 'At the top');
    const copy = (await env.as(JON).post(`/api/workspaces/${ws}/copy`, { name: 'Folders M copy' })).json<CopyResult>();
    const w = await workspace(JON, copy.id);
    assert.equal(w.folders!.length, 2);
    const nb = w.folders!.find((f) => f.name === 'Drawings')!;
    const na = w.folders!.find((f) => f.name === 'Phase 1')!;
    assert.equal(nb.parentId, na.id, 'nesting preserved');
    assert.ok(![a.id, b.id].includes(na.id) && ![a.id, b.id].includes(nb.id), 'the copies are new folders');
    assert.equal(w.sheets.find((s) => s.name === 'In drawings')!.folderId, nb.id);
    assert.equal(w.sheets.find((s) => s.name === 'In phase')!.folderId, na.id);
    assert.equal(w.sheets.find((s) => s.name === 'At the top')!.folderId, null);
  });

  it('search results show the folder a sheet is in', async () => {
    const ws = await newWorkspace('Folders N');
    const a = await mkFolder(JON, ws, 'Design');
    const b = await mkFolder(JON, ws, 'Drawings', a.id);
    await mkSheet(JON, ws, 'Pathfinder sheet', b.id);
    await mkSheet(JON, ws, 'Pathfinder loose');
    const r = (await env.as(JON).get('/api/search?q=pathfinder&rows=0')).json<SearchResults>();
    assert.equal(r.items.find((i) => i.name === 'Pathfinder sheet')!.path, 'Design / Drawings');
    assert.equal(r.items.find((i) => i.name === 'Pathfinder loose')!.path, null);
  });

  it('deleting a workspace removes its folders for good when it is purged', async () => {
    const ws = await newWorkspace('Folders O');
    const f = await mkFolder(JON, ws, 'Doomed');
    await mkFolder(JON, ws, 'Child', f.id);
    await env.as(JON).del(`/api/workspaces/${ws}`);
    assert.equal((await env.as(JON).del(`/api/trash/workspace/${ws}`)).statusCode, 204);
    assert.equal((await env.ctx.db.query('SELECT 1 FROM folders WHERE workspace_id = $1', [ws])).length, 0);
  });
});
