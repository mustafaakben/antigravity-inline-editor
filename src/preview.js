// Rendered pieces of the Preview: tables, front matter, and images (see live-preview.js, which draws
// everything else in the editor itself). Raw HTML in the document is escaped (html: false) and
// markdown-it rejects javascript:, vbscript:, and non-image data: links, so the preview cannot run
// code in this view, which can write files.
import MarkdownIt from 'markdown-it';

const md = new MarkdownIt({ html: false, linkify: true, typographer: false });
const escape = md.utils.escapeHtml;

export const CHECK_ICON = '<svg viewBox="0 -960 960 960" fill="currentColor" aria-hidden="true"><path d="M382-240 154-468l57-57 171 171 367-367 57 57-424 424Z"/></svg>';
export const COPY_ICON = '<svg viewBox="0 -960 960 960" fill="currentColor" aria-hidden="true"><path d="M360-240q-33 0-56.5-23.5T280-320v-480q0-33 23.5-56.5T360-880h360q33 0 56.5 23.5T800-800v480q0 33-23.5 56.5T720-240H360Zm0-80h360v-480H360v480ZM200-80q-33 0-56.5-23.5T120-160v-560h80v560h440v80H200Zm160-240v-480 480Z"/></svg>';
const IMAGE = '<svg viewBox="0 -960 960 960" fill="currentColor" aria-hidden="true"><path d="M200-120q-33 0-56.5-23.5T120-200v-560q0-33 23.5-56.5T200-840h560q33 0 56.5 23.5T840-760v560q0 33-23.5 56.5T760-120H200Zm0-80h560v-560H200v560Zm40-80h480L570-480 450-320l-90-120-120 160Zm-40 80v-560 560Z"/></svg>';
// Rows remember their source line (1-based), so a click in a table finds its place in the text.
md.core.ruler.push('source-lines', state => {
  for (const token of state.tokens) if (token.type === 'tr_open' && token.map) token.attrSet('data-line', String(token.map[0] + 1));
});

// Tables sit in a rounded, scrollable frame, with a button that copies them as Markdown.
md.renderer.rules.table_open = (tokens, idx, options, env, self) => `<div class="edits-table"${self.renderAttrs(tokens[idx])}>` +
  `<button type="button" class="edits-table-copy" aria-label="Copy table as Markdown" title="Copy table as Markdown">${COPY_ICON}</button><div class="edits-table-scroll"><table>\n`;
md.renderer.rules.table_close = () => '</table></div></div>\n';

// The view may not load files or web images (its content policy), so an image that cannot be shown
// becomes a labeled chip instead of a broken picture.
const imageRule = md.renderer.rules.image;
md.renderer.rules.image = (tokens, idx, options, env, self) => {
  const source = tokens[idx].attrGet('src') ?? '';
  if (source.startsWith('data:')) return imageRule(tokens, idx, options, env, self);
  return `<span class="edits-image" title="${escape(source)}">${IMAGE}<span>${escape(tokens[idx].content || source.split('/').pop() || 'Image')}</span></span>`;
};

// Links show their address on hover; ::after in the styles adds the open-in-new icon.
const linkOpen = md.renderer.rules.link_open ?? ((tokens, idx, options, env, self) => self.renderToken(tokens, idx, options));
md.renderer.rules.link_open = (tokens, idx, options, env, self) => {
  const href = tokens[idx].attrGet('href');
  if (href && !tokens[idx].attrGet('title')) tokens[idx].attrSet('title', href);
  return linkOpen(tokens, idx, options, env, self);
};

// Simple "key: value" front matter reads as a small table, as in the native viewer; anything else
// stays as it is written.
export function frontMatterHtml(front) {
  const rows = [];
  for (const line of front.split('\n')) {
    const pair = /^([\w][\w .-]*):(?:\s+(.*))?$/.exec(line), item = /^\s+(?:- )?(.*)$|^- (.*)$/.exec(line);
    if (pair) rows.push([pair[1], pair[2] ?? '']);
    else if (item && rows.length) rows.at(-1)[1] += (rows.at(-1)[1] ? '\n' : '') + (item[1] ?? item[2]);
    else if (line.trim()) return `<pre class="edits-front-matter"><code>${escape(front)}</code></pre>`;
  }
  return `<dl class="edits-front-matter">${rows.map(([key, value]) => `<dt>${escape(key)}</dt><dd>${escape(value.replace(/^(["'])(.*)\1$/, '$2'))}</dd>`).join('')}</dl>`;
}

// References are the document's link definitions, which render to nothing themselves.
export const blockHtml = (source, references = '') => md.render(references ? `${source}\n\n${references}` : source);
export const inlineHtml = source => md.renderInline(source);
