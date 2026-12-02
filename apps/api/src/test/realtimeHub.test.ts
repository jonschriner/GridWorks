import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { MutationBus } from '../db/index.js';
import { InMemoryPubSub, RealtimeHub, type Subscriber } from '../services/realtime.js';
import { SmtpEmailSender, buildMime } from '../email/smtp.js';

const sub = (id: string, email: string): Subscriber & { got: { event: string; data: any }[] } => {
  const got: { event: string; data: any }[] = [];
  return { id, email, displayName: email, send: (event, data) => got.push({ event, data }), close: () => undefined, got };
};
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('RealtimeHub', () => {
  it('coalesces writes per sheet and isolates sheets', async () => {
    const hub = new RealtimeHub(new InMemoryPubSub(), { coalesceMs: 10 });
    const bus = new MutationBus();
    hub.attach(bus);
    const a = sub('1', 'a@x.com');
    const b = sub('2', 'b@x.com');
    hub.join('s1', a);
    hub.join('s2', b);
    bus.emit([{ sheetId: 's1', rowId: 'r', columnId: 'c', action: 'cell.update', userEmail: 'z@x.com' }]);
    bus.emit([{ sheetId: 's1', rowId: 'r2', action: 'row.create', userEmail: 'z@x.com' }]);
    await wait(60);
    const changes = a.got.filter((g) => g.event === 'change');
    assert.equal(changes.length, 1);
    assert.equal(changes[0].data.changes.length, 2);
    assert.equal(b.got.filter((g) => g.event === 'change').length, 0);
    hub.close();
  });

  it('tracks presence and only lets the owner move a cursor', () => {
    const hub = new RealtimeHub();
    const a = sub('1', 'a@x.com');
    hub.join('s1', a);
    assert.equal(hub.setCell('s1', '1', 'other@x.com', { rowId: 'r', columnId: 'c' }), false);
    assert.equal(hub.setCell('s1', '1', 'a@x.com', { rowId: 'r', columnId: 'c' }), true);
    assert.equal(hub.presence('s1')[0].cell?.rowId, 'r');
    hub.leave('s1', '1');
    assert.equal(hub.presence('s1').length, 0);
    hub.close();
  });
});

describe('SMTP adapter', () => {
  it('speaks MAIL/RCPT/DATA to a server and never sends credentials in clear', async () => {
    const lines: string[] = [];
    const server = net.createServer((sock) => {
      let data = false;
      let buf = '';
      sock.write('220 hi\r\n');
      sock.on('error', () => undefined);
      sock.on('data', (d) => {
        buf += d.toString();
        let i;
        while ((i = buf.indexOf('\r\n')) >= 0) {
          const l = buf.slice(0, i);
          buf = buf.slice(i + 2);
          lines.push(l);
          if (data) {
            if (l === '.') {
              data = false;
              sock.write('250 queued\r\n');
            }
          } else if (l.startsWith('EHLO')) sock.write('250-hi\r\n250 AUTH PLAIN\r\n');
          else if (l.startsWith('AUTH')) sock.write('235 ok\r\n');
          else if (l === 'DATA') {
            data = true;
            sock.write('354 go\r\n');
          } else if (l === 'QUIT') sock.end('221 bye\r\n');
          else sock.write('250 ok\r\n');
        }
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as net.AddressInfo).port;
    try {
      const s = new SmtpEmailSender({ host: '127.0.0.1', port, secure: false, from: 'GridWorks <no-reply@x.com>' });
      await s.send({ to: 'a@b.com', subject: 'Héllo', text: 'line\n.dot' });
      assert.ok(lines.includes('MAIL FROM:<no-reply@x.com>'));
      assert.ok(lines.includes('RCPT TO:<a@b.com>'));
      assert.ok(lines.includes('DATA'));
      const creds = new SmtpEmailSender({ host: '127.0.0.1', port, secure: false, user: 'u', pass: 'p', from: 'x@y.com' });
      await assert.rejects(() => creds.send({ to: 'a@b.com', subject: 's', text: 't' }), /plaintext/i);
      assert.ok(!lines.some((l) => l.startsWith('AUTH')), 'credentials never sent in clear');
      const failing = new SmtpEmailSender({ host: '127.0.0.1', port, secure: false, from: 'x@y.com', requireTls: true });
      await assert.rejects(() => failing.send({ to: 'a@b.com', subject: 's', text: 't' }), /TLS/i);
    } finally {
      server.close();
    }
  });

  it('builds MIME with encoded subject and stripped header injection', () => {
    const m = buildMime('a@b.com', { to: 'c@d.com\r\nBcc: evil@x.com', subject: 'Héllo', text: 'x' });
    assert.match(m, /Subject: =\?UTF-8\?B\?/);
    assert.ok(!/^Bcc:/m.test(m));
  });
});
