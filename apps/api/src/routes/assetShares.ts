import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { DEFAULT_INVITE_EXPIRY_DAYS, checkGrant, classifyEmail, roleRank, type Role, type Share, type UserType } from '@gridworks/shared';
import { EMAIL_RE } from '../auth/index.js';
import type { AppContext } from '../context.js';
import { iso, isoOrNull, type Queryable } from '../db/index.js';
import { badRequest, forbidden, HttpError, notFound } from '../errors.js';
import { requireAsset, type AssetType } from '../services/assets.js';
import { defaultExternalInviteDays, enforceExternalPolicy, enforceExternalPolicyOnChange } from '../services/sharePolicy.js';
import { addDays, body, currentUser, nowIso } from './util.js';

function mapShare(r: Record<string, unknown>, assetId: string, inherited: boolean): Share {
  return {
    id: r.id as string,
    scope: inherited ? 'workspace' : (r.asset_type as 'report' | 'dashboard'),
    workspaceId: (r.workspace_id as string | null) ?? null,
    sheetId: null,
    email: r.email as string,
    role: r.role as Role,
    userType: r.user_type as UserType,
    invitedBy: r.invited_by as string,
    createdAt: iso(r.created_at),
    expiresAt: isoOrNull(r.expires_at),
    inherited,
  } as Share;
}

async function activeShares(q: Queryable, type: AssetType, assetId: string, workspaceId: string): Promise<Share[]> {
  const now = nowIso();
  const own = await q.query<Record<string, unknown>>(
    `SELECT * FROM asset_shares WHERE asset_type = $1 AND asset_id = $2 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > $3) ORDER BY created_at`,
    [type, assetId, now],
  );
  const ws = await q.query<Record<string, unknown>>(`SELECT * FROM shares WHERE workspace_id = $1 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > $2) ORDER BY created_at`, [workspaceId, now]);
  return [...own.map((r) => mapShare(r, assetId, false)), ...ws.map((r) => mapShare(r, assetId, true))];
}

async function granteeType(q: Queryable, email: string, internalDomains: string[]): Promise<UserType> {
  if (classifyEmail(email, internalDomains) === 'external') return 'external';
  const u = await q.query<{ user_type: UserType }>('SELECT user_type FROM users WHERE email = $1', [email]);
  return u[0]?.user_type === 'external' ? 'external' : 'internal';
}

function enforce(result: ReturnType<typeof checkGrant>) {
  if (!result.ok) throw new HttpError(result.status, result.message, result.status === 403 ? 'policy_violation' : 'bad_request');
}

/** Sharing for reports and dashboards: `/api/{reports|dashboards}/:id/shares`. Same rules as sheet shares. */
export function assetShareRoutes(app: FastifyInstance, ctx: AppContext) {
  const { db, cfg } = ctx;

  for (const type of ['report', 'dashboard'] as const) {
    const base = `/api/${type}s/:id/shares`;
    const idOf = (req: { params: unknown }) => req.params as { id: string; shareId?: string };

    app.get(base, async (req) => {
      const { asset } = await requireAsset(db, currentUser(req), type, idOf(req).id, 'view');
      return activeShares(db, type, asset.id, asset.workspaceId);
    });

    app.post(base, async (req, reply) => {
      const user = currentUser(req);
      const { asset, role: myRole, userType } = await requireAsset(db, user, type, idOf(req).id, 'share');
      const access = { role: myRole as Role, userType };
      const b = body<{ email: string; role: Role; expiresInDays: number | null; message: string }>(req);
      const email = String(b.email ?? '').trim().toLowerCase();
      if (!EMAIL_RE.test(email)) throw badRequest('A valid email is required.');
      const gType = await granteeType(db, email, cfg.internalDomains);
      const role = b.role as Role;
      if (b.expiresInDays === null && gType === 'external') throw badRequest('Invitations for external collaborators must expire.');
      const expiresInDays = b.expiresInDays === null ? null : (b.expiresInDays ?? (gType === 'external' ? await defaultExternalInviteDays(db) : DEFAULT_INVITE_EXPIRY_DAYS));
      enforce(checkGrant({ granterRole: access.role, granterType: access.userType, granteeEmail: email, granteeType: gType, role, expiresInDays }));
      await enforceExternalPolicy(db, { email, granteeType: gType, role, expiresInDays });

      const share = await db.tx(async (q) => {
        const existing = await q.query<Record<string, unknown>>(`SELECT * FROM asset_shares WHERE asset_type = $1 AND asset_id = $2 AND email = $3 AND revoked_at IS NULL`, [type, asset.id, email]);
        if (existing[0] && roleRank(existing[0].role as Role) > roleRank(access.role)) throw forbidden('You cannot change access for someone with a higher role than yours.');
        const expiresAt = expiresInDays === null ? null : addDays(expiresInDays);
        if (existing[0]) {
          if (existing[0].role === 'owner' && role !== 'owner' && (await ownerCount(q, type, asset.id)) <= 1) throw badRequest('Cannot change the last owner. Add another owner first.');
          await q.query('UPDATE asset_shares SET role = $2, user_type = $3, expires_at = $4, invited_by = $5 WHERE id = $1', [existing[0].id, role, gType, expiresAt, user.email]);
        } else {
          await q.query(`INSERT INTO asset_shares (id, asset_type, asset_id, email, role, user_type, invited_by, created_at, expires_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [randomUUID(), type, asset.id, email, role, gType, user.email, nowIso(), expiresAt]);
        }
        const row = await q.query<Record<string, unknown>>(`SELECT * FROM asset_shares WHERE asset_type = $1 AND asset_id = $2 AND email = $3 AND revoked_at IS NULL`, [type, asset.id, email]);
        return mapShare(row[0], asset.id, false);
      });

      await ctx.email
        .send({
          to: email,
          subject: `${user.displayName} shared the ${type} "${asset.name}" with you (GridWorks)`,
          text: `${user.displayName} (${user.email}) gave you ${role} access to the ${type} "${asset.name}". You only see rows from sheets you can already access.${b.message ? `\n\n"${String(b.message).slice(0, 1000)}"` : ''}\n\nOpen: ${cfg.publicBaseUrl}/${type}s/${asset.id}`,
        })
        .catch((e) => req.log.warn({ err: e }, 'invitation email failed'));
      return reply.code(201).send(share);
    });

    app.patch(`${base}/:shareId`, async (req) => {
      const user = currentUser(req);
      const { id, shareId } = idOf(req);
      const { asset, role: myRole, userType } = await requireAsset(db, user, type, id, 'share');
      const b = body<{ role: Role; expiresInDays: number | null }>(req);
      return db.tx(async (q) => {
        const row = (await q.query<Record<string, unknown>>(`SELECT * FROM asset_shares WHERE id = $1 AND asset_type = $2 AND asset_id = $3 AND revoked_at IS NULL`, [shareId, type, id]))[0];
        if (!row) throw notFound('Share not found');
        const current = mapShare(row, id, false);
        if (roleRank(current.role) > roleRank(myRole)) throw forbidden('You cannot change access for someone with a higher role than yours.');
        const role = b.role ?? current.role;
        if (b.expiresInDays === null && current.userType === 'external') throw badRequest('Invitations for external collaborators must expire.');
        enforce(checkGrant({ granterRole: myRole as Role, granterType: userType, granteeEmail: current.email, granteeType: current.userType, role, expiresInDays: b.expiresInDays ?? undefined }));
        if (current.role === 'owner' && role !== 'owner' && (await ownerCount(q, type, asset.id)) <= 1) throw badRequest('Cannot change the last owner.');
        const expiresAt = b.expiresInDays === undefined ? current.expiresAt : b.expiresInDays === null ? null : addDays(b.expiresInDays);
        await enforceExternalPolicyOnChange(q, { email: current.email, granteeType: current.userType, role, expiresInDays: b.expiresInDays }, current, expiresAt);
        await q.query('UPDATE asset_shares SET role = $2, expires_at = $3 WHERE id = $1', [shareId, role, expiresAt]);
        return mapShare((await q.query<Record<string, unknown>>('SELECT * FROM asset_shares WHERE id = $1', [shareId]))[0], id, false);
      });
    });

    app.delete(`${base}/:shareId`, async (req, reply) => {
      const user = currentUser(req);
      const { id, shareId } = idOf(req);
      const { asset, role: myRole } = await requireAsset(db, user, type, id, 'share');
      await db.tx(async (q) => {
        const row = (await q.query<Record<string, unknown>>(`SELECT * FROM asset_shares WHERE id = $1 AND asset_type = $2 AND asset_id = $3 AND revoked_at IS NULL`, [shareId, type, id]))[0];
        if (!row) throw notFound('Share not found');
        if (roleRank(row.role as Role) > roleRank(myRole)) throw forbidden('You cannot revoke access for someone with a higher role than yours.');
        if (row.role === 'owner' && (await ownerCount(q, type, asset.id)) <= 1) throw badRequest('Cannot revoke the last owner.');
        await q.query('UPDATE asset_shares SET revoked_at = $2, revoked_by = $3 WHERE id = $1', [shareId, nowIso(), user.email]);
      });
      return reply.code(204).send();
    });
  }

  async function ownerCount(q: Queryable, type: AssetType, assetId: string): Promise<number> {
    const rows = await q.query(`SELECT 1 FROM asset_shares WHERE asset_type = $1 AND asset_id = $2 AND role = 'owner' AND revoked_at IS NULL`, [type, assetId]);
    return rows.length;
  }
}
