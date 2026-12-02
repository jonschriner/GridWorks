import type { AppContext } from '../context.js';
import type { AuthUser } from '../auth/index.js';
import { bool } from '../db/index.js';
import { forbidden } from '../errors.js';
import type { FastifyRequest } from 'fastify';

export const isConfigAdmin = (cfg: { systemAdmins: string[] }, email: string) => cfg.systemAdmins.includes(email.toLowerCase());

/**
 * Resolve per-request account state that must never be served from the sign-in cache:
 * deactivated accounts are refused immediately and system-admin status is current.
 * Outside collaborators are never system administrators, whatever the stored flag says.
 */
export async function identify(ctx: AppContext, user: AuthUser): Promise<AuthUser> {
  const row = (await ctx.db.query<{ is_system_admin: unknown; deactivated_at: unknown }>('SELECT is_system_admin, deactivated_at FROM users WHERE id = $1', [user.id]))[0];
  if (row?.deactivated_at) throw forbidden('This account has been deactivated. Contact a system administrator.');
  const isSystemAdmin = user.userType === 'internal' && (isConfigAdmin(ctx.cfg, user.email) || bool(row?.is_system_admin));
  return { ...user, isSystemAdmin };
}

/** The same message for every failure, so a non-admin learns nothing about what exists behind /api/admin. */
export function requireSystemAdmin(req: FastifyRequest): AuthUser {
  if (!req.user) throw forbidden('System administrator access is required.');
  if (!req.user.isSystemAdmin) throw forbidden('System administrator access is required.');
  return req.user;
}
