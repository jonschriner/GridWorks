import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import {
  DEFAULT_INVITE_EXPIRY_DAYS,
  checkGrant,
  classifyEmail,
  roleRank,
  type Role,
  type Share,
  type UserType,
} from '@gridworks/shared';
import type { AuthUser } from '../auth/index.js';
import { EMAIL_RE } from '../auth/index.js';
import type { AppContext } from '../context.js';
import { iso, isoOrNull, type Queryable } from '../db/index.js';
import { badRequest, forbidden, HttpError, notFound } from '../errors.js';
import { effectiveAccess, getSheetRecord, requireSheet, requireWorkspace } from '../services/access.js';
import { writeAudit } from '../services/audit.js';
import { defaultExternalInviteDays, enforceExternalPolicy, enforceExternalPolicyOnChange } from '../services/sharePolicy.js';
import { addDays, body, currentUser, nowIso } from './util.js';

type Scope = { kind: 'sheet'; sheetId: string; workspaceId: string } | { kind: 'workspace'; workspaceId: string };

function mapShare(r: Record<string, unknown>, inherited = false): Share {
  return {
    id: r.id as string,
    scope: r.sheet_id ? 'sheet' : 'workspace',
    workspaceId: (r.workspace_id as string | null) ?? null,
    sheetId: (r.sheet_id as string | null) ?? null,
    email: r.email as string,
    role: r.role as Role,
    userType: r.user_type as UserType,
    invitedBy: r.invited_by as string,
    createdAt: iso(r.created_at),
    expiresAt: isoOrNull(r.expires_at),
    inherited,
  };
}

async function activeShares(q: Queryable, scope: Scope): Promise<Share[]> {
  const now = nowIso();
  const cond = '(expires_at IS NULL OR expires_at > $2) AND revoked_at IS NULL';
  const ws = await q.query<Record<string, unknown>>(`SELECT * FROM shares WHERE workspace_id = $1 AND ${cond} ORDER BY created_at`, [scope.workspaceId, now]);
  if (scope.kind === 'workspace') return ws.map((r) => mapShare(r));
  const sh = await q.query<Record<string, unknown>>(`SELECT * FROM shares WHERE sheet_id = $1 AND ${cond} ORDER BY created_at`, [scope.sheetId, now]);
  return [...sh.map((r) => mapShare(r)), ...ws.map((r) => mapShare(r, true))];
}

/** A grantee is external if their email domain is external OR they have ever signed in as external. */
async function granteeType(q: Queryable, email: string, internalDomains: string[]): Promise<UserType> {
  if (classifyEmail(email, internalDomains) === 'external') return 'external';
  const u = await q.query<{ user_type: UserType }>('SELECT user_type FROM users WHERE email = $1', [email]);
  return u[0]?.user_type === 'external' ? 'external' : 'internal';
}

function enforce(result: ReturnType<typeof checkGrant>) {
  if (!result.ok) throw new HttpError(result.status, result.message, result.status === 403 ? 'policy_violation' : 'bad_request');
}

export function shareRoutes(app: FastifyInstance, ctx: AppContext) {
  const { db, cfg } = ctx;

  async function resolveScope(user: AuthUser, kind: 'sheet' | 'workspace', id: string, capability: 'view' | 'share') {
    if (kind === 'sheet') {
      const access = await requireSheet(db, user, id, capability);
      return { scope: { kind, sheetId: id, workspaceId: access.sheet.workspaceId } as Scope, access, targetName: access.sheet.name };
    }
    const access = await requireWorkspace(db, user, id, capability);
    return { scope: { kind, workspaceId: id } as Scope, access, targetName: access.workspace.name };
  }

  async function ownerCount(q: Queryable, scope: Scope): Promise<number> {
    const shares = await activeShares(q, scope);
    return shares.filter((s) => s.role === 'owner' && !s.inherited).length;
  }

  for (const kind of ['sheet', 'workspace'] as const) {
    const base = kind === 'sheet' ? '/api/sheets/:sheetId/shares' : '/api/workspaces/:workspaceId/shares';
    const idOf = (req: { params: unknown }) => {
      const p = req.params as { sheetId?: string; workspaceId?: string; shareId?: string };
      return { id: (kind === 'sheet' ? p.sheetId : p.workspaceId) as string, shareId: p.shareId as string };
    };

    app.get(base, async (req) => {
      const user = currentUser(req);
      const { id } = idOf(req);
      const { scope } = await resolveScope(user, kind, id, 'view');
      return activeShares(db, scope);
    });

    app.post(base, async (req, reply) => {
      const user = currentUser(req);
      const { id } = idOf(req);
      // Policy check happens before anything else so external users always get a clear 403.
      const sheetOrWs = kind === 'sheet' ? await getSheetRecord(db, id) : (await db.query<{ id: string }>('SELECT id FROM workspaces WHERE id = $1', [id]))[0];
      if (!sheetOrWs) throw notFound();
      const pre = await effectiveAccess(db, user, kind === 'sheet' ? { sheetId: id, workspaceId: (sheetOrWs as unknown as { workspaceId: string }).workspaceId } : { workspaceId: id });
      if (!pre.role) throw notFound();
      if (pre.userType === 'external') throw forbidden('External collaborators cannot share or manage access.');
      const { scope, access, targetName } = await resolveScope(user, kind, id, 'share');

      const b = body<{ email: string; role: Role; expiresInDays: number | null; message: string }>(req);
      const email = String(b.email ?? '').trim().toLowerCase();
      if (!EMAIL_RE.test(email)) throw badRequest('A valid email is required.');
      const gType = await granteeType(db, email, cfg.internalDomains);
      const role = b.role as Role;
      const expiresInDays = b.expiresInDays === null && gType === 'internal' ? null : b.expiresInDays ?? (gType === 'external' ? await defaultExternalInviteDays(db) : DEFAULT_INVITE_EXPIRY_DAYS);
      if (b.expiresInDays === null && gType === 'external') throw badRequest('Invitations for external collaborators must expire.');
      enforce(checkGrant({ granterRole: access.role, granterType: access.userType, granteeEmail: email, granteeType: gType, role, expiresInDays }));
      await enforceExternalPolicy(db, { email, granteeType: gType, role, expiresInDays });

      const share = await db.tx(async (q) => {
        const col = kind === 'sheet' ? 'sheet_id' : 'workspace_id';
        const existing = await q.query<Record<string, unknown>>(`SELECT * FROM shares WHERE ${col} = $1 AND email = $2 AND revoked_at IS NULL`, [id, email]);
        if (existing[0] && roleRank(existing[0].role as Role) > roleRank(access.role)) {
          throw forbidden('You cannot change access for someone with a higher role than yours.');
        }
        const expiresAt = expiresInDays === null ? null : addDays(expiresInDays);
        const now = nowIso();
        if (existing[0]) {
          if (existing[0].role === 'owner' && role !== 'owner' && (await ownerCount(q, scope)) <= 1) {
            throw badRequest('Cannot change the last owner. Add another owner first.');
          }
          await q.query('UPDATE shares SET role = $2, user_type = $3, expires_at = $4, invited_by = $5 WHERE id = $1', [existing[0].id, role, gType, expiresAt, user.email]);
        } else {
          await q.query(
            `INSERT INTO shares (id, ${col}, email, role, user_type, invited_by, created_at, expires_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
            [randomUUID(), id, email, role, gType, user.email, now, expiresAt],
          );
        }
        await writeAudit(q, [{ sheetId: kind === 'sheet' ? id : `workspace:${id}`, action: 'share.grant', oldValue: (existing[0]?.role as string) ?? null, newValue: `${email}:${role}`, userEmail: user.email }]);
        const row = await q.query<Record<string, unknown>>(`SELECT * FROM shares WHERE ${col} = $1 AND email = $2 AND revoked_at IS NULL`, [id, email]);
        return mapShare(row[0]);
      });

      const link = kind === 'sheet' ? `${cfg.publicBaseUrl}/sheets/${id}` : `${cfg.publicBaseUrl}/`;
      await ctx.email
        .send({
          to: email,
          subject: `${user.displayName} shared "${targetName}" with you (GridWorks)`,
          text: `${user.displayName} (${user.email}) gave you ${role} access to "${targetName}".${
            share.expiresAt ? ` Access expires ${share.expiresAt.slice(0, 10)}.` : ''
          }${b.message ? `\n\n"${String(b.message).slice(0, 1000)}"` : ''}\n\nOpen: ${link}`,
        })
        .catch((e) => req.log.warn({ err: e }, 'invitation email failed'));
      await ctx.notifications.shared({ kind, id, name: targetName, grantee: email, granter: user, role }).catch((e) => req.log.warn({ err: e }, 'share notification failed'));
      return reply.code(201).send(share);
    });

    app.patch(`${base}/:shareId`, async (req) => {
      const user = currentUser(req);
      const { id, shareId } = idOf(req);
      const { scope, access } = await resolveScope(user, kind, id, 'share');
      const b = body<{ role: Role; expiresInDays: number | null }>(req);
      return db.tx(async (q) => {
        const col = kind === 'sheet' ? 'sheet_id' : 'workspace_id';
        const row = (await q.query<Record<string, unknown>>(`SELECT * FROM shares WHERE id = $1 AND ${col} = $2 AND revoked_at IS NULL`, [shareId, id]))[0];
        if (!row) throw notFound('Share not found');
        const current = mapShare(row);
        if (roleRank(current.role) > roleRank(access.role)) throw forbidden('You cannot change access for someone with a higher role than yours.');
        const role = b.role ?? current.role;
        const expiresInDays = b.expiresInDays === undefined ? undefined : b.expiresInDays;
        if (expiresInDays === null && current.userType === 'external') throw badRequest('Invitations for external collaborators must expire.');
        enforce(checkGrant({ granterRole: access.role, granterType: access.userType, granteeEmail: current.email, granteeType: current.userType, role, expiresInDays: expiresInDays ?? undefined }));
        if (current.role === 'owner' && role !== 'owner' && (await ownerCount(q, scope)) <= 1) throw badRequest('Cannot change the last owner.');
        const expiresAt = expiresInDays === undefined ? current.expiresAt : expiresInDays === null ? null : addDays(expiresInDays);
        await enforceExternalPolicyOnChange(q, { email: current.email, granteeType: current.userType, role, expiresInDays }, current, expiresAt);
        await q.query('UPDATE shares SET role = $2, expires_at = $3 WHERE id = $1', [shareId, role, expiresAt]);
        await writeAudit(q, [{ sheetId: kind === 'sheet' ? id : `workspace:${id}`, action: 'share.update', oldValue: `${current.email}:${current.role}`, newValue: `${current.email}:${role}`, userEmail: user.email }]);
        return mapShare((await q.query<Record<string, unknown>>('SELECT * FROM shares WHERE id = $1', [shareId]))[0]);
      });
    });

    app.delete(`${base}/:shareId`, async (req, reply) => {
      const user = currentUser(req);
      const { id, shareId } = idOf(req);
      const { scope, access } = await resolveScope(user, kind, id, 'share');
      await db.tx(async (q) => {
        const col = kind === 'sheet' ? 'sheet_id' : 'workspace_id';
        const row = (await q.query<Record<string, unknown>>(`SELECT * FROM shares WHERE id = $1 AND ${col} = $2 AND revoked_at IS NULL`, [shareId, id]))[0];
        if (!row) throw notFound('Share not found');
        const current = mapShare(row);
        if (roleRank(current.role) > roleRank(access.role)) throw forbidden('You cannot revoke access for someone with a higher role than yours.');
        if (current.role === 'owner' && (await ownerCount(q, scope)) <= 1) throw badRequest('Cannot revoke the last owner.');
        await q.query('UPDATE shares SET revoked_at = $2, revoked_by = $3 WHERE id = $1', [shareId, nowIso(), user.email]);
        await writeAudit(q, [{ sheetId: kind === 'sheet' ? id : `workspace:${id}`, action: 'share.revoke', oldValue: `${current.email}:${current.role}`, userEmail: user.email }]);
      });
      return reply.code(204).send();
    });
  }
}
