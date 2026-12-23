import './helpers/env.js';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { diffTexts, buildRedline } from '../src/services/diffService.js';

const rebuild = (segs: any[], skip: string) => segs.filter(s => s.type !== skip).map(s => s.text).join('');

describe('redline diff engine', () => {
  it('identical text yields a single equal segment', () => {
    const r = buildRedline('same\ntext', 'same\ntext');
    assert.deepEqual(r.segments, [{ type: 'equal', text: 'same\ntext' }]);
    assert.equal(r.stats.changed, false);
  });
  it('marks word-level additions and deletions', () => {
    const segs = diffTexts('The quick brown fox', 'The slow brown fox jumps');
    assert.ok(segs.some(s => s.type === 'delete' && s.text.trim() === 'quick'));
    assert.ok(segs.some(s => s.type === 'add' && s.text.trim() === 'slow'));
    assert.ok(segs.some(s => s.type === 'add' && s.text.includes('jumps')));
    assert.equal(rebuild(segs, 'add'), 'The quick brown fox');
    assert.equal(rebuild(segs, 'delete'), 'The slow brown fox jumps');
  });
  it('handles empty old (all additions) and empty new (all deletions)', () => {
    assert.deepEqual(diffTexts('', 'hello'), [{ type: 'add', text: 'hello' }]);
    assert.deepEqual(diffTexts('hello', ''), [{ type: 'delete', text: 'hello' }]);
    assert.deepEqual(diffTexts('', ''), []);
  });
  it('is lossless in both directions on multi-paragraph edits (CRLF normalised)', () => {
    const a = 'Para one stays.\r\nPara two old text here.\r\nPara three stays.';
    const b = 'Para one stays.\nPara two new text here.\nInserted para.\nPara three stays.';
    const segs = diffTexts(a, b);
    assert.equal(rebuild(segs, 'add'), a.replace(/\r\n/g, '\n'));
    assert.equal(rebuild(segs, 'delete'), b);
  });
  it('escapes HTML in both insertions and deletions', () => {
    const { html } = buildRedline('a <b>old</b> & co', 'a <i>new</i> & co');
    assert.doesNotMatch(html, /<b>|<i>/);
    assert.match(html, /&lt;b&gt;/);
    assert.match(html, /&amp;/);
  });
  it('does not hang on very large, completely different inputs', () => {
    const big = (w: string) => Array.from({ length: 20000 }, (_, i) => `${w}${i}`).join(' ');
    const t0 = Date.now();
    const segs = diffTexts(big('old'), big('new'));
    assert.ok(Date.now() - t0 < 5000);
    assert.equal(rebuild(segs, 'add'), big('old'));
    assert.equal(rebuild(segs, 'delete'), big('new'));
  });
});
