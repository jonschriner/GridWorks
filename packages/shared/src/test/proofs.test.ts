import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { checkMarkupGeometry, computeProofStatus, detectProofType } from '../proofs.js';

const bytes = (...b: number[]) => Uint8Array.from([...b, ...new Array(16).fill(0)]);
const ascii = (s: string) => Uint8Array.from([...s].map((c) => c.charCodeAt(0)).concat(new Array(16).fill(0)));

describe('detectProofType', () => {
  it('recognises PDF and the allowed image formats by their bytes', () => {
    assert.equal(detectProofType(ascii('%PDF-1.7\n')), 'application/pdf');
    assert.equal(detectProofType(bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)), 'image/png');
    assert.equal(detectProofType(bytes(0xff, 0xd8, 0xff, 0xe0)), 'image/jpeg');
    assert.equal(detectProofType(ascii('GIF89a')), 'image/gif');
    assert.equal(detectProofType(ascii('RIFF\0\0\0\0WEBPVP8 ')), 'image/webp');
  });

  it('refuses SVG, HTML, Office files, text and tiny inputs', () => {
    assert.equal(detectProofType(ascii('<svg xmlns="http://www.w3.org/2000/svg"></svg>')), null);
    assert.equal(detectProofType(ascii('<html><script>alert(1)</script>')), null);
    assert.equal(detectProofType(bytes(0x50, 0x4b, 0x03, 0x04)), null); // zip / docx / xlsx
    assert.equal(detectProofType(ascii('just some text')), null);
    assert.equal(detectProofType(Uint8Array.from([0x25, 0x50, 0x44, 0x46])), null);
  });
});

describe('computeProofStatus', () => {
  it('stays open with no decisions', () => assert.equal(computeProofStatus([], 0), 'open'));
  it('stays open while a requested reviewer has not answered', () => assert.equal(computeProofStatus(['approved'], 1), 'open'));
  it('is approved once everyone asked has approved', () => assert.equal(computeProofStatus(['approved', 'approved'], 0), 'approved'));
  it('any request for changes wins, even with approvals and waiting reviewers', () => assert.equal(computeProofStatus(['approved', 'changes_requested'], 2), 'changes_requested'));
});

describe('checkMarkupGeometry', () => {
  it('accepts a general comment, a pin and a rectangle', () => {
    assert.deepEqual(checkMarkupGeometry({}), { page: 1, x: null, y: null, w: null, h: null });
    assert.deepEqual(checkMarkupGeometry({ page: 3, x: 0.25, y: 0.5 }), { page: 3, x: 0.25, y: 0.5, w: null, h: null });
    assert.deepEqual(checkMarkupGeometry({ x: 0.1, y: 0.1, w: 0.5, h: 0.5 }), { page: 1, x: 0.1, y: 0.1, w: 0.5, h: 0.5 });
  });

  it('rejects out-of-range, half-specified and off-page shapes', () => {
    for (const bad of [
      { page: 0 },
      { page: 1.5 },
      { x: 0.5 },
      { x: 1.2, y: 0.5 },
      { x: -0.1, y: 0.5 },
      { x: 0.5, y: 0.5, w: 0.2 },
      { x: 0.5, y: 0.5, w: 0, h: 0.2 },
      { x: 0.8, y: 0.1, w: 0.5, h: 0.1 },
      { w: 0.2, h: 0.2 },
      { x: Number.NaN, y: 0.1 },
    ]) {
      assert.equal(typeof checkMarkupGeometry(bad), 'string', JSON.stringify(bad));
    }
  });
});
