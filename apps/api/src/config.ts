import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isValidTimeZone } from '@gridworks/shared';

export interface OidcIssuerConfig {
  kind: 'workforce' | 'external';
  issuer: string;
  audience: string;
  jwksUri?: string;
  /** Public SPA settings handed to the web app via /api/config. */
  clientId?: string;
  authority?: string;
  scopes?: string[];
}

export interface Config {
  port: number;
  host: string;
  authMode: 'dev' | 'oidc';
  internalDomains: string[];
  /** Emails that are always system administrators (internal users only); more can be granted in the Admin Center. */
  systemAdmins: string[];
  databaseUrl?: string;
  databaseSsl: boolean;
  pgliteDataDir?: string;
  seedOnEmpty: boolean;
  storage: {
    driver: 'local' | 'azure';
    localDir: string;
    azureConnectionString?: string;
    azureAccountUrl?: string;
    container: string;
  };
  email: {
    driver: 'console' | 'graph' | 'smtp';
    graphTenantId?: string;
    graphClientId?: string;
    graphClientSecret?: string;
    graphSender?: string;
    smtpHost?: string;
    smtpPort?: number;
    /** Implicit TLS (port 465); otherwise STARTTLS is negotiated when offered. */
    smtpSecure?: boolean;
    smtpUser?: string;
    smtpPass?: string;
    smtpFrom?: string;
    smtpRequireTls?: boolean;
  };
  publicBaseUrl: string;
  updateRequestSecret: string;
  automations: {
    /** IANA zone in which "date reached" times and "record a date" are interpreted. */
    timeZone: string;
    /** Scheduler period for date triggers; 0 disables the scheduler. */
    tickSeconds: number;
  };
  oidc: OidcIssuerConfig[];
  webDistDir: string;
  logLevel: string;
  maxUploadBytes: number;
  /** Days a deleted sheet, workspace, report or dashboard stays in the recycle bin. */
  trashRetentionDays: number;
  /** Let webhooks reach loopback and private addresses. Off in production; on only for development and tests. */
  webhooksAllowPrivate: boolean;
  trustedProxies?: string[];
  formCaptcha?: { siteKey: string; secret: string };
}

const list = (v: string | undefined, d: string[]) =>
  v ? v.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean) : d;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const authMode = (env.AUTH_MODE ?? 'dev') === 'oidc' ? 'oidc' : 'dev';
  const port = Number(env.PORT ?? 3001);
  const oidc: OidcIssuerConfig[] = [];
  if (env.OIDC_WORKFORCE_ISSUER) {
    oidc.push({
      kind: 'workforce',
      issuer: env.OIDC_WORKFORCE_ISSUER,
      audience: env.OIDC_WORKFORCE_AUDIENCE ?? '',
      jwksUri: env.OIDC_WORKFORCE_JWKS_URI,
      clientId: env.OIDC_WORKFORCE_SPA_CLIENT_ID,
      authority: env.OIDC_WORKFORCE_AUTHORITY,
      scopes: list(env.OIDC_WORKFORCE_SCOPES, []),
    });
  }
  if (env.OIDC_EXTERNAL_ISSUER) {
    oidc.push({
      kind: 'external',
      issuer: env.OIDC_EXTERNAL_ISSUER,
      audience: env.OIDC_EXTERNAL_AUDIENCE ?? '',
      jwksUri: env.OIDC_EXTERNAL_JWKS_URI,
      clientId: env.OIDC_EXTERNAL_SPA_CLIENT_ID,
      authority: env.OIDC_EXTERNAL_AUTHORITY,
      scopes: list(env.OIDC_EXTERNAL_SCOPES, []),
    });
  }
  if (authMode === 'dev' && env.NODE_ENV === 'production' && env.ALLOW_DEV_AUTH !== 'true') {
    throw new Error('AUTH_MODE=dev is refused when NODE_ENV=production (anyone could impersonate anyone). Set AUTH_MODE=oidc, or ALLOW_DEV_AUTH=true for a local demo container.');
  }
  const secret = env.UPDATE_REQUEST_SECRET ?? '';
  if (authMode === 'oidc' && secret.length < 32) {
    throw new Error('UPDATE_REQUEST_SECRET must be set (>= 32 chars) when AUTH_MODE=oidc');
  }
  const captchaSiteKey = env.FORM_TURNSTILE_SITE_KEY;
  const captchaSecret = env.FORM_TURNSTILE_SECRET;
  if (Boolean(captchaSiteKey) !== Boolean(captchaSecret)) throw new Error('Set both FORM_TURNSTILE_SITE_KEY and FORM_TURNSTILE_SECRET.');
  const defaultWebDist = fileURLToPath(new URL('../../web/dist/', import.meta.url));
  const timeZone = env.AUTOMATION_TIMEZONE || 'UTC';
  if (!isValidTimeZone(timeZone)) throw new Error(`AUTOMATION_TIMEZONE "${timeZone}" is not a valid IANA time zone`);
  const tickSeconds = Number(env.AUTOMATION_TICK_SECONDS ?? 60);
  if (!Number.isFinite(tickSeconds) || tickSeconds < 0) throw new Error('AUTOMATION_TICK_SECONDS must be a number >= 0 (0 disables the scheduler)');
  return {
    port,
    host: env.HOST ?? '0.0.0.0',
    authMode,
    internalDomains: list(env.INTERNAL_DOMAINS, ['hdrinc.com']),
    systemAdmins: list(env.SYSTEM_ADMINS, authMode === 'dev' ? ['jon.developer@hdrinc.com'] : []),
    databaseUrl: env.DATABASE_URL || undefined,
    databaseSsl: env.DATABASE_SSL === 'true',
    pgliteDataDir: env.PGLITE_DATA_DIR || undefined,
    seedOnEmpty: (env.SEED_ON_EMPTY ?? (authMode === 'dev' ? 'true' : 'false')) === 'true',
    storage: {
      driver: env.STORAGE_DRIVER === 'azure' ? 'azure' : 'local',
      localDir: env.STORAGE_LOCAL_DIR ?? './data/uploads',
      azureConnectionString: env.AZURE_STORAGE_CONNECTION_STRING || undefined,
      azureAccountUrl: env.AZURE_STORAGE_ACCOUNT_URL || undefined,
      container: env.AZURE_STORAGE_CONTAINER ?? 'attachments',
    },
    email: {
      driver: env.EMAIL_DRIVER === 'graph' ? 'graph' : env.EMAIL_DRIVER === 'smtp' ? 'smtp' : 'console',
      graphTenantId: env.GRAPH_TENANT_ID,
      graphClientId: env.GRAPH_CLIENT_ID,
      graphClientSecret: env.GRAPH_CLIENT_SECRET,
      graphSender: env.GRAPH_SENDER,
      smtpHost: env.SMTP_HOST || undefined,
      smtpPort: env.SMTP_PORT ? Number(env.SMTP_PORT) : undefined,
      smtpSecure: env.SMTP_SECURE === 'true',
      smtpUser: env.SMTP_USER || undefined,
      smtpPass: env.SMTP_PASS || undefined,
      smtpFrom: env.SMTP_FROM || undefined,
      smtpRequireTls: env.SMTP_REQUIRE_TLS === 'true',
    },
    publicBaseUrl: (env.PUBLIC_BASE_URL ?? `http://localhost:${env.WEB_PORT ?? 5173}`).replace(/\/$/, ''),
    updateRequestSecret: secret || 'dev-only-insecure-update-request-secret-change-me',
    automations: { timeZone, tickSeconds },
    oidc,
    webDistDir: env.WEB_DIST_DIR ?? defaultWebDist,
    logLevel: env.LOG_LEVEL ?? 'info',
    trustedProxies: list(env.TRUSTED_PROXY_CIDRS, []),
    formCaptcha: captchaSiteKey && captchaSecret ? { siteKey: captchaSiteKey, secret: captchaSecret } : undefined,
    maxUploadBytes: Number(env.MAX_UPLOAD_MB ?? 50) * 1024 * 1024,
    webhooksAllowPrivate: env.WEBHOOKS_ALLOW_PRIVATE === 'true',
    trashRetentionDays: Math.max(1, Math.min(3650, Math.trunc(Number(env.TRASH_RETENTION_DAYS ?? 30)) || 30)),
  };
}

/** Load ./.env (Node >= 20.12) without adding a dotenv dependency. */
export function loadDotEnv(path = '.env'): void {
  const loader = (process as unknown as { loadEnvFile?: (p: string) => void }).loadEnvFile;
  if (loader && existsSync(path)) loader(path);
}
