// Markdown Preview for Edits. Claiming .md replaces Antigravity's own Preview, so Edits renders
// one itself, following the native renderer's structure (task circles, framed tables, code blocks
// with a language header and copy button). Raw HTML in the document is escaped (html: false) and
// markdown-it rejects javascript:, vbscript:, and non-image data: links, so the preview cannot run
// code in this view, which can write files.
import MarkdownIt from 'markdown-it';
import { highlightCode, classHighlighter } from '@lezer/highlight';
import { parserForFence } from './languages.js';

const md = new MarkdownIt({ html: false, linkify: true, typographer: false });
const escape = md.utils.escapeHtml;

const CHECK = '<svg viewBox="0 -960 960 960" fill="currentColor" aria-hidden="true"><path d="M382-240 154-468l57-57 171 171 367-367 57 57-424 424Z"/></svg>';
const COPY = '<svg viewBox="0 -960 960 960" fill="currentColor" aria-hidden="true"><path d="M360-240q-33 0-56.5-23.5T280-320v-480q0-33 23.5-56.5T360-880h360q33 0 56.5 23.5T800-800v480q0 33-23.5 56.5T720-240H360Zm0-80h360v-480H360v480ZM200-80q-33 0-56.5-23.5T120-160v-560h80v560h440v80H200Zm160-240v-480 480Z"/></svg>';
export const COPIED_ICON = CHECK;

// GitHub-style task list items, drawn like Antigravity's: a round box, and done items dimmed.
md.core.ruler.after('inline', 'task-lists', state => {
  for (let i = 2; i < state.tokens.length; i++) {
    const token = state.tokens[i];
    if (token.type !== 'inline' || state.tokens[i - 1].type !== 'paragraph_open' || state.tokens[i - 2].type !== 'list_item_open') continue;
    const match = /^\[([ xX])\]\s/.exec(token.content);
    if (!match || token.children[0]?.type !== 'text') continue;
    const checked = match[1] !== ' ';
    token.children[0].content = token.children[0].content.slice(match[0].length);
    const box = new state.Token('html_inline', '', 0);
    box.content = `<span class="edits-task" role="img" aria-label="${checked ? 'Done' : 'Not done'}">${checked ? CHECK : ''}</span>`;
    token.children.unshift(box);
    if (checked) {
      const open = new state.Token('html_inline', '', 0), close = new state.Token('html_inline', '', 0);
      open.content = '<span class="task-checked-content">'; close.content = '</span>';
      token.children.splice(1, 0, open); token.children.push(close);
    }
    state.tokens[i - 2].attrJoin('class', checked ? 'task-list-item task-checked' : 'task-list-item');
  }
});

// Every element remembers the source lines it came from (1-based, inclusive), so a selection in
// the preview can be quoted with line numbers. Lines are relative to the top-level block, so a
// block's HTML stays the same when text above it grows, and its DOM can be kept.
md.core.ruler.push('source-lines', state => {
  let base = 0;
  for (const token of state.tokens) {
    if (!token.map || token.nesting < 0) continue;
    if (token.level === 0) base = token.map[0];
    token.attrSet('data-line', String(token.map[0] - base + 1));
    token.attrSet('data-line-end', String(Math.max(token.map[0] + 1, token.map[1]) - base));
  }
});

// Tables sit in a rounded, scrollable frame.
md.renderer.rules.table_open = (tokens, idx, options, env, self) => `<div class="edits-table"${self.renderAttrs(tokens[idx])}><table>\n`;
md.renderer.rules.table_close = () => '</table></div>\n';

// Links show their address on hover; ::after in the styles adds the open-in-new icon.
const linkOpen = md.renderer.rules.link_open ?? ((tokens, idx, options, env, self) => self.renderToken(tokens, idx, options));
md.renderer.rules.link_open = (tokens, idx, options, env, self) => {
  const href = tokens[idx].attrGet('href');
  if (href && !tokens[idx].attrGet('title')) tokens[idx].attrSet('title', href);
  return linkOpen(tokens, idx, options, env, self);
};

// Code blocks: a language header with a copy button, and the same syntax colors as the editor.
// Colors are added when a block comes near the screen (see createPreview), not while rendering.
function highlight(code, language) {
  const parser = parserForFence(language);
  if (!parser) return null;
  let out = '';
  try {
    highlightCode(code, parser.parse(code), classHighlighter,
      (text, classes) => { out += classes ? `<span class="${classes}">${escape(text)}</span>` : escape(text); },
      () => { out += '\n'; });
    return out;
  } catch { return null; }
}

md.renderer.rules.fence = (tokens, idx, options, env, self) => {
  const token = tokens[idx];
  const language = (token.info || '').trim().split(/\s+/)[0];
  const code = token.content.replace(/\n$/, '');
  return `<div class="edits-codeblock"${self.renderAttrs(token)}>` +
    `<div class="edits-codeblock-header"><span>${escape(language || 'text')}</span>` +
    `<button type="button" class="edits-copy" aria-label="Copy code" title="Copy code">${COPY}</button></div>` +
    `<pre><code${language ? ` data-language="${escape(language)}"` : ''}>${escape(code)}</code></pre></div>\n`;
};
md.renderer.rules.code_block = (tokens, idx, options, env, self) =>
  `<div class="edits-codeblock"${self.renderAttrs(tokens[idx])}><pre><code>${escape(tokens[idx].content.replace(/\n$/, ''))}</code></pre></div>\n`;

// Front matter is shown as a code block rather than rendered as text and a rule.
function splitFrontMatter(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  return match ? { front: match[1], body: text.slice(match[0].length) } : { front: null, body: text };
}

// The document as top-level blocks, each one element: { tokens, line, html }. HTML is made on demand.
function parseBlocks(text) {
  const { front, body } = splitFrontMatter(text);
  const blocks = [], env = {};
  let offset = 0;
  if (front !== null) {
    offset = text.slice(0, text.length - body.length).split('\n').length - 1;
    blocks.push({ line: 0, html: `<pre class="edits-front-matter"><code>${escape(front)}</code></pre>` });
  }
  const tokens = md.parse(body, env);
  for (let start = 0, i = 0, depth = 0; i < tokens.length; i++) {
    depth += tokens[i].nesting;
    if (depth) continue;
    blocks.push({ line: offset + (tokens[start].map?.[0] ?? 0), html: null, tokens: tokens.slice(start, i + 1), env });
    start = i + 1;
  }
  return blocks;
}
function htmlOf(block) {
  if (block.html === null) {
    block.html = md.renderer.render(block.tokens, md.options, block.env);
    block.tokens = block.env = null;
  }
  return block.html;
}

const FIRST_BLOCKS = 40, FIRST_CHARS = 40_000; // Comfortably more than one screen.
const SLICE = 8; // Milliseconds of work before yielding to the browser.
const MANY_BLOCKS = 200;
const PREFIX = 16_000; // Characters parsed for the first screen of a long document.

// Runs work after the browser has painted, or shortly after in a frame that is not painting.
function afterPaint(work) {
  let done = false;
  const run = () => { if (!done) { done = true; work(); } };
  requestAnimationFrame(() => setTimeout(run));
  setTimeout(run, 250);
}

// Renders Markdown into container. The first screen appears at once and the rest streams in; a
// later update() touches only the blocks that changed, so scrolling and selections survive.
export function createPreview(container) {
  let source = null, blocks = [], placed = 0, timer = 0, partial = false;
  const lineOf = new WeakMap(); // top-level element -> its block
  const template = document.createElement('template');

  const near = new IntersectionObserver(entries => {
    for (const { isIntersecting, target } of entries) if (isIntersecting && color(target)) near.unobserve(target);
  }, { root: container, rootMargin: '800px' });
  function color(code) {
    const selection = document.getSelection();
    // Replacing the text would drop a selection inside it; it gets colors next time it scrolls in.
    if (selection && !selection.isCollapsed && selection.containsNode(code, true)) return false;
    const html = highlight(code.textContent, code.dataset.language);
    if (html !== null) code.innerHTML = html;
    return true;
  }

  // Builds the elements for blocks[from, to).
  function build(from, to, colorNow) {
    let html = '';
    for (let i = from; i < to; i++) html += htmlOf(blocks[i]);
    template.innerHTML = html;
    const { content } = template;
    for (let i = from, el = content.firstElementChild; i < to; i++, el = el.nextElementSibling) { blocks[i].el = el; lineOf.set(el, blocks[i]); }
    for (const code of content.querySelectorAll('code[data-language]')) if (colorNow) color(code); else near.observe(code);
    return content;
  }

  function stream() {
    const end = performance.now() + SLICE;
    do {
      const to = Math.min(blocks.length, placed + 20);
      container.append(build(placed, to, false));
      placed = to;
    } while (placed < blocks.length && performance.now() < end);
    timer = placed < blocks.length ? setTimeout(stream) : 0;
  }
  function placeAll() {
    clearTimeout(timer); timer = 0;
    if (placed < blocks.length) { container.append(build(placed, blocks.length, false)); placed = blocks.length; }
  }
  function parseRest() { placeAll(); partial = false; show(parseBlocks(source)); }
  // Completes whatever is still streaming, for callers that need the whole document.
  function finish() {
    if (partial) parseRest();
    placeAll();
  }

  // Replaces the blocks that differ from the ones on screen, keeping equal ones at both ends.
  function show(next) {
    const old = blocks;
    blocks = next;
    container.classList.toggle('edits-long', blocks.length > MANY_BLOCKS);
    let start = 0, oldEnd = old.length, end = blocks.length;
    const keep = (block, previous) => { block.el = previous.el; lineOf.set(block.el, block); };
    while (start < oldEnd && start < end && old[start].html === htmlOf(blocks[start])) { keep(blocks[start], old[start]); start++; }
    while (oldEnd > start && end > start && old[oldEnd - 1].html === htmlOf(blocks[end - 1])) keep(blocks[--end], old[--oldEnd]);
    const after = old[oldEnd]?.el ?? null;
    for (let i = start; i < oldEnd; i++) {
      for (const code of old[i].el.querySelectorAll('code[data-language]')) near.unobserve(code);
      old[i].el.remove();
    }
    // The first screenful goes in now. If nothing is kept below it, the rest can stream in.
    let chars = 0, to = start;
    while (to < end && to - start < FIRST_BLOCKS && chars < FIRST_CHARS) chars += htmlOf(blocks[to++]).length;
    container.insertBefore(build(start, to, true), after);
    if (after) {
      if (to < end) container.insertBefore(build(to, end, false), after);
      placed = blocks.length;
    } else {
      placed = to;
      if (placed < end) timer = setTimeout(stream);
    }
  }

  return {
    update(text) {
      if (text === source) return;
      const first = source === null;
      if (!first) finish();
      source = text;
      // A long document first shows its beginning. Parsing all of it right after corrects anything
      // the cut changed, such as a link defined further down.
      const cut = first && text.length > PREFIX * 2 ? text.lastIndexOf('\n\n', PREFIX) : -1;
      if (cut < 1) return show(parseBlocks(text));
      partial = true;
      show(parseBlocks(text.slice(0, cut + 1)));
      clearTimeout(timer);
      timer = 0;
      afterPaint(() => { if (partial) parseRest(); });
    },
    finish,
    // The 1-based source lines of the block element around a node.
    linesAt(node) {
      const el = (node.nodeType === 1 ? node : node.parentElement)?.closest('[data-line]');
      if (!el || !container.contains(el)) return null;
      let top = el;
      while (top.parentElement !== container) top = top.parentElement;
      const base = lineOf.get(top)?.line ?? 0;
      return { start: base + Number(el.dataset.line), end: base + Number(el.dataset.lineEnd) };
    },
  };
}
