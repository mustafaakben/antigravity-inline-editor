// Pure text helpers for the Edits view. No DOM access, so tests can import them under Node.
export const MAX_BYTES = 10 * 1024 * 1024;
const decoder = new TextDecoder('utf-8', { fatal: true });
const encoder = new TextEncoder();

export function bytesFromBase64(base64) {
  if (base64.length > MAX_BYTES * 4 / 3 + 4) throw new Error('Edits supports UTF-8 text files up to 10 MB.');
  if (Uint8Array.fromBase64) return Uint8Array.fromBase64(base64);
  return Uint8Array.from(atob(base64), char => char.charCodeAt(0));
}

// Decodes file bytes into editor text, remembering the line ending and byte order mark so a save
// writes them back unchanged.
export function decode(base64) {
  const bytes = bytesFromBase64(base64);
  let text;
  try { text = decoder.decode(bytes); }
  catch { throw new Error('This file is not UTF-8 text, so Edits cannot open it. The file has not been changed.'); }
  if (text.includes('\0')) throw new Error('This file appears to be binary. Edits supports UTF-8 text.');
  const bom = bytes[0] === 239 && bytes[1] === 187 && bytes[2] === 191;
  if (!text.includes('\r')) return { text, eol: '\n', bom };
  const normalized = text.replace(/\r\n/g, '\n');
  // Every line break must have been CRLF: no lone CR left, and no LF beyond the replaced ones.
  if (normalized.includes('\r') || /(^|[^\r])\n/.test(text))
    throw new Error('Edits does not support files with mixed line endings. The file has not been changed.');
  return { text: normalized, eol: '\r\n', bom };
}

export function encode(text, { eol = '\n', bom = false } = {}) {
  const source = (bom ? '﻿' : '') + (eol === '\r\n' ? text.replace(/\n/g, '\r\n') : text);
  const bytes = encoder.encode(source);
  if (bytes.length > MAX_BYTES) throw new Error('Edits supports UTF-8 text files up to 10 MB.');
  if (bytes.toBase64) return bytes.toBase64();
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(binary);
}

const isHigh = (text, i) => (text.charCodeAt(i) & 0xfc00) === 0xd800, isLow = (text, i) => (text.charCodeAt(i) & 0xfc00) === 0xdc00;
// The one region where two texts differ: replacing before[from, to) with insert gives after.
export function changedRange(before, after) {
  let from = 0, to = before.length, end = after.length;
  const shared = Math.min(to, end);
  // Compare in blocks first; whole-string comparisons are far faster than a character loop.
  for (let step = 65536; step >= 1; step = step >> 4) {
    while (from + step <= shared && before.slice(from, from + step) === after.slice(from, from + step)) from += step;
  }
  for (let step = 65536; step >= 1; step = step >> 4) {
    while (to - step >= from && end - step >= from && before.slice(to - step, to) === after.slice(end - step, end)) { to -= step; end -= step; }
  }
  // Never cut a surrogate pair in half: a lone half does not survive every JSON encoder.
  if (from && isHigh(before, from - 1)) from--;
  if (to < before.length && isLow(before, to)) { to++; end++; }
  return { from, to, insert: after.slice(from, end) };
}
export const applyChange = (before, { from, to, insert }) => before.slice(0, from) + insert + before.slice(to);

// A short, stable fingerprint of a file version (53-bit cyrb53 plus length), used to match
// recovery drafts to the exact disk contents they were based on.
export function fingerprint(base64) {
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (let i = 0; i < base64.length; i++) {
    const ch = base64.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return `${(4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36)}-${base64.length.toString(36)}`;
}

// How long to wait before the next check for outside changes (ms). A check re-reads the whole file,
// so large files are checked less often. After `quiet` checks in a row found nothing new, the wait
// doubles each time, up to SYNC_SLOW; a change, or any use of the pane, starts over at the full pace.
const SYNC_FAST = 2000, SYNC_MAX = 15000, SYNC_BYTES_PER_MS = 256, SYNC_QUIET = 5, SYNC_SLOW = 10000;
export function syncDelay(bytes, quiet = 0) {
  const pace = Math.max(SYNC_FAST, Math.min(SYNC_MAX, bytes / SYNC_BYTES_PER_MS));
  return Math.min(Math.max(pace, SYNC_SLOW), pace * 2 ** Math.max(0, quiet - SYNC_QUIET + 1));
}

export const isMarkdown = name => /\.(md|markdown|mdx)$/i.test(name);

// The headings of a Markdown text, for the outline: { level, text, line }, with 1-based lines.
export function outlineOf(text) {
  const headings = [], lines = text.split('\n');
  let fence = null, start = 0;
  if (lines[0] === '---') { const end = lines.indexOf('---', 1); if (end > 0) start = end + 1; }
  const add = (level, raw, line) => {
    const label = raw.replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/(\*\*|__|~~|`)/g, '').replace(/(^|\W)[*_]([^*_]+)[*_](?=\W|$)/g, '$1$2').trim();
    if (label) headings.push({ level, text: label, line });
  };
  for (let i = start; i < lines.length; i++) {
    const line = lines[i], mark = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) { if (mark && mark[1][0] === fence[0] && mark[1].length >= fence.length && !mark[2].trim()) fence = null; continue; }
    if (mark) { fence = mark[1]; continue; }
    const atx = /^ {0,3}(#{1,6})[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/.exec(line);
    if (atx) add(atx[1].length, atx[2], i + 1);
    else if (i > start && /^ {0,3}(=+|-+)[ \t]*$/.test(line) && /^ {0,3}[^\s#>|*+-]/.test(lines[i - 1]) && (i - 1 === start || !lines[i - 2].trim()))
      add(line.includes('=') ? 1 : 2, lines[i - 1], i);
  }
  return headings;
}

// The address of a heading in links like [Setup](#setup), as on GitHub.
export const slugOf = text => text.toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').trim().replace(/\s/g, '-');

const WORD = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]|[\p{L}\p{N}]+(?:['’.,-][\p{L}\p{N}]+)*/gu;
export function countWords(text) {
  let count = 0;
  for (WORD.lastIndex = 0; WORD.test(text);) count++;
  return count;
}

// Finds a place in rendered text (offset) again in the Markdown source it came from: the same word,
// the same time it occurs. Link addresses are skipped, since they are not in the rendered text.
export function sourcePosition(source, rendered, offset) {
  const isWord = char => char !== undefined && /[\p{L}\p{N}]/u.test(char);
  let start = Math.min(offset, rendered.length);
  if (!isWord(rendered[start])) while (start > 0 && !isWord(rendered[start - 1])) start--;
  let end = start;
  while (isWord(rendered[start - 1])) start--;
  while (isWord(rendered[end])) end++;
  const word = rendered.slice(start, end);
  if (!word) return 0;
  const places = text => {
    const found = [];
    for (let at = text.indexOf(word); at >= 0; at = text.indexOf(word, at + word.length))
      if (!isWord(text[at - 1]) && !isWord(text[at + word.length])) found.push(at);
    return found;
  };
  const targets = places(source.replace(/\]\([^)\n]*\)/g, match => ']' + ' '.repeat(match.length - 1)));
  const at = targets[Math.min(places(rendered.slice(0, start) + ' ').length, targets.length - 1)];
  return at === undefined ? 0 : at + Math.min(word.length, Math.max(0, offset - start));
}

export const clip = (text, max, keepEnd) => text.length <= max ? text :
  keepEnd ? `…${text.slice(-max)}` : `${text.slice(0, max)}…`;
export const attr = text => String(text).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

const lineRange = sel => sel.startLine === sel.endLine ? `${sel.startLine}` : `${sel.startLine}-${sel.endLine}`;
function context(sel) {
  return {
    before: clip([sel.lineBefore, sel.linePrefix].filter(Boolean).join('\n'), 800, true),
    after: clip([sel.lineSuffix, sel.lineAfter].filter(Boolean).join('\n'), 800, false),
  };
}

// Quote attaches the selected text itself, framed by the nearest lines, so it stays accurate
// for unsaved drafts whose line numbers differ from the file on disk.
export function formatQuote({ name, sel, unsaved }) {
  const { before, after } = context(sel);
  return [`<quote file="${attr(name)}" lines="${lineRange(sel)}"${unsaved ? ' status="unsaved draft"' : ''}>`,
    before && `<before>${before}</before>`, `<selection>${sel.text}</selection>`,
    after && `<after>${after}</after>`, '</quote>'].filter(Boolean).join('\n');
}

// A comment is a quote with the user's note about it.
export function formatComment({ name, sel, comment, unsaved }) {
  const { before, after } = context(sel);
  return [`<comment file="${attr(name)}" lines="${lineRange(sel)}"${unsaved ? ' status="unsaved draft"' : ''}>`,
    before && `<before>${before}</before>`, `<selection>${sel.text}</selection>`,
    after && `<after>${after}</after>`, `<note>${comment}</note>`, '</comment>'].filter(Boolean).join('\n');
}

// A short label for one attachment. Antigravity shows the start of the context text as the pill
// on the user's message, so the label comes first: "Quote from notes.md, line 5".
export function attachmentLabel({ kind, name, sel }) {
  const lines = sel.startLine === sel.endLine ? `line ${sel.startLine}` : `lines ${sel.startLine}-${sel.endLine}`;
  return `${kind === 'comment' ? 'Comment on' : 'Quote from'} ${name}, ${lines}`;
}

// The model context Edits attaches to the user's next message: every pending quote and comment.
export function contextBlocks(items) {
  if (!items.length) return [];
  const header = items.length === 1 ? items[0].label :
    `${items.length} items from Edits: ${items.map(item => item.label).join('; ')}`;
  return [{ type: 'text', text: [header, ...items.map(item => item.text)].join('\n\n') }];
}
