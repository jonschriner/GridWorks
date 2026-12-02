import type { FastifyInstance, FastifyReply } from 'fastify';
import { LICENSE_TYPES, type AdminUser, type AssetKind, type LicenseType, type PolicyEnforcementResult, type UserType } from '@gridworks/shared';
import type { AppContext } from '../context.js';
import type { Queryable } from '../db/index.js';
import { badRequest, conflict, notFound } from '../errors.js';
import { accessReportCsv, buildAccessReport, type AccessFilter } from '../services/accessReport.js';
import { isConfigAdmin, requireSystemAdmin } from '../services/adminIdentity.js';
import { activeAdminCount, getAdminUser, listAdminUsers } from '../services/adminUsers.js';
import { exportAuditCsv, purgeAudit, queryAudit, type AuditFilter } from '../services/auditQuery.js';
import { getPolicies, savePolicies, writeOrgAudit } from '../services/orgSettings.js';
import { listOwned, transferOwnership } from '../services/ownership.js';
import { applyPolicyToExistingShares } from '../services/sharePolicy.js';
import { buildUsageStats } from '../services/usageStats.js';
import { body, currentUser, nowIso, params, query } from './util.js';

type Q = Record<string, string | undefined>;

function int(v: string | undefined, name: string, min: number, max: number): number | undefined {
  if (v === undefined || v === '') return undefined;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw badRequest(`${name} must be a whole number from ${min} to ${max}.`);
  return n;
}

function flag(v: string | undefined, name: string): boolean | undefined {
  if (v === undefined || v === '') return undefined;
  if (v !== 'true' && v !== 'false') throw badRequest(`${name} must be true or false.`);
  return v === 'true';
}

function oneOf<T extends string>(v: string | undefined, name: string, allowed: readonly T[]): T | undefined {
  if (v === undefined || v === '') return undefined;
  if (!(allowed as readonly string[]).includes(v)) throw badRequest(`${name} must be one of: ${allowed.join(', ')}.`);
  return v as T;
}

function when(v: string | undefined, name: string, endOfDay = false): string | undefined {
  if (!v) return undefined;
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(v);
  const t = Date.parse(dateOnly ? `${v}T${endOfDay ? '23:59:59.999' : '00:00:00.000'}Z` : v);
  if (Number.isNaN(t)) throw badRequest(`${name} must be a date (YYYY-MM-DD) or ISO timestamp.`);
  return new Date(t).toISOString();
}

function accessFilter(qs: Q): AccessFilter {
  return {
    type: oneOf<AssetKind>(qs.type, 'type', ['sheet', 'report', 'dashboard']),
    q: qs.q,
    workspaceId: qs.workspaceId || undefined,
    owner: qs.owner,
    user: qs.user,
    external: flag(qs.external, 'external'),
    expiringDays: int(qs.expiringDays, 'expiringDays', 1, 3650),
    publicForm: flag(qs.publicForm, 'publicForm'),
    sort: oneOf(qs.sort, 'sort', ['name', 'modified', 'rows', 'external', 'type'] as const),
    dir: oneOf(qs.dir, 'dir', ['asc', 'desc'] as const),
    limit: int(qs.limit, 'limit', 1, 500),
    offset: int(qs.offset, 'offset', 0, 10_000_000),
  };
}

function auditFilter(qs: Q): AuditFilter {
  return {
    from: when(qs.from, 'from'),
    to: when(qs.to, 'to', true),
    user: qs.user,
    action: qs.action,
    target: qs.target,
    q: qs.q,
    source: oneOf(qs.source, 'source', ['data', 'admin'] as const),
    limit: int(qs.limit, 'limit', 1, 500),
    offset: int(qs.offset, 'offset', 0, 10_000_000),
  };
}

function sendCsv(reply: FastifyReply, name: string, csv: string, extra: Record<string, string> = {}) {
  reply.header('content-type', 'text/csv; charset=utf-8').header('content-disposition', `attachment; filename="${name}-${nowIso().slice(0, 10)}.csv"`).header('cache-control', 'no-store');
  for (const [k, v] of Object.entries(extra)) reply.header(k, v);
  return reply.send(csv);
}

/**
 * Admin Center API. Every route sits behind one guard that runs before parameters or bodies are
 * looked at, and answers non-admins with the same 403 whatever they asked for.
 */
export function adminRoutes(app: FastifyInstance, ctx: AppContext) {
  const { db, cfg } = ctx;

  app.register(
    async (admin) => {
      admin.addHook('onRequest', async (req) => {
        requireSystemAdmin(req);
      });
      admin.addHook('onSend', async (_req, reply, payload) => {
        reply.header('cache-control', 'no-store');
        return payload;
      });

      /* ---------- users ---------- */

      admin.get('/users', async (req) => {
        const qs = query<Q>(req);
        const admins = qs.admin === undefined || qs.admin === '' ? undefined : flag(qs.admin, 'admin');
        return listAdminUsers(
          db,
          {
            q: qs.q,
            type: oneOf<UserType>(qs.type, 'type', ['internal', 'external']),
            status: oneOf(qs.status, 'status', ['active', 'deactivated'] as const),
            license: oneOf<LicenseType>(qs.license, 'license', LICENSE_TYPES),
            admin: admins,
            sort: oneOf(qs.sort, 'sort', ['email', 'name', 'type', 'lastSeen', 'created'] as const),
            dir: oneOf(qs.dir, 'dir', ['asc', 'desc'] as const),
            limit: int(qs.limit, 'limit', 1, 500),
            offset: int(qs.offset, 'offset', 0, 10_000_000),
          },
          cfg.systemAdmins,
        );
      });

      const loadUser = async (q: Queryable, id: string): Promise<AdminUser> => {
        const u = await getAdminUser(q, id, cfg.systemAdmins);
        if (!u) throw notFound('User not found');
        return u;
      };

      /** The recipient of a transfer must be an active internal account that has signed in before. */
      const loadRecipient = async (q: Queryable, email: unknown, not: AdminUser): Promise<AdminUser> => {
        const e = typeof email === 'string' ? email.trim().toLowerCase() : '';
        if (!e) throw badRequest('toEmail is required.');
        const row = (await q.query<{ id: string }>('SELECT id FROM users WHERE email = $1', [e]))[0];
        if (!row) throw badRequest(`${e} has not signed in to GridWorks yet, so they cannot receive ownership.`);
        const to = await loadUser(q, row.id);
        if (to.id === not.id) throw badRequest('Choose a different user to receive ownership.');
        if (to.userType !== 'internal') throw badRequest('Ownership can only be transferred to internal users.');
        if (!to.active) throw badRequest(`${e} is deactivated and cannot receive ownership.`);
        return to;
      };

      const sourceAccessOf = (v: unknown): 'remove' | 'admin' => {
        if (v === undefined || v === null || v === 'remove') return 'remove';
        if (v === 'admin') return 'admin';
        throw badRequest('sourceAccess must be "remove" or "admin".');
      };

      admin.get('/users/:id', async (req) => {
        const user = await loadUser(db, params<{ id: string }>(req).id);
        return { user, owned: await listOwned(db, user.email) };
      });

      admin.patch('/users/:id', async (req) => {
        const actor = currentUser(req);
        const { id } = params<{ id: string }>(req);
        const b = body<{ licenseType: LicenseType | null; isSystemAdmin: boolean }>(req);
        const unknown = Object.keys(b).filter((k) => k !== 'licenseType' && k !== 'isSystemAdmin');
        if (unknown.length) throw badRequest(`Unknown field: ${unknown[0]}.`);
        return db.tx(async (q) => {
          const target = await loadUser(q, id);
          const changes: Record<string, unknown> = {};
          if (b.licenseType !== undefined) {
            if (b.licenseType !== null && !LICENSE_TYPES.includes(b.licenseType)) throw badRequest(`licenseType must be one of: ${LICENSE_TYPES.join(', ')} (or null for the default).`);
            await q.query('UPDATE users SET license_type = $2 WHERE id = $1', [id, b.licenseType]);
            changes.licenseType = { from: target.licenseOverride, to: b.licenseType };
          }
          if (b.isSystemAdmin !== undefined) {
            if (typeof b.isSystemAdmin !== 'boolean') throw badRequest('isSystemAdmin must be true or false.');
            if (b.isSystemAdmin && target.userType !== 'internal') throw badRequest('Only internal users can be system administrators.');
            if (b.isSystemAdmin && !target.active) throw badRequest('Reactivate this user before making them a system administrator.');
            if (!b.isSystemAdmin) {
              if (isConfigAdmin(cfg, target.email)) throw badRequest('This user is listed in SYSTEM_ADMINS. Remove them from that setting to revoke admin rights.');
              if (target.isSystemAdmin && (await activeAdminCount(q, cfg.systemAdmins, target.id)) === 0) throw badRequest('There must always be at least one active system administrator.');
            }
            await q.query('UPDATE users SET is_system_admin = $2 WHERE id = $1', [id, b.isSystemAdmin]);
            changes.isSystemAdmin = { from: target.adminSource === 'granted', to: b.isSystemAdmin };
          }
          if (Object.keys(changes).length) await writeOrgAudit(q, { actor: actor.email, action: 'user.update', targetType: 'user', targetId: id, targetLabel: target.email, details: changes });
          return loadUser(q, id);
        });
      });

      admin.post('/users/:id/deactivate', async (req) => {
        const actor = currentUser(req);
        const { id } = params<{ id: string }>(req);
        const b = body<{ transferTo: string; sourceAccess: string }>(req);
        const res = await db.tx(async (q) => {
          const target = await loadUser(q, id);
          if (target.email === actor.email) throw badRequest('You cannot deactivate your own account.');
          if (target.isSystemAdmin) throw badRequest('Remove this user’s system administrator rights before deactivating them.');
          if (!target.active) throw conflict('This user is already deactivated.');
          let transfer = null;
          if (b.transferTo !== undefined && b.transferTo !== null && b.transferTo !== '') {
            const to = await loadRecipient(q, b.transferTo, target);
            transfer = await transferOwnership(q, { from: target.email, to: to.email, actor: actor.email, sourceAccess: sourceAccessOf(b.sourceAccess) });
          }
          await q.query('UPDATE users SET deactivated_at = $2, deactivated_by = $3 WHERE id = $1', [id, nowIso(), actor.email]);
          await writeOrgAudit(q, { actor: actor.email, action: 'user.deactivate', targetType: 'user', targetId: id, targetLabel: target.email, details: transfer ? { transfer } : undefined });
          return { user: await loadUser(q, id), transfer };
        });
        return res;
      });

      admin.post('/users/:id/reactivate', async (req) => {
        const actor = currentUser(req);
        const { id } = params<{ id: string }>(req);
        return db.tx(async (q) => {
          const target = await loadUser(q, id);
          if (target.active) throw conflict('This user is already active.');
          await q.query('UPDATE users SET deactivated_at = NULL, deactivated_by = NULL WHERE id = $1', [id]);
          await writeOrgAudit(q, { actor: actor.email, action: 'user.reactivate', targetType: 'user', targetId: id, targetLabel: target.email });
          return loadUser(q, id);
        });
      });

      admin.post('/users/:id/transfer-ownership', async (req) => {
        const actor = currentUser(req);
        const { id } = params<{ id: string }>(req);
        const b = body<{ toEmail: string; sourceAccess: string }>(req);
        const { transfer, to } = await db.tx(async (q) => {
          const target = await loadUser(q, id);
          const to = await loadRecipient(q, b.toEmail, target);
          const transfer = await transferOwnership(q, { from: target.email, to: to.email, actor: actor.email, sourceAccess: sourceAccessOf(b.sourceAccess) });
          await writeOrgAudit(q, { actor: actor.email, action: 'user.transfer_ownership', targetType: 'user', targetId: id, targetLabel: target.email, details: transfer });
          return { transfer, to };
        });
        const n = transfer.sheets + transfer.workspaces + transfer.reports + transfer.dashboards;
        if (n > 0) {
          await ctx.email
            .send({
              to: to.email,
              subject: `${n} item${n === 1 ? '' : 's'} transferred to you (GridWorks)`,
              text: `${actor.displayName} (${actor.email}) transferred ownership from ${transfer.from} to you: ${transfer.workspaces} workspace(s), ${transfer.sheets} sheet(s), ${transfer.reports} report(s), ${transfer.dashboards} dashboard(s).\n\nOpen: ${cfg.publicBaseUrl}/`,
            })
            .catch((e) => req.log.warn({ err: e }, 'ownership email failed'));
        }
        return transfer;
      });

      /* ---------- sheet access report ---------- */

      admin.get('/access-report', async (req) => buildAccessReport(db, accessFilter(query<Q>(req))));

      admin.get('/access-report/export.csv', async (req, reply) => {
        const actor = currentUser(req);
        const f = accessFilter(query<Q>(req));
        const report = await buildAccessReport(db, f, { paged: false });
        await writeOrgAudit(db, { actor: actor.email, action: 'export.access_report', details: { filters: query<Q>(req), assets: report.total } });
        return sendCsv(reply, 'sheet-access-report', accessReportCsv(report.items));
      });

      /* ---------- plan usage ---------- */

      admin.get('/stats', async (req) => buildUsageStats(db, cfg.systemAdmins, int(query<Q>(req).days, 'days', 7, 365) ?? 30));

      /* ---------- policies ---------- */

      admin.get('/policies', async () => ({ ...(await getPolicies(db)), internalDomains: cfg.internalDomains }));

      admin.put('/policies', async (req) => {
        const actor = currentUser(req);
        const { after } = await db.tx(async (q) => {
          const r = await savePolicies(q, req.body, actor.email, cfg.internalDomains);
          await writeOrgAudit(q, { actor: actor.email, action: 'policy.update', targetType: 'policy', details: { before: r.before, after: r.after } });
          return r;
        });
        return { ...after, internalDomains: cfg.internalDomains };
      });

      admin.post('/policies/enforce', async (req) => {
        const actor = currentUser(req);
        const dryRun = body<{ dryRun: boolean }>(req).dryRun !== false;
        return db.tx(async (q): Promise<PolicyEnforcementResult> => {
          const r = await applyPolicyToExistingShares(q, actor.email, dryRun);
          if (!dryRun) await writeOrgAudit(q, { actor: actor.email, action: 'policy.enforce_existing', targetType: 'policy', details: { revoked: r.revoked, downgraded: r.downgraded } });
          return r;
        });
      });

      /* ---------- audit log ---------- */

      admin.get('/audit', async (req) => {
        const page = await queryAudit(db, auditFilter(query<Q>(req)));
        return { ...page, retentionDays: (await getPolicies(db)).auditRetentionDays };
      });

      admin.get('/audit/export.csv', async (req, reply) => {
        const actor = currentUser(req);
        const out = await exportAuditCsv(db, auditFilter(query<Q>(req)));
        await writeOrgAudit(db, { actor: actor.email, action: 'export.audit_log', details: { filters: query<Q>(req), rows: out.rows, truncated: out.truncated } });
        return sendCsv(reply, 'audit-log', out.csv, { 'x-export-truncated': String(out.truncated) });
      });

      admin.post('/audit/purge', async (req) => {
        const actor = currentUser(req);
        const dryRun = body<{ dryRun: boolean }>(req).dryRun !== false;
        const days = (await getPolicies(db)).auditRetentionDays;
        if (days === null) throw badRequest('No retention period is set; the audit log is kept forever. Set one under Policies first.');
        const cutoff = new Date(Date.now() - days * 86_400_000).toISOString();
        const r = await purgeAudit(db, cutoff, dryRun);
        if (!dryRun) await writeOrgAudit(db, { actor: actor.email, action: 'audit.purge', details: { olderThan: cutoff, retentionDays: days, ...r } });
        return { dryRun, cutoff, retentionDays: days, deleted: r };
      });
    },
    { prefix: '/api/admin' },
  );
}
