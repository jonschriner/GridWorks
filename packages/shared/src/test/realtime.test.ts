import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { SseParser, backoffDelay, extractMentions, presenceColor } from '../realtime.js';

describe('SseParser', () => {
  it('parses events split across arbitrary chunks, CRLF and comments', () => {
    const p = new SseParser();
    const raw = ': hb\r\n\r\nevent: change\r\ndata: {"a":1}\r\n\r\nevent: x\ndata: l1\ndata: l2\n\n';
    const out = [];
    for (const ch of raw) out.push(...p.feed(ch));
    assert.deepEqual(out.map((m) => [m.event, m.data]), [['change', '{"a":1}'], ['x', 'l1\nl2']]);
  });
  it('defaults the event name and ignores data-less blocks', () => {
    const p = new SseParser();
    assert.deepEqual(p.feed('data: hi\n\nevent: empty\n\n').map((m) => [m.event, m.data]), [['message', 'hi']]);
  });
});

describe('backoffDelay', () => {
  it('grows exponentially with jitter and is capped', () => {
    assert.equal(backoffDelay(0, {}, () => 0), 500);
    assert.equal(backoffDelay(0, {}, () => 1), 1000);
    assert.equal(backoffDelay(3, {}, () => 1), 8000);
    assert.equal(backoffDelay(20, { maxMs: 30000 }, () => 1), 30000);
    assert.ok(backoffDelay(20, {}, () => 0) >= 15000);
  });
});

describe('extractMentions', () => {
  it('finds de-duplicated lower-case @email mentions only', () => {
    assert.deepEqual(extractMentions('Hi @Sam.S@hdrinc.com, and (@pat@x.org). mail a@b.com @sam.s@hdrinc.com @nobody'), ['sam.s@hdrinc.com', 'pat@x.org']);
    assert.deepEqual(extractMentions('thanks @a@b.com.'), ['a@b.com']);
  });
});

describe('presenceColor', () => {
  it('is stable per person and a hex colour', () => {
    assert.equal(presenceColor('a@b.com'), presenceColor('a@b.com'));
    assert.match(presenceColor('a@b.com'), /^#[0-9a-f]{6}$/i);
  });
});
