// The view's pure text helpers, tested without a browser.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decode, encode, clip, formatQuote, formatComment, contextBlocks, attachmentLabel, fingerprint, changedRange, applyChange, outlineOf, countWords, sourcePosition, syncDelay } from '../../src/text.js';
const b64 = (bytes) => Buffer.from(bytes).toString('base64');

test('decode normalizes CRLF and remembers the format', () => {
  assert.deepEqual({ ...decode(b64('a\r\nb\r\n')) }, { text: 'a\nb\n', eol: '\r\n', bom: false });
  assert.deepEqual({ ...decode(b64('a\nb')) }, { text: 'a\nb', eol: '\n', bom: false });
});

test('decode detects a UTF-8 BOM and keeps Unicode', () => {
  const value = decode(b64(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('café ✓\n')])));
  assert.equal(value.bom, true);
  assert.equal(value.text.replace(/^\uFEFF/, ''), 'café ✓\n');
});

test('decode refuses binary, invalid UTF-8, mixed endings, and large files', () => {
  assert.throws(() => decode(b64('a\0b')), /binary/);
  assert.throws(() => decode(b64(Buffer.from([0xff, 0xfe, 0x00]))));
  assert.throws(() => decode(b64('a\r\nb\nc')), /mixed line endings/);
  assert.throws(() => decode('A'.repeat(15 * 1024 * 1024)), /10 MB/);
});

test('encode round-trips text with the original line endings and BOM', () => {
  for (const original of [Buffer.from('x\r\ny\r\n'), Buffer.from('x\ny'), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('é\r\n')])]) {
    const value = decode(b64(original));
    const text = value.text.replace(/^\uFEFF/, '');
    assert.equal(encode(text, value), b64(original));
  }
});

test('clip keeps the side nearest the selection', () => {
  assert.equal(clip('abcdef', 10, true), 'abcdef');
  assert.equal(clip('abcdef', 3, true), '…def');
  assert.equal(clip('abcdef', 3, false), 'abc…');
});

const sel = { text: 'chosen words', startLine: 5, endLine: 5, linePrefix: 'Some ', lineSuffix: ' here.', lineBefore: '## Heading', lineAfter: 'Next paragraph.' };

test('formatQuote frames the selection with nearby lines', () => {
  assert.equal(formatQuote({ name: 'notes.md', sel, unsaved: false }), [
    '<quote file="notes.md" lines="5">',
    '<before>## Heading\nSome </before>',
    '<selection>chosen words</selection>',
    '<after> here.\nNext paragraph.</after>',
    '</quote>'].join('\n'));
});

test('formatQuote marks unsaved drafts, ranges, and escapes the file name', () => {
  const quote = formatQuote({ name: 'a "b" & <c>.md', sel: { ...sel, endLine: 7, linePrefix: '', lineBefore: '' }, unsaved: true });
  assert.match(quote, /^<quote file="a &quot;b&quot; &amp; &lt;c>.md" lines="5-7" status="unsaved draft">/);
  assert.doesNotMatch(quote, /<before>/);
});

test('formatComment adds the note to the quoted context', () => {
  const text = formatComment({ name: 'notes.md', sel, comment: 'Reword this', unsaved: false });
  assert.match(text, /^<comment file="notes.md" lines="5">/);
  assert.match(text, /<note>Reword this<\/note>\n<\/comment>$/);
});

test('contextBlocks leads with a readable label and joins every pending item', () => {
  assert.deepEqual(contextBlocks([]), []);
  assert.match(contextBlocks([{ label: 'Quote from a.md, line 3', text: 'A' }])[0].text, /^Quote from a\.md, line 3\n\nA$/);
  const [block] = contextBlocks([{ label: 'Quote from a.md, line 1', text: 'A' }, { label: 'Comment on a.md, lines 2-4', text: 'B' }]);
  assert.equal(block.type, 'text');
  assert.match(block.text, /^2 items from Edits: Quote from a\.md, line 1; Comment on a\.md, lines 2-4/);
  assert.match(block.text, /A\n\nB$/);
});

test('attachmentLabel names the kind, file, and lines', () => {
  assert.equal(attachmentLabel({ kind: 'quote', name: 'a.md', sel: { startLine: 3, endLine: 3 } }), 'Quote from a.md, line 3');
  assert.equal(attachmentLabel({ kind: 'comment', name: 'a.md', sel: { startLine: 3, endLine: 9 } }), 'Comment on a.md, lines 3-9');
});

test('fingerprint is stable and tells file versions apart', () => {
  assert.equal(fingerprint(b64('same')), fingerprint(b64('same')));
  assert.notEqual(fingerprint(b64('one')), fingerprint(b64('two')));
  assert.match(fingerprint(b64('x')), /^[\w-]{1,128}$/);
});

test('changedRange finds the one edited region and applyChange replays it', () => {
  assert.deepEqual(changedRange('abcdef', 'abXdef'), { from: 2, to: 3, insert: 'X' });
  assert.deepEqual(changedRange('same', 'same'), { from: 4, to: 4, insert: '' });
  // 😀 and 😁 share their first half; the change must cover whole characters.
  assert.deepEqual(changedRange('a😀b', 'a😁b'), { from: 1, to: 3, insert: '😁' });
  assert.ok(changedRange('😀', '🐀').insert.isWellFormed());
  const base = 'x'.repeat(70000) + 'aaaa' + 'y'.repeat(70000);
  let seed = 7;
  const random = n => (seed = (seed * 48271) % 2147483647) % n;
  for (let i = 0; i < 300; i++) {
    const from = random(base.length), to = Math.min(base.length, from + random(50));
    const next = base.slice(0, from) + ['', 'x', 'aa', '😀', 'long\ninsert'][random(5)] + base.slice(to);
    assert.equal(applyChange(base, changedRange(base, next)), next);
  }
});

test('decode refuses every kind of mixed line ending', () => {
  for (const text of ['a\nb\r\n', '\na\r\n', 'a\r\n\n', 'a\rb', 'a\r\r\nb']) assert.throws(() => decode(b64(text)), /mixed line endings/, JSON.stringify(text));
  assert.equal(decode(b64('\r\n\r\na')).text, '\n\na');
});

test('outlineOf finds headings, but not in code, front matter, or rules', () => {
  const text = '---\ntitle: x\n# no\n---\n# One *a* [b](c) #\n\nSetext\n------\n\n```md\n# no\n```\n~~~\n## no\n~~~\n\n- item\n---\n\npara\n\n---\n\n### `code` snake_case_name\n#not\n';
  assert.deepEqual(outlineOf(text), [
    { level: 1, text: 'One a b', line: 5 }, { level: 2, text: 'Setext', line: 7 }, { level: 3, text: 'code snake_case_name', line: 24 }]);
  assert.deepEqual(outlineOf('plain'), []);
});

test('countWords counts words, not marks', () => {
  assert.equal(countWords("# It's a **well-known** fact, 3.5 times.\n\n- [ ] x"), 7);
  assert.equal(countWords(''), 0);
  assert.equal(countWords('漢字 ok'), 3);
});

test('sourcePosition finds the same word in the source, past marks and link addresses', () => {
  const at = (source, rendered, offset) => { const n = sourcePosition(source, rendered, offset); return `${source.slice(0, n)}|${source.slice(n)}`; };
  assert.equal(at('see [setup](setup.md) then setup', 'see setup then setup', 17), 'see [setup](setup.md) then se|tup');
  assert.equal(at('- **bold** _word_', 'bold word', 9), '- **bold** _word|_');
  assert.equal(at('| a | b |', '\na\nb', 3), '| a | |b |');
  assert.equal(sourcePosition('x', '...', 1), 0);
  assert.equal(sourcePosition('nothing alike', 'word', 2), 0);
});

test('syncDelay keeps the pace while a file is fresh, then slows down to a limit', () => {
  assert.deepEqual([0, 1, 4].map(quiet => syncDelay(1000, quiet)), [2000, 2000, 2000]);
  assert.deepEqual([5, 6, 7, 50].map(quiet => syncDelay(1000, quiet)), [4000, 8000, 10000, 10000]);
  // A large file is already checked seldom, and is never checked more often for being quiet.
  assert.equal(syncDelay(2_000_000, 0), 7812.5);
  assert.equal(syncDelay(2_000_000, 9), 10000);
  assert.deepEqual([0, 9].map(quiet => syncDelay(50_000_000, quiet)), [15000, 15000]);
});
