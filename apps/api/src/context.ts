import type { Config } from './config.js';
import type { Db } from './db/index.js';
import type { FileStorage } from './storage/index.js';
import type { EmailSender } from './email/index.js';
import type { Authenticator, AuthUser } from './auth/index.js';
import type { AutomationEngine } from './services/automation/engine.js';

export interface AppContext {
  cfg: Config;
  db: Db;
  storage: FileStorage;
  email: EmailSender;
  auth: Authenticator;
  automations: AutomationEngine;
}

declare module 'fastify' {
  interface FastifyRequest {
    user: AuthUser | null;
  }
}
