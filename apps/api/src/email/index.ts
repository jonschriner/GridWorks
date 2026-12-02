import type { Config } from '../config.js';
import { SmtpEmailSender } from './smtp.js';

export interface EmailMessage {
  to: string;
  subject: string;
  text: string;
  html?: string;
}

export interface EmailSender {
  readonly driver: string;
  send(msg: EmailMessage): Promise<void>;
}

/** Dev driver: prints the message (including update-request links) to the console. */
export class ConsoleEmailSender implements EmailSender {
  readonly driver = 'console';
  readonly sent: EmailMessage[] = [];
  constructor(private readonly log: (m: string) => void = (m) => console.log(m)) {}
  async send(msg: EmailMessage): Promise<void> {
    this.sent.push(msg);
    this.log(`\n📧 [email:console] To: ${msg.to}\n   Subject: ${msg.subject}\n   ${msg.text.replace(/\n/g, '\n   ')}\n`);
  }
}

/**
 * Microsoft Graph sendMail via app-only (client credentials) auth.
 * Requires an app registration with the Mail.Send application permission, ideally scoped with an
 * Exchange application access policy to the single sender mailbox.
 */
export class GraphEmailSender implements EmailSender {
  readonly driver = 'graph';
  private token: { value: string; exp: number } | null = null;
  constructor(private readonly cfg: Required<Pick<Config['email'], 'graphTenantId' | 'graphClientId' | 'graphClientSecret' | 'graphSender'>>) {}

  private async accessToken(): Promise<string> {
    if (this.token && this.token.exp > Date.now() + 60_000) return this.token.value;
    const res = await fetch(`https://login.microsoftonline.com/${this.cfg.graphTenantId}/oauth2/v2.0/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: this.cfg.graphClientId,
        client_secret: this.cfg.graphClientSecret,
        scope: 'https://graph.microsoft.com/.default',
        grant_type: 'client_credentials',
      }),
    });
    if (!res.ok) throw new Error(`Graph token request failed: ${res.status}`);
    const body = (await res.json()) as { access_token: string; expires_in: number };
    this.token = { value: body.access_token, exp: Date.now() + body.expires_in * 1000 };
    return body.access_token;
  }

  async send(msg: EmailMessage): Promise<void> {
    const res = await fetch(`https://graph.microsoft.com/v1.0/users/${encodeURIComponent(this.cfg.graphSender)}/sendMail`, {
      method: 'POST',
      headers: { authorization: `Bearer ${await this.accessToken()}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        message: {
          subject: msg.subject,
          body: msg.html ? { contentType: 'HTML', content: msg.html } : { contentType: 'Text', content: msg.text },
          toRecipients: [{ emailAddress: { address: msg.to } }],
        },
        saveToSentItems: false,
      }),
    });
    if (!res.ok) throw new Error(`Graph sendMail failed: ${res.status} ${await res.text()}`);
  }
}

export function createEmailSender(cfg: Config['email'], log?: (m: string) => void): EmailSender {
  if (cfg.driver === 'smtp') {
    if (!cfg.smtpHost || !cfg.smtpFrom) throw new Error('EMAIL_DRIVER=smtp requires SMTP_HOST and SMTP_FROM');
    return new SmtpEmailSender({
      host: cfg.smtpHost,
      port: cfg.smtpPort ?? (cfg.smtpSecure ? 465 : 587),
      secure: cfg.smtpSecure ?? false,
      user: cfg.smtpUser,
      pass: cfg.smtpPass,
      from: cfg.smtpFrom,
      requireTls: cfg.smtpRequireTls,
    });
  }
  if (cfg.driver === 'graph') {
    const { graphTenantId, graphClientId, graphClientSecret, graphSender } = cfg;
    if (!graphTenantId || !graphClientId || !graphClientSecret || !graphSender) {
      throw new Error('EMAIL_DRIVER=graph requires GRAPH_TENANT_ID, GRAPH_CLIENT_ID, GRAPH_CLIENT_SECRET, GRAPH_SENDER');
    }
    return new GraphEmailSender({ graphTenantId, graphClientId, graphClientSecret, graphSender });
  }
  return new ConsoleEmailSender(log);
}
