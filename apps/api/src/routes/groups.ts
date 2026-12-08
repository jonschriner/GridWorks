import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import {
  GROUP_NAME_MAX,
  GROUP_SHARE_MAX_ROLE,
  MAX_GROUP_MEMBERS,
  checkGrant,
  classifyEmail,
  isRole,
  roleRank,
  type GroupDetail,
  type GroupMember,
  type GroupRole,
  type GroupShare,
  type GroupSummary,
  type Role,
} from '@gridworks/shared';
import type { AuthUser } from '../auth/index.js';
import { EMAIL_RE, nameFromEmail } from '../auth/index.js';
import type { AppContext } from '../context.js';
import { iso, isoOrNull, num, type Queryable } from '../db/index.js';
import { badRequest, conflict, forbidden, HttpError, notFound } from '../errors.js';
import { requireSheet, requireWorkspace } from '../services/access.js';
import { writeAudit } from '../services/audit.js';
import { writeOrgAudit } from '../services/orgSettings.js';
import { addDays, body, currentUser, nowIso, params, query, requireString } from './util.js';

type Row = Record<string, unknown>;

export function groupRoutes(app: FastifyInstance, ctx: AppContext) {
  const { db, cfg } = ctx;

  const internalOnly = (user: AuthUser) => {
    if (user.userType === 'external') throw forbidden('Groups are for HDR staff.');
    return user;
  };

  async function summaries(q: Queryable, user: AuthUser, id?: string, search?: string): Promise<GroupSummary[]> {
    const params: unknown[] = [user.email];
    let where = '';
    if (id) {
      params.push(id);
      where = `WHERE g.id = $${params.length}`;
    } else if (search) {
      params.push(`%${search.toLowerCase().replace(/[\\%_]/g, (c) => '\\' + c)}%`);
      where = `WHERE lower(g.name) LIKE $${params.length}`;
    }
    const rows = await q.query<Row>(
      `SELECT g.*, (SELECT COUNT(*) FROM group_members m WHERE m.group_id = g.id) AS n, me.role AS my_role
         FROM groups g LEFT JOIN group_members me ON me.group_id = g.id AND me.email = $1 ${where} ORDER BY lower(g.name)`,
      params,
    );
    return rows.map((r) => ({
      id: r.id as string,
      name: r.name as string,
      description: (r.description as string | null) ?? null,
      memberCount: num(r.n),
      myRole: (r.my_role as GroupRole | null) ?? null,
      createdBy: r.created_by as string,
      createdAt: iso(r.created_at),
    }));
  }

  async function detail(q: Queryable, user: AuthUser, id: string): Promise<GroupDetail> {
    const [s] = await summaries(q, user, id);
    if (!s) throw notFound('Group not found');
    const members = await q.query<Row>(
      `SELECT m.email, m.role, m.added_at, u.display_name FROM group_members m LEFT JOIN users u ON u.email = m.email WHERE m.group_id = $1 ORDER BY lower(coalesce(u.display_name, m.email))`,
      [id],
    );
    return {
      ...s,
      canManage: !!user.isSystemAdmin || s.myRole === 'admin',
      canManageMembers: !!user.isSystemAdmin || s.createdBy === user.email,
      members: members.map((m): GroupMember => ({ email: m.email as string, displayName: (m.display_name as string | null) ?? nameFromEmail(m.email as string), role: m.role as GroupRole, addedAt: iso(m.added_at) })),
    };
  }

  async function requireManage(q: Queryable, user: AuthUser, id: string, who: 'admin' | 'owner' = 'admin') {
    internalOnly(user);
    const g = (await q.query<{ id: string; name: string; created_by: string }>('SELECT id, name, created_by FROM groups WHERE id = $1', [id]))[0];
    if (!g) throw notFound('Group not found');
    if (!user.isSystemAdmin) {
      if (who === 'owner') {
        if (g.created_by !== user.email) throw forbidden('Only the group owner can change who is in this group.');
      } else {
        const m = (await q.query<{ role: string }>('SELECT role FROM group_members WHERE group_id = $1 AND email = $2', [id, user.email]))[0];
        if (m?.role !== 'admin') throw forbidden('Only group admins can change this group.');
      }
    }
    return g;
  }

  function internalEmail(raw: unknown): string {
    const email = String(raw ?? '').trim().toLowerCase();
    if (!EMAIL_RE.test(email)) throw badRequest('A valid email address is required.');
    if (classifyEmail(email, cfg.internalDomains) !== 'internal') throw badRequest('Only HDR staff can be in a group. Outside collaborators are shared with individually.');
    return email;
  }

  /* --------------------------------- groups --------------------------------- */

  app.get('/api/groups', async (req): Promise<GroupSummary[]> => {
    const user = internalOnly(currentUser(req));
    const q = String(query<{ q?: string }>(req).q ?? '').trim();
    return summaries(db, user, undefined, q || undefined);
  });

  app.post('/api/groups', async (req, reply) => {
    const user = internalOnly(currentUser(req));
    const b = body<{ name: string; description: string; members: string[] }>(req);
    const name = requireString(b.name, 'name', GROUP_NAME_MAX);
    const description = b.description ? String(b.description).slice(0, 500) : null;
    const members = [...new Set((Array.isArray(b.members) ? b.members : []).map(internalEmail))].filter((e) => e !== user.email);
    if (members.length + 1 > MAX_GROUP_MEMBERS) throw badRequest(`A group can have at most ${MAX_GROUP_MEMBERS} members.`);
    const id = randomUUID();
    await db.tx(async (q) => {
      if ((await q.query('SELECT 1 FROM groups WHERE lower(name) = $1', [name.toLowerCase()])).length) throw conflict(`A group named "${name}" already exists.`);
      await q.query('INSERT INTO groups (id, name, description, created_by, created_at) VALUES ($1, $2, $3, $4, $5)', [id, name, description, user.email, nowIso()]);
      await q.query(`INSERT INTO group_members (group_id, email, role, added_by) VALUES ($1, $2, 'admin', $2)`, [id, user.email]);
      for (const email of members) await q.query(`INSERT INTO group_members (group_id, email, role, added_by) VALUES ($1, $2, 'member', $3)`, [id, email, user.email]);
      await writeOrgAudit(q, { actor: user.email, action: 'group.create', targetType: 'group', targetId: id, targetLabel: name, details: { members: members.length + 1 } });
    });
    return reply.code(201).send(await detail(db, user, id));
  });

  app.get('/api/groups/:groupId', async (req) => {
    const user = internalOnly(currentUser(req));
    return detail(db, user, params<{ groupId: string }>(req).groupId);
  });

  app.patch('/api/groups/:groupId', async (req) => {
    const user = currentUser(req);
    const { groupId } = params<{ groupId: string }>(req);
    const b = body<{ name: string; description: string | null }>(req);
    await db.tx(async (q) => {
      const g = await requireManage(q, user, groupId);
      if (b.name !== undefined) {
        const name = requireString(b.name, 'name', GROUP_NAME_MAX);
        if ((await q.query('SELECT 1 FROM groups WHERE lower(name) = $1 AND id <> $2', [name.toLowerCase(), groupId])).length) throw conflict(`A group named "${name}" already exists.`);
        await q.query('UPDATE groups SET name = $2 WHERE id = $1', [groupId, name]);
        await writeOrgAudit(q, { actor: user.email, action: 'group.rename', targetType: 'group', targetId: groupId, targetLabel: g.name, details: { to: name } });
      }
      if (b.description !== undefined) await q.query('UPDATE groups SET description = $2 WHERE id = $1', [groupId, b.description ? String(b.description).slice(0, 500) : null]);
    });
    return detail(db, user, groupId);
  });

  app.delete('/api/groups/:groupId', async (req, reply) => {
    const user = currentUser(req);
    const { groupId } = params<{ groupId: string }>(req);
    await db.tx(async (q) => {
      const g = await requireManage(q, user, groupId);
      await q.query('DELETE FROM groups WHERE id = $1', [groupId]);
      await writeOrgAudit(q, { actor: user.email, action: 'group.delete', targetType: 'group', targetId: groupId, targetLabel: g.name });
    });
    return reply.code(204).send();
  });

  /* -------------------------------- membership -------------------------------- */

  app.post('/api/groups/:groupId/members', async (req, reply) => {
    const user = currentUser(req);
    const { groupId } = params<{ groupId: string }>(req);
    const b = body<{ email: string; emails: string[]; role: GroupRole }>(req);
    const list = [...new Set((Array.isArray(b.emails) ? b.emails : [b.email]).map(internalEmail))];
    if (b.role !== undefined && b.role !== 'member' && b.role !== 'admin') throw badRequest('role must be member or admin.');
    await db.tx(async (q) => {
      const g = await requireManage(q, user, groupId, 'owner');
      const count = num((await q.query<{ n: unknown }>('SELECT COUNT(*) AS n FROM group_members WHERE group_id = $1', [groupId]))[0].n);
      const fresh = [];
      for (const email of list) if (!(await q.query('SELECT 1 FROM group_members WHERE group_id = $1 AND email = $2', [groupId, email])).length) fresh.push(email);
      if (count + fresh.length > MAX_GROUP_MEMBERS) throw badRequest(`A group can have at most ${MAX_GROUP_MEMBERS} members.`);
      for (const email of list) {
        await q.query(
          `INSERT INTO group_members (group_id, email, role, added_by) VALUES ($1, $2, $3, $4) ON CONFLICT (group_id, email) DO UPDATE SET role = EXCLUDED.role`,
          [groupId, email, b.role ?? 'member', user.email],
        );
      }
      await writeOrgAudit(q, { actor: user.email, action: 'group.members.add', targetType: 'group', targetId: groupId, targetLabel: g.name, details: { added: list.length } });
    });
    return reply.code(201).send(await detail(db, user, groupId));
  });

  app.delete('/api/groups/:groupId/members/:email', async (req, reply) => {
    const user = currentUser(req);
    const { groupId, email: raw } = params<{ groupId: string; email: string }>(req);
    const email = decodeURIComponent(raw).toLowerCase();
    await db.tx(async (q) => {
      const g = await requireManage(q, user, groupId, 'owner');
      const target = (await q.query<{ role: string }>('SELECT role FROM group_members WHERE group_id = $1 AND email = $2', [groupId, email]))[0];
      if (!target) throw notFound('That person is not in the group.');
      if (target.role === 'admin') {
        const admins = num((await q.query<{ n: unknown }>(`SELECT COUNT(*) AS n FROM group_members WHERE group_id = $1 AND role = 'admin'`, [groupId]))[0].n);
        if (admins <= 1) throw badRequest('A group needs at least one admin. Make someone else an admin first.');
      }
      await q.query('DELETE FROM group_members WHERE group_id = $1 AND email = $2', [groupId, email]);
      await writeOrgAudit(q, { actor: user.email, action: 'group.members.remove', targetType: 'group', targetId: groupId, targetLabel: g.name, details: { email } });
    });
    return reply.code(204).send();
  });

  app.patch('/api/groups/:groupId/members/:email', async (req) => {
    const user = currentUser(req);
    const { groupId, email: raw } = params<{ groupId: string; email: string }>(req);
    const email = decodeURIComponent(raw).toLowerCase();
    const role = body<{ role: GroupRole }>(req).role;
    if (role !== 'member' && role !== 'admin') throw badRequest('role must be member or admin.');
    await db.tx(async (q) => {
      await requireManage(q, user, groupId, 'owner');
      const target = (await q.query<{ role: string }>('SELECT role FROM group_members WHERE group_id = $1 AND email = $2', [groupId, email]))[0];
      if (!target) throw notFound('That person is not in the group.');
      if (target.role === 'admin' && role === 'member') {
        const admins = num((await q.query<{ n: unknown }>(`SELECT COUNT(*) AS n FROM group_members WHERE group_id = $1 AND role = 'admin'`, [groupId]))[0].n);
        if (admins <= 1) throw badRequest('A group needs at least one admin.');
      }
      await q.query('UPDATE group_members SET role = $3 WHERE group_id = $1 AND email = $2', [groupId, email, role]);
    });
    return detail(db, user, groupId);
  });

  /* --------------------- sharing a sheet or workspace with a group --------------------- */

  const mapShare = (r: Row, inherited: boolean): GroupShare => ({
    id: r.id as string,
    scope: r.sheet_id ? 'sheet' : 'workspace',
    groupId: r.group_id as string,
    groupName: r.group_name as string,
    memberCount: num(r.n),
    role: r.role as Role,
    invitedBy: r.invited_by as string,
    createdAt: iso(r.created_at),
    expiresAt: isoOrNull(r.expires_at),
    inherited,
  });

  const SELECT = `SELECT gs.*, g.name AS group_name, (SELECT COUNT(*) FROM group_members m WHERE m.group_id = gs.group_id) AS n FROM group_shares gs JOIN groups g ON g.id = gs.group_id`;
  const LIVE = '(gs.expires_at IS NULL OR gs.expires_at > $2) AND gs.revoked_at IS NULL';

  for (const kind of ['sheet', 'workspace'] as const) {
    const base = kind === 'sheet' ? '/api/sheets/:sheetId/group-shares' : '/api/workspaces/:workspaceId/group-shares';
    const col = kind === 'sheet' ? 'sheet_id' : 'workspace_id';
    const idOf = (req: { params: unknown }) => {
      const p = req.params as { sheetId?: string; workspaceId?: string; shareId?: string };
      return { id: (kind === 'sheet' ? p.sheetId : p.workspaceId) as string, shareId: p.shareId as string };
    };
    const resolve = async (user: AuthUser, id: string, cap: 'view' | 'share') => {
      if (kind === 'sheet') {
        const a = await requireSheet(db, user, id, cap);
        return { workspaceId: a.sheet.workspaceId, name: a.sheet.name, access: a };
      }
      const a = await requireWorkspace(db, user, id, cap);
      return { workspaceId: id, name: a.workspace.name, access: a };
    };
    const target = kind === 'sheet' ? (id: string) => id : (id: string) => `workspace:${id}`;

    app.get(base, async (req): Promise<GroupShare[]> => {
      const user = currentUser(req);
      const { id } = idOf(req);
      const { workspaceId } = await resolve(user, id, 'view');
      const now = nowIso();
      const own = await db.query<Row>(`${SELECT} WHERE gs.${col} = $1 AND ${LIVE} ORDER BY gs.created_at`, [id, now]);
      const out = own.map((r) => mapShare(r, false));
      if (kind === 'sheet') {
        const inherited = await db.query<Row>(`${SELECT} WHERE gs.workspace_id = $1 AND ${LIVE} ORDER BY gs.created_at`, [workspaceId, now]);
        out.push(...inherited.map((r) => mapShare(r, true)));
      }
      return out;
    });

    app.post(base, async (req, reply) => {
      const user = currentUser(req);
      const { id } = idOf(req);
      const { access, name } = await resolve(user, id, 'share');
      const b = body<{ groupId: string; role: Role; expiresInDays: number | null }>(req);
      const groupId = requireString(b.groupId, 'groupId', 100);
      const group = (await db.query<{ id: string; name: string }>('SELECT id, name FROM groups WHERE id = $1', [groupId]))[0];
      if (!group) throw notFound('Group not found');
      if (!isRole(b.role)) throw badRequest('A valid role is required.');
      if (roleRank(b.role) > roleRank(GROUP_SHARE_MAX_ROLE)) throw badRequest('A group can be given at most the Admin role. Make people owners individually.');
      const expiresInDays = b.expiresInDays === undefined ? null : b.expiresInDays;
      const check = checkGrant({ granterRole: access.role, granterType: access.userType, granteeEmail: group.name, granteeType: 'internal', role: b.role, expiresInDays: expiresInDays ?? undefined });
      if (!check.ok) throw new HttpError(check.status, check.message, check.status === 403 ? 'policy_violation' : 'bad_request');
      const share = await db.tx(async (q) => {
        const existing = (await q.query<Row>(`SELECT * FROM group_shares WHERE ${col} = $1 AND group_id = $2 AND revoked_at IS NULL`, [id, groupId]))[0];
        if (existing && roleRank(existing.role as Role) > roleRank(access.role)) throw forbidden('You cannot change access that is higher than your own role.');
        const expiresAt = expiresInDays === null ? null : addDays(expiresInDays);
        let shareId: string;
        if (existing) {
          shareId = existing.id as string;
          await q.query('UPDATE group_shares SET role = $2, expires_at = $3, invited_by = $4 WHERE id = $1', [shareId, b.role, expiresAt, user.email]);
        } else {
          shareId = randomUUID();
          await q.query(`INSERT INTO group_shares (id, ${col}, group_id, role, invited_by, created_at, expires_at) VALUES ($1, $2, $3, $4, $5, $6, $7)`, [shareId, id, groupId, b.role, user.email, nowIso(), expiresAt]);
        }
        await writeAudit(q, [{ sheetId: target(id), action: 'share.group.grant', oldValue: (existing?.role as string) ?? null, newValue: `group:${group.name}:${b.role}`, userEmail: user.email }]);
        return mapShare((await q.query<Row>(`${SELECT} WHERE gs.id = $1`, [shareId]))[0], false);
      });
      req.log.info({ share: share.id, group: group.name, target: name }, 'shared with group');
      return reply.code(201).send(share);
    });

    app.patch(`${base}/:shareId`, async (req) => {
      const user = currentUser(req);
      const { id, shareId } = idOf(req);
      const { access } = await resolve(user, id, 'share');
      const b = body<{ role: Role; expiresInDays: number | null }>(req);
      return db.tx(async (q) => {
        const row = (await q.query<Row>(`SELECT * FROM group_shares WHERE id = $1 AND ${col} = $2 AND revoked_at IS NULL`, [shareId, id]))[0];
        if (!row) throw notFound('Share not found');
        if (roleRank(row.role as Role) > roleRank(access.role)) throw forbidden('You cannot change access that is higher than your own role.');
        const role = b.role ?? (row.role as Role);
        if (!isRole(role) || roleRank(role) > roleRank(GROUP_SHARE_MAX_ROLE)) throw badRequest('A group can be given at most the Admin role.');
        const days = b.expiresInDays === undefined ? undefined : b.expiresInDays;
        const check = checkGrant({ granterRole: access.role, granterType: access.userType, granteeEmail: 'group', granteeType: 'internal', role, expiresInDays: days ?? undefined });
        if (!check.ok) throw new HttpError(check.status, check.message, check.status === 403 ? 'policy_violation' : 'bad_request');
        const expiresAt = days === undefined ? isoOrNull(row.expires_at) : days === null ? null : addDays(days);
        await q.query('UPDATE group_shares SET role = $2, expires_at = $3 WHERE id = $1', [shareId, role, expiresAt]);
        await writeAudit(q, [{ sheetId: target(id), action: 'share.group.update', oldValue: row.role as string, newValue: role, userEmail: user.email }]);
        return mapShare((await q.query<Row>(`${SELECT} WHERE gs.id = $1`, [shareId]))[0], false);
      });
    });

    app.delete(`${base}/:shareId`, async (req, reply) => {
      const user = currentUser(req);
      const { id, shareId } = idOf(req);
      const { access } = await resolve(user, id, 'share');
      await db.tx(async (q) => {
        const row = (await q.query<Row>(`SELECT * FROM group_shares WHERE id = $1 AND ${col} = $2 AND revoked_at IS NULL`, [shareId, id]))[0];
        if (!row) throw notFound('Share not found');
        if (roleRank(row.role as Role) > roleRank(access.role)) throw forbidden('You cannot change access that is higher than your own role.');
        await q.query('UPDATE group_shares SET revoked_at = $2, revoked_by = $3 WHERE id = $1', [shareId, nowIso(), user.email]);
        await writeAudit(q, [{ sheetId: target(id), action: 'share.group.revoke', oldValue: row.role as string, userEmail: user.email }]);
      });
      return reply.code(204).send();
    });
  }
}

