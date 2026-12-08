import { applySchedule } from '../services/schedule.js';
import { createHmac, randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { FormDefinition, FormDraft, FormRecord, FormSettings } from '@gridworks/shared';
import type { AppContext } from '../context.js';
import type { Queryable } from '../db/index.js';
import { badRequest, forbidden, HttpError, notFound } from '../errors.js';
import { requireSheet } from '../services/access.js';
import { identify } from '../services/adminIdentity.js';
import { writeAudit } from '../services/audit.js';
import { asObject, FORM_BODY_LIMIT, FORM_SUBMITTER, parseFormDraft, publicForm, validateSubmission } from '../services/forms.js';
import { loadColumns } from '../services/sheetData.js';
import { signToken, verifyToken } from '../services/tokens.js';
import { currentUser, params } from './util.js';

export interface FormRateLimiter { allow(key: string, limit: number): boolean }
export interface FormCaptcha {
  siteKey: string;
  verify(response: string, ip: string): Promise<boolean>;
}
export interface FormRouteOptions { limiter?: FormRateLimiter; captcha?: FormCaptcha }

export function memoryFormLimiter(now = Date.now): FormRateLimiter {
  const buckets = new Map<string, number>();
  let minute = -1;
  return { allow(key, limit) {
    const current = Math.floor(now() / 60_000);
    if (current !== minute) { minute = current; buckets.clear(); }
    if (!buckets.has(key) && buckets.size >= 20_000) return false;
    const count = buckets.get(key) ?? 0;
    if (count >= limit) return false;
    buckets.set(key, count + 1);
    return true;
  } };
}

interface DbForm {
  id: string; sheet_id: string; slug: string; name: string; active: boolean;
  definition: FormDefinition; settings: FormSettings;
}

const collection = '/api/sheets/:sheetId/forms';
const item = collection + '/:formId';
const publicPath = '/api/public/forms/:token';
const unavailable = () => notFound('Form unavailable.');
const rateError = () => new HttpError(429, 'Too many form requests. Try again in a minute.', 'rate_limited');

export function formRoutes(app: FastifyInstance, ctx: AppContext, options: FormRouteOptions = {}) {
  const { db, cfg } = ctx;
  const limiter = options.limiter ?? memoryFormLimiter();
  const captcha = options.captcha ?? configuredCaptcha(cfg.formCaptcha);
  const secret = createHmac('sha256', cfg.updateRequestSecret).update('gridworks:form-link:v1').digest('hex');
  const record = (f: DbForm): FormRecord => ({ id: f.id, name: f.name, definition: f.definition, active: f.active, settings: f.settings,
    // Published intake links are long-lived; the database is the revocation authority.
    shareUrl: cfg.publicBaseUrl + '/forms/' + signToken({ rid: f.slug, exp: 253402300799 }, secret) });

  function formQuery(q: Queryable, sheetId: string, formId: string) {
    return q.query<DbForm>('SELECT * FROM forms WHERE sheet_id = $1 AND id = $2', [sheetId, formId]);
  }
  async function draft(q: Queryable, sheetId: string, body: unknown): Promise<FormDraft> {
    const f = parseFormDraft(body, await loadColumns(q, sheetId));
    if (f.active && f.settings.captcha && !captcha) throw badRequest('CAPTCHA is not configured on this server.');
    return f;
  }

  app.get(collection, async (req) => {
    const { sheetId } = params<{ sheetId: string }>(req);
    await requireSheet(db, currentUser(req), sheetId, 'manageForms');
    return (await db.query<DbForm>('SELECT * FROM forms WHERE sheet_id = $1 ORDER BY created_at, id', [sheetId])).map(record);
  });
  app.get(item, async (req) => {
    const { sheetId, formId } = params<{ sheetId: string; formId: string }>(req);
    await requireSheet(db, currentUser(req), sheetId, 'manageForms');
    const [f] = await formQuery(db, sheetId, formId);
    if (!f) throw unavailable();
    return record(f);
  });
  app.post(collection, async (req, reply) => {
    const { sheetId } = params<{ sheetId: string }>(req);
    const user = currentUser(req);
    const f = await db.tx(async (q) => {
      await requireSheet(q, user, sheetId, 'manageForms');
      const f = await draft(q, sheetId, req.body);
      const [created] = await q.query<DbForm>(
        'INSERT INTO forms (id, sheet_id, slug, name, definition, active, settings) VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7::jsonb) RETURNING *',
        [randomUUID(), sheetId, randomUUID(), f.name, JSON.stringify(f.definition), f.active, JSON.stringify(f.settings)],
      );
      await writeAudit(q, [{ sheetId, action: 'form.create', newValue: created.id, userEmail: user.email }]);
      return record(created);
    });
    return reply.code(201).send(f);
  });
  app.patch(item, async (req) => {
    const { sheetId, formId } = params<{ sheetId: string; formId: string }>(req);
    const user = currentUser(req);
    return db.tx(async (q) => {
      await requireSheet(q, user, sheetId, 'manageForms');
      const [old] = await q.query<DbForm>('SELECT * FROM forms WHERE sheet_id = $1 AND id = $2 FOR UPDATE', [sheetId, formId]);
      if (!old) throw unavailable();
      const patch = asObject(req.body);
      if (!patch) throw badRequest('Invalid form update.');
      const f = await draft(q, sheetId, { ...old, ...patch });
      const [updated] = await q.query<DbForm>(
        'UPDATE forms SET name=$3, definition=$4::jsonb, active=$5, settings=$6::jsonb, updated_at=CURRENT_TIMESTAMP WHERE sheet_id=$1 AND id=$2 RETURNING *',
        [sheetId, formId, f.name, JSON.stringify(f.definition), f.active, JSON.stringify(f.settings)],
      );
      await writeAudit(q, [{ sheetId, action: 'form.update', newValue: formId, userEmail: user.email }]);
      return record(updated);
    });
  });
  app.delete(item, async (req, reply) => {
    const { sheetId, formId } = params<{ sheetId: string; formId: string }>(req);
    const user = currentUser(req);
    await db.tx(async (q) => {
      await requireSheet(q, user, sheetId, 'manageForms');
      const deleted = await q.query('DELETE FROM forms WHERE sheet_id=$1 AND id=$2 RETURNING id', [sheetId, formId]);
      if (!deleted.length) throw unavailable();
      await writeAudit(q, [{ sheetId, action: 'form.delete', oldValue: formId, userEmail: user.email }]);
    });
    return reply.code(204).send();
  });

  function link(req: FastifyRequest) {
    const ip = req.ip ?? 'unknown';
    const method = req.method;
    if (!limiter.allow(method + ':ip:' + ip, method === 'POST' ? 60 : 180)) throw rateError();
    const { token } = params<{ token: string }>(req);
    if (!/^[\w-]+\.[\w-]{43}$/.test(token)) throw unavailable();
    const verified = verifyToken(token, secret);
    if (!verified.ok) throw unavailable();
    const slug = verified.payload.rid;
    if (!limiter.allow(method + ':link:' + ip + ':' + slug, method === 'POST' ? 20 : 100)) throw rateError();
    if (!limiter.allow(method + ':form:' + slug, method === 'POST' ? 300 : 1000)) throw rateError();
    return { slug, ip };
  }
  async function resolve(q: Queryable, slug: string, lock = false) {
    const [f] = await q.query<DbForm>(
      'SELECT f.* FROM forms f JOIN sheets s ON s.id = f.sheet_id JOIN workspaces w ON w.id = s.workspace_id WHERE f.slug=$1 AND f.active AND s.deleted_at IS NULL AND w.deleted_at IS NULL' + (lock ? ' FOR UPDATE OF f' : ''),
      [slug],
    );
    if (!f) throw unavailable();
    return f;
  }
  async function submitter(req: FastifyRequest, f: DbForm) {
    if (f.settings.access === 'public') return null;
    const user = await identify(ctx, await ctx.auth.authenticate(req.headers));
    if (user.userType !== 'internal') throw forbidden('This form requires HDR staff sign-in.');
    return user;
  }

  const links = new WeakMap<FastifyRequest, ReturnType<typeof link>>();
  app.get(publicPath, async (req, reply) => {
    reply.header('cache-control', 'no-store');
    reply.header('retry-after', '60');
    const { slug } = link(req);
    reply.removeHeader('retry-after');
    const f = await resolve(db, slug);
    await submitter(req, f);
    return publicForm(f, captcha?.siteKey);
  });

  app.post(publicPath, { bodyLimit: FORM_BODY_LIMIT, onRequest: async (req, reply) => {
    reply.header('cache-control', 'no-store');
    reply.header('retry-after', '60');
    const f = link(req);
    links.set(req, f);
    reply.removeHeader('retry-after');
  } }, async (req, reply) => {
    const { slug, ip } = links.get(req)!;
    const payload = asObject(req.body);
    if (!payload || (payload.website !== undefined && payload.website !== '')) throw badRequest('Invalid form submission.');
    const snapshot = await resolve(db, slug);
    const user = await submitter(req, snapshot);
    if (snapshot.settings.captcha) {
      const response = payload.captchaResponse;
      if (!captcha || typeof response !== 'string' || response.length < 1 || response.length > 2048 || !(await captcha.verify(response, ip))) {
        throw badRequest('Complete the CAPTCHA and try again.');
      }
    }
    const rowId = randomUUID();
    const storageKeys: string[] = [];
    let saved: { f: DbForm; answers: string[]; copy: boolean };
    try {
      saved = await db.tx(async (q) => {
        const sheetId = snapshot.sheet_id;
        await q.query('SELECT id FROM sheets WHERE id=$1 FOR UPDATE', [sheetId]);
        const f = await resolve(q, slug, true);
        if (f.settings.access !== snapshot.settings.access || f.settings.captcha !== snapshot.settings.captcha) throw unavailable();
        const { cells, answers, files, copy } = validateSubmission(f, payload, await loadColumns(q, sheetId), cfg.maxUploadBytes);
        // The link grants an append-only operation: no share, grid API, or human editor identity is used.
        await q.query(
          'INSERT INTO sheet_rows (id,sheet_id,sort_order,cells,created_by,updated_by) SELECT $1,$2,COALESCE(MAX(sort_order),0)+1024,$3::jsonb,$4,$4 FROM sheet_rows WHERE sheet_id=$2 AND parent_id IS NULL',
          [rowId, sheetId, JSON.stringify(cells), FORM_SUBMITTER],
        );
        const fileNames: string[] = [];
        for (const file of files) {
          const id = randomUUID();
          const key = sheetId + '/' + rowId + '/' + id;
          storageKeys.push(key);
          fileNames.push(file.name);
          await ctx.storage.put(key, file.bytes, 'application/octet-stream');
          await q.query(
            'INSERT INTO attachments (id,sheet_id,row_id,file_name,content_type,size_bytes,storage_key,uploaded_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
            [id, sheetId, rowId, file.name, 'application/octet-stream', file.bytes.length, key, FORM_SUBMITTER],
          );
        }
        const ipHash = createHmac('sha256', secret).update('form-ip:' + f.id + ':' + ip).digest('hex');
        await q.query('INSERT INTO form_submissions (id,form_id,row_id,submitted_by,ip_hash) VALUES ($1,$2,$3,$4,$5)',
          [randomUUID(), f.id, rowId, user?.email ?? null, ipHash]);
        await writeAudit(q, [
          { sheetId, rowId, action: 'row.create', newValue: f.id, userEmail: FORM_SUBMITTER, via: 'form' },
          ...fileNames.map((name) => ({ sheetId, rowId, action: 'attachment.add', newValue: name, userEmail: FORM_SUBMITTER, via: 'form' as const })),
          ...Object.entries(cells).map(([columnId, newValue]) => ({ sheetId, rowId, columnId, action: 'cell.update', newValue, userEmail: FORM_SUBMITTER, via: 'form' as const })),
        ]);
        await q.query('UPDATE sheets SET updated_at=CURRENT_TIMESTAMP WHERE id=$1', [sheetId]);
        await applySchedule(q, { sheetId, userEmail: FORM_SUBMITTER, via: 'schedule', canEditLocked: false, edits: new Map([[rowId, Object.keys(cells)]]), lenient: true });
        return { f, answers, copy };
      });
    } catch (error) {
      await Promise.allSettled(storageKeys.map((key) => ctx.storage.delete(key)));
      throw error;
    }
    const { f, answers, copy } = saved;
    const text = answers.join('\n').slice(0, 40_000);
    const subject = 'Form submission: ' + f.name.replace(/[\r\n]+/g, ' ');
    const wantsCopy = f.settings.submitterCopy && copy;
    const copyText = f.settings.submitterCopyMessage ? f.settings.submitterCopyMessage + '\n\n' + text : text;
    async function send(to: string, body: string) {
      try { await ctx.email.send({ to, subject, text: body }); }
      catch { req.log.warn({ formId: f.id }, 'form email delivery failed after submission'); }
    }
    if (f.settings.notificationEmail && (!wantsCopy || f.settings.notificationEmail !== user?.email)) await send(f.settings.notificationEmail, text);
    if (wantsCopy && user) await send(user.email, copyText);
    return reply.code(201).send({ confirmation: f.settings.confirmation, redirectUrl: f.settings.redirectUrl,
      reloadAfterSubmit: f.settings.reloadAfterSubmit, copy: wantsCopy && !user ? copyText : undefined });
  });
}

function configuredCaptcha(config: AppContext['cfg']['formCaptcha']): FormCaptcha | undefined {
  if (!config) return undefined;
  return { siteKey: config.siteKey, async verify(response) {
    try {
      const checked = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
        method: 'POST', body: new URLSearchParams({ secret: config.secret, response }), signal: AbortSignal.timeout(5000),
      });
      return checked.ok && asObject(await checked.json())?.success === true;
    } catch { return false; }
  } };
}
