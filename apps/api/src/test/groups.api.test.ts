import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { GroupDetail, GroupShare, GroupSummary, SheetPayload, Workspace } from '@gridworks/shared';
import { ALEX, CASEY, JON, PAT, SAM, setup, type TestEnv } from './helpers.js';

const NEW = 'new.hire@hdrinc.com';
const OTHER = 'other.person@hdrinc.com';

describe('API groups', () => {
  let env: TestEnv;
  const put = (as: string, method: 'PATCH' | 'PUT', url: string, payload: unknown) => env.app.inject({ method, url, headers: { 'x-dev-user': as }, payload: payload as never });
  const mkGroup = async (as: string, name: string, members: string[] = []) => (await env.as(as).post('/api/groups', { name, members })).json<GroupDetail>();
  const workspaces = async (as: string) => (await env.as(as).get('/api/workspaces')).json<Workspace[]>();
  /** A workspace with one sheet that only JON can open. */
  const privateProject = async (name: string) => {
    const ws = (await env.as(JON).post('/api/workspaces', { name })).json<{ id: string }>().id;
    const sheet = (await env.as(JON).post(`/api/workspaces/${ws}/sheets`, { name: `${name} plan` })).json<{ id: string }>().id;
    return { ws, sheet };
  };

  before(async () => {
    env = await setup();
  });
  after(() => env.close());

  describe('managing groups', () => {
    it('anyone on staff can create a group and becomes its admin; names are unique ignoring case', async () => {
      const g = await mkGroup(SAM, 'Structural Team', [PAT]);
      assert.equal(g.name, 'Structural Team');
      assert.equal(g.memberCount, 2);
      assert.equal(g.canManage, true);
      assert.deepEqual(g.members.map((m) => [m.email, m.role]).sort(), [[PAT, 'member'], [SAM, 'admin']]);
      assert.equal((await env.as(PAT).post('/api/groups', { name: 'structural team' })).statusCode, 409);
    });

    it('outside collaborators cannot use groups, and cannot be put in them', async () => {
      assert.equal((await env.as(ALEX).get('/api/groups')).statusCode, 403);
      assert.equal((await env.as(CASEY).post('/api/groups', { name: 'Nope' })).statusCode, 403);
      const g = await mkGroup(JON, 'Staff only');
      const r = await env.as(JON).post(`/api/groups/${g.id}/members`, { email: 'client@outside.example' });
      assert.equal(r.statusCode, 400);
      assert.match(r.json().error, /HDR staff/);
      assert.equal((await env.as(JON).post(`/api/groups/${g.id}/members`, { email: ALEX })).statusCode, 400);
      assert.equal((await env.as(JON).post('/api/groups', { name: 'Bad members', members: ['x@outside.example'] })).statusCode, 400);
    });

    it('lists groups with my role and member count, and can search by name', async () => {
      const mine = (await env.as(PAT).get('/api/groups')).json<GroupSummary[]>().find((g) => g.name === 'Structural Team')!;
      assert.equal(mine.myRole, 'member');
      assert.equal(mine.memberCount, 2);
      const none = (await env.as(JON).get('/api/groups')).json<GroupSummary[]>().find((g) => g.name === 'Structural Team')!;
      assert.equal(none.myRole, null);
      const found = (await env.as(JON).get('/api/groups?q=structur')).json<GroupSummary[]>();
      assert.ok(found.some((g) => g.name === 'Structural Team'));
      assert.equal((await env.as(JON).get('/api/groups?q=zzzz')).json<GroupSummary[]>().length, 0);
    });

    it('only group admins (or system admins) change membership; the last admin cannot leave', async () => {
      const g = (await env.as(JON).get('/api/groups')).json<GroupSummary[]>().find((x) => x.name === 'Structural Team')!;
      assert.equal((await env.as(PAT).post(`/api/groups/${g.id}/members`, { email: NEW })).statusCode, 403, 'a plain member cannot add');
      assert.equal((await env.as(SAM).post(`/api/groups/${g.id}/members`, { email: NEW })).statusCode, 201);
      assert.equal((await env.as(SAM).del(`/api/groups/${g.id}/members/${SAM}`)).statusCode, 400, 'last admin');
      assert.equal((await put(SAM, 'PATCH', `/api/groups/${g.id}/members/${SAM}`, { role: 'member' })).statusCode, 400);
      assert.equal((await put(SAM, 'PATCH', `/api/groups/${g.id}/members/${PAT}`, { role: 'admin' })).statusCode, 200);
      assert.equal((await env.as(SAM).del(`/api/groups/${g.id}/members/${SAM}`)).statusCode, 204, 'fine once someone else is admin');
      assert.equal((await env.as(JON).post(`/api/groups/${g.id}/members`, { email: OTHER })).statusCode, 201, 'a system administrator can manage any group');
      assert.equal((await env.as(CASEY).post(`/api/groups/${g.id}/members`, { email: OTHER })).statusCode, 403);
    });

    it('a group admin who did not create the group can rename it but cannot change who is in it', async () => {
      const g = await mkGroup(SAM, 'Owned by Sam', [PAT]);
      assert.equal((await put(SAM, 'PATCH', `/api/groups/${g.id}/members/${PAT}`, { role: 'admin' })).statusCode, 200);
      assert.equal((await env.as(PAT).get(`/api/groups/${g.id}`)).json<GroupDetail>().canManageMembers, false);
      assert.equal((await env.as(SAM).get(`/api/groups/${g.id}`)).json<GroupDetail>().canManageMembers, true);
      assert.equal((await env.as(PAT).post(`/api/groups/${g.id}/members`, { email: NEW })).statusCode, 403, 'a co-admin cannot add');
      assert.equal((await env.as(PAT).del(`/api/groups/${g.id}/members/${SAM}`)).statusCode, 403, 'a co-admin cannot remove');
      assert.equal((await put(PAT, 'PATCH', `/api/groups/${g.id}/members/${SAM}`, { role: 'member' })).statusCode, 403, 'a co-admin cannot demote');
      assert.equal((await put(PAT, 'PATCH', `/api/groups/${g.id}`, { name: 'Co-admin renamed' })).statusCode, 200);
    });

    it('rename and delete need admin; deleting removes the group', async () => {
      const g = await mkGroup(SAM, 'Temporary');
      assert.equal((await put(PAT, 'PATCH', `/api/groups/${g.id}`, { name: 'Hijacked' })).statusCode, 403);
      assert.equal((await put(SAM, 'PATCH', `/api/groups/${g.id}`, { name: 'Renamed' })).statusCode, 200);
      assert.equal((await env.as(SAM).get(`/api/groups/${g.id}`)).json<GroupDetail>().name, 'Renamed');
      assert.equal((await env.as(PAT).del(`/api/groups/${g.id}`)).statusCode, 403);
      assert.equal((await env.as(SAM).del(`/api/groups/${g.id}`)).statusCode, 204);
      assert.equal((await env.as(SAM).get(`/api/groups/${g.id}`)).statusCode, 404);
    });

    it('group changes are written to the organisation audit log', async () => {
      const actions = (await env.ctx.db.query<{ action: string }>(`SELECT action FROM org_audit_log WHERE target_type = 'group'`)).map((r) => r.action);
      for (const a of ['group.create', 'group.members.add', 'group.members.remove', 'group.rename', 'group.delete']) assert.ok(actions.includes(a), a);
    });
  });

  describe('sharing with a group', () => {
    it('everyone in the group gets the role on the whole workspace, and loses it when they leave', async () => {
      const { ws, sheet } = await privateProject('Alpha');
      const g = await mkGroup(JON, 'Alpha team', [NEW]);
      assert.equal((await env.as(NEW).get(`/api/sheets/${sheet}`)).statusCode, 404, 'no access before the share');
      const r = await env.as(JON).post(`/api/workspaces/${ws}/group-shares`, { groupId: g.id, role: 'viewer', expiresInDays: null });
      assert.equal(r.statusCode, 201, r.body);
      assert.equal(r.json<GroupShare>().memberCount, 2);
      const p = (await env.as(NEW).get(`/api/sheets/${sheet}`)).json<SheetPayload>();
      assert.equal(p.role, 'viewer');
      assert.ok((await workspaces(NEW)).some((w) => w.id === ws && w.sheets.some((s) => s.id === sheet)), 'it shows up on their Sheets page');
      assert.equal((await env.as(NEW).post(`/api/sheets/${sheet}/rows`, { position: 'bottom', cells: {} })).statusCode, 403, 'a viewer cannot edit');
      assert.equal((await env.as(OTHER).get(`/api/sheets/${sheet}`)).statusCode, 404, 'people outside the group are unaffected');

      assert.equal((await env.as(JON).del(`/api/groups/${g.id}/members/${NEW}`)).statusCode, 204);
      assert.equal((await env.as(NEW).get(`/api/sheets/${sheet}`)).statusCode, 404, 'leaving the group takes the access with it');
      assert.equal((await env.as(JON).post(`/api/groups/${g.id}/members`, { email: OTHER })).statusCode, 201);
      assert.equal((await env.as(OTHER).get(`/api/sheets/${sheet}`)).statusCode, 200, 'a new member gets it straight away');
    });

    it('changing the role, expiring and revoking the share change what members can do', async () => {
      const { ws, sheet } = await privateProject('Beta');
      const g = await mkGroup(JON, 'Beta team', [NEW]);
      const share = (await env.as(JON).post(`/api/workspaces/${ws}/group-shares`, { groupId: g.id, role: 'viewer' })).json<GroupShare>();
      assert.equal((await env.as(NEW).post(`/api/sheets/${sheet}/rows`, { position: 'bottom', cells: {} })).statusCode, 403);
      assert.equal((await put(JON, 'PATCH', `/api/workspaces/${ws}/group-shares/${share.id}`, { role: 'editor' })).statusCode, 200);
      assert.equal((await env.as(NEW).post(`/api/sheets/${sheet}/rows`, { position: 'bottom', cells: {} })).statusCode, 201, 'now an editor');

      await env.ctx.db.query(`UPDATE group_shares SET expires_at = now() - interval '1 day' WHERE id = $1`, [share.id]);
      assert.equal((await env.as(NEW).get(`/api/sheets/${sheet}`)).statusCode, 404, 'expired');
      await env.ctx.db.query(`UPDATE group_shares SET expires_at = NULL WHERE id = $1`, [share.id]);
      assert.equal((await env.as(NEW).get(`/api/sheets/${sheet}`)).statusCode, 200);
      assert.equal((await env.as(JON).del(`/api/workspaces/${ws}/group-shares/${share.id}`)).statusCode, 204);
      assert.equal((await env.as(NEW).get(`/api/sheets/${sheet}`)).statusCode, 404, 'revoked');
    });

    it('deleting the group removes the access it gave', async () => {
      const { ws, sheet } = await privateProject('Gamma');
      const g = await mkGroup(JON, 'Gamma team', [NEW]);
      await env.as(JON).post(`/api/workspaces/${ws}/group-shares`, { groupId: g.id, role: 'editor' });
      assert.equal((await env.as(NEW).get(`/api/sheets/${sheet}`)).statusCode, 200);
      assert.equal((await env.as(JON).del(`/api/groups/${g.id}`)).statusCode, 204);
      assert.equal((await env.as(NEW).get(`/api/sheets/${sheet}`)).statusCode, 404);
      assert.equal((await env.ctx.db.query('SELECT 1 FROM group_shares WHERE group_id = $1', [g.id])).length, 0);
    });

    it('a share on one sheet reaches only that sheet; the highest role from all routes wins', async () => {
      const { ws, sheet } = await privateProject('Delta');
      const second = (await env.as(JON).post(`/api/workspaces/${ws}/sheets`, { name: 'Delta second' })).json<{ id: string }>().id;
      const g = await mkGroup(JON, 'Delta team', [NEW]);
      assert.equal((await env.as(JON).post(`/api/sheets/${sheet}/group-shares`, { groupId: g.id, role: 'commenter' })).statusCode, 201);
      assert.equal((await env.as(NEW).get(`/api/sheets/${sheet}`)).json<SheetPayload>().role, 'commenter');
      assert.equal((await env.as(NEW).get(`/api/sheets/${second}`)).statusCode, 404, 'the other sheet is not shared');
      assert.equal((await env.as(JON).post(`/api/sheets/${sheet}/shares`, { email: NEW, role: 'editor', expiresInDays: null })).statusCode, 201);
      assert.equal((await env.as(NEW).get(`/api/sheets/${sheet}`)).json<SheetPayload>().role, 'editor', 'personal editor beats group commenter');
      const list = (await env.as(JON).get(`/api/sheets/${sheet}/group-shares`)).json<GroupShare[]>();
      assert.equal(list.length, 1);
      assert.equal(list[0].groupName, 'Delta team');
    });

    it('a sheet lists the group shares it inherits from its workspace', async () => {
      const { ws, sheet } = await privateProject('Epsilon');
      const g = await mkGroup(JON, 'Epsilon team', [NEW]);
      await env.as(JON).post(`/api/workspaces/${ws}/group-shares`, { groupId: g.id, role: 'viewer' });
      const list = (await env.as(JON).get(`/api/sheets/${sheet}/group-shares`)).json<GroupShare[]>();
      assert.equal(list.length, 1);
      assert.equal(list[0].inherited, true);
      assert.equal(list[0].scope, 'workspace');
    });

    it('limits: owner is never given to a group; roles above your own are refused; only admins can share', async () => {
      const { ws } = await privateProject('Zeta');
      const g = await mkGroup(JON, 'Zeta team', [NEW]);
      const owner = await env.as(JON).post(`/api/workspaces/${ws}/group-shares`, { groupId: g.id, role: 'owner' });
      assert.equal(owner.statusCode, 400);
      assert.match(owner.json().error, /Admin/);
      assert.equal((await env.as(JON).post(`/api/workspaces/${ws}/group-shares`, { groupId: g.id, role: 'wizard' })).statusCode, 400);
      assert.equal((await env.as(JON).post(`/api/workspaces/${ws}/group-shares`, { groupId: 'missing', role: 'viewer' })).statusCode, 404);
      // SAM edits the demo workspace but cannot share it
      assert.equal((await env.as(SAM).post(`/api/workspaces/${env.workspaceId}/group-shares`, { groupId: g.id, role: 'viewer' })).statusCode, 403);
      assert.equal((await env.as(ALEX).post(`/api/sheets/${env.scheduleId}/group-shares`, { groupId: g.id, role: 'viewer' })).statusCode, 403);
      assert.equal((await env.as(CASEY).get(`/api/sheets/${env.scheduleId}/group-shares`)).statusCode, 200, 'viewers can see who has access');
    });

    it('group shares are audited on the sheet', async () => {
      const { ws } = await privateProject('Eta');
      const g = await mkGroup(JON, 'Eta team', [NEW]);
      await env.as(JON).post(`/api/workspaces/${ws}/group-shares`, { groupId: g.id, role: 'editor' });
      const actions = (await env.ctx.db.query<{ action: string; new_value: unknown }>(`SELECT action, new_value FROM audit_log WHERE sheet_id = $1`, [`workspace:${ws}`])).map((r) => r.action);
      assert.ok(actions.includes('share.group.grant'), actions.join());
    });

    it('a group member sees group-shared reports through the workspace, and the admin access report lists them', async () => {
      const { ws } = await privateProject('Theta');
      const g = await mkGroup(JON, 'Theta team', [NEW]);
      await env.as(JON).post(`/api/workspaces/${ws}/group-shares`, { groupId: g.id, role: 'viewer' });
      const report = await env.as(JON).post('/api/reports', { name: 'Theta report', workspaceId: ws, definition: { sources: [{ type: 'workspace', id: ws }], columns: [{ id: 'sheet', name: 'Sheet', source: 'sheet' }] } });
      if (report.statusCode === 201) {
        const id = report.json<{ id: string }>().id;
        assert.equal((await env.as(NEW).get(`/api/reports/${id}`)).statusCode, 200);
        assert.equal((await env.as(OTHER).get(`/api/reports/${id}`)).statusCode, 404);
      }
      const access = await env.as(JON).get('/api/admin/access-report');
      assert.equal(access.statusCode, 200, access.body);
      assert.ok(access.body.includes(NEW), 'the new hire appears as having access');
    });
  });
});
