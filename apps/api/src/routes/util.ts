import type { FastifyRequest } from 'fastify';
import type { AuthUser } from '../auth/index.js';
import { badRequest, unauthorized } from '../errors.js';

export function currentUser(req: FastifyRequest): AuthUser {
  if (!req.user) throw unauthorized();
  return req.user;
}

export function params<T>(req: FastifyRequest): T {
  return req.params as T;
}

export function query<T>(req: FastifyRequest): T {
  return (req.query ?? {}) as T;
}

export function body<T>(req: FastifyRequest): Partial<T> {
  const b = req.body;
  if (b === undefined || b === null) return {};
  if (typeof b !== 'object' || Array.isArray(b) || Buffer.isBuffer(b)) throw badRequest('Expected a JSON object body.');
  return b as Partial<T>;
}

export function requireString(v: unknown, name: string, max = 500): string {
  if (typeof v !== 'string' || !v.trim()) throw badRequest(`${name} is required.`);
  const s = v.trim();
  if (s.length > max) throw badRequest(`${name} is too long (max ${max}).`);
  return s;
}

export const nowIso = () => new Date().toISOString();
export const addDays = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();
