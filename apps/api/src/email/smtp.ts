import { randomUUID } from 'node:crypto';
import net from 'node:net';
import tls from 'node:tls';
import type { EmailMessage, EmailSender } from './index.js';

export interface SmtpConfig {
  host: string;
  port: number;
  /** Implicit TLS (port 465). Otherwise STARTTLS is used whenever the server offers it. */
  secure: boolean;
  user?: string;
  pass?: string;
  from: string;
  /** Refuse to authenticate or send over a plaintext connection. */
  requireTls?: boolean;
  timeoutMs?: number;
  /** Extra TLS options (tests use this to trust a self-signed certificate). */
  tlsOptions?: tls.ConnectionOptions;
}

class SmtpError extends Error {}

const clean = (s: string) => s.replace(/[\r\n]+/g, ' ').trim();
const addr = (s: string) => {
  const c = clean(s);
  return (/<([^<>]+)>/.exec(c)?.[1] ?? c).trim();
};
const b64 = (s: string | Buffer) => Buffer.from(s).toString('base64');
const wrap76 = (s: string) => s.replace(/(.{76})/g, '$1\r\n');
const encodeHeader = (s: string) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${b64(s)}?=`);

/** Builds an RFC 5322 message (text, or text + HTML alternative) with base64 bodies. */
export function buildMime(from: string, msg: EmailMessage, now = new Date(), id = randomUUID()): string {
  const domain = addr(from).split('@')[1] ?? 'gridworks.local';
  const head = [
    `From: ${clean(from)}`,
    `To: ${addr(msg.to)}`,
    `Subject: ${encodeHeader(clean(msg.subject))}`,
    `Date: ${now.toUTCString()}`,
    `Message-ID: <${id}@${domain}>`,
    'MIME-Version: 1.0',
  ];
  if (!msg.html) {
    return [...head, 'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: base64', '', wrap76(b64(msg.text))].join('\r\n');
  }
  const boundary = `gw-${id}`;
  return [
    ...head,
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    '',
    wrap76(b64(msg.text)),
    `--${boundary}`,
    'Content-Type: text/html; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    '',
    wrap76(b64(msg.html)),
    `--${boundary}--`,
  ].join('\r\n');
}

/** Minimal dependency-free SMTP submission client: implicit TLS or STARTTLS, AUTH PLAIN/LOGIN, one message per connection. */
export class SmtpEmailSender implements EmailSender {
  readonly driver = 'smtp';
  constructor(private readonly cfg: SmtpConfig) {}

  async send(msg: EmailMessage): Promise<void> {
    const { cfg } = this;
    const timeoutMs = cfg.timeoutMs ?? 15_000;
    let socket: net.Socket = cfg.secure
      ? tls.connect({ host: cfg.host, port: cfg.port, servername: cfg.host, ...cfg.tlsOptions })
      : net.connect({ host: cfg.host, port: cfg.port });
    let buffer = '';
    let waiter: (() => void) | null = null;
    let failure: Error | null = null;
    const onData = (d: Buffer) => {
      buffer += d.toString('utf8');
      waiter?.();
    };
    const attach = (s: net.Socket) => {
      s.on('data', onData);
      s.on('error', (e) => {
        failure = e;
        waiter?.();
      });
      s.on('close', () => {
        failure ??= new SmtpError('Connection closed by the server');
        waiter?.();
      });
    };
    attach(socket);
    const timer = setTimeout(() => socket.destroy(new SmtpError('SMTP timeout')), timeoutMs);

    const reply = async (): Promise<{ code: number; lines: string[] }> => {
      for (;;) {
        const lines = buffer.split('\r\n');
        const done = lines.findIndex((l) => /^\d{3} ?/.test(l) && !/^\d{3}-/.test(l));
        if (done >= 0) {
          const taken = lines.slice(0, done + 1);
          buffer = lines.slice(done + 1).join('\r\n');
          return { code: Number(taken[done].slice(0, 3)), lines: taken.map((l) => l.slice(4)) };
        }
        if (failure) throw failure;
        await new Promise<void>((r) => (waiter = r));
      }
    };
    const cmd = async (line: string, ok: number[], log = line) => {
      socket.write(`${line}\r\n`);
      const r = await reply();
      if (!ok.includes(r.code)) throw new SmtpError(`SMTP ${log.split(' ')[0]} failed: ${r.code} ${r.lines.join(' ')}`);
      return r;
    };

    try {
      const greeting = await reply();
      if (greeting.code !== 220) throw new SmtpError(`SMTP greeting failed: ${greeting.code}`);
      let ehlo = await cmd('EHLO gridworks', [250]);
      const offers = (name: string) => ehlo.lines.some((l) => l.toUpperCase().startsWith(name));
      let encrypted = cfg.secure;
      if (!encrypted && offers('STARTTLS')) {
        await cmd('STARTTLS', [220]);
        socket.removeAllListeners('data');
        socket.removeAllListeners('error');
        socket.removeAllListeners('close');
        buffer = '';
        socket = tls.connect({ socket, servername: cfg.host, ...cfg.tlsOptions });
        attach(socket);
        await new Promise<void>((resolve, reject) => {
          socket.once('secureConnect', resolve);
          socket.once('error', reject);
        });
        encrypted = true;
        ehlo = await cmd('EHLO gridworks', [250]);
      }
      if (!encrypted && (cfg.requireTls || cfg.user)) throw new SmtpError('The SMTP server does not offer TLS; refusing to continue over plaintext.');
      if (cfg.user) {
        const mechs = ehlo.lines.find((l) => /^AUTH[ =]/i.test(l))?.toUpperCase() ?? '';
        if (mechs.includes('PLAIN') || !mechs) await cmd(`AUTH PLAIN ${b64(`\0${cfg.user}\0${cfg.pass ?? ''}`)}`, [235], 'AUTH');
        else if (mechs.includes('LOGIN')) {
          await cmd('AUTH LOGIN', [334], 'AUTH');
          await cmd(b64(cfg.user), [334], 'AUTH');
          await cmd(b64(cfg.pass ?? ''), [235], 'AUTH');
        } else throw new SmtpError('The SMTP server offers no supported AUTH mechanism.');
      }
      await cmd(`MAIL FROM:<${addr(cfg.from)}>`, [250]);
      await cmd(`RCPT TO:<${addr(msg.to)}>`, [250, 251]);
      await cmd('DATA', [354]);
      const data = buildMime(cfg.from, msg).replace(/^\./gm, '..');
      socket.write(`${data}\r\n.\r\n`);
      const accepted = await reply();
      if (accepted.code !== 250) throw new SmtpError(`SMTP message rejected: ${accepted.code} ${accepted.lines.join(' ')}`);
      socket.write('QUIT\r\n');
    } finally {
      clearTimeout(timer);
      socket.end();
      socket.destroy();
    }
  }
}
