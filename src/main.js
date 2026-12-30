// Edits: the file viewer view. Antigravity loads this page in an isolated frame when a supported
// file opens in the side panel, and passes an opaque URI for that file. The view reads and writes
// the file through Antigravity (MCP Apps resources), autosaves, and attaches Quote and Comment to
// the user's next message as model context.
import { createHost, applyTheme, applyStyleVariables, applyFontCss } from './host.js';
import { decode, encode, fingerprint, changedRange, applyChange, isMarkdown, formatQuote, formatComment, contextBlocks, attachmentLabel,
  outlineOf, countWords, sourcePosition } from './text.js';
import { DEBUG, debug, debugSink } from './debug.js';

const VERSION = '0.7.0';
const AUTOSAVE_DELAY = 800, RETRY_DELAY = 3000, DRAFT_DELAY = 400;
// Outside changes are found by re-reading the file, so large files are checked less often.
const SYNC_INTERVAL = 2000, SYNC_MAX = 15000, SYNC_BYTES_PER_MS = 256;
const WRITE_METHOD = 'com.google.antigravity/resources/write';
const RESOURCES_KEY = 'com.google.antigravity/resources';
const mac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
const keys = text => mac ? text : text.replace(/⌥⌘/g, 'Ctrl+Alt+').replace(/⇧⌘/g, 'Ctrl+Shift+').replace(/⌘/g, 'Ctrl+').replace(/⌥/g, 'Alt+');

const $ = id => document.getElementById(id);
const ui = {
  root: $('edits'), status: $('status'), conflict: $('conflict'), useDisk: $('use-disk'), keepMine: $('keep-mine'),
  undo: $('undo'), redo: $('redo'), find: $('find'), code: $('code'), footer: $('footer'), hint: $('hint'),
  attached: $('attached'), attachedLabel: $('attached-label'), clearAttached: $('clear-attached'),
  popup: $('selection'), comment: $('comment'), quote: $('quote'),
  composer: $('composer'), composerInput: $('composer-input'), cancel: $('composer-cancel'), submit: $('composer-submit'),
  restored: $('restored'), discardRestored: $('discard-restored'), saveRestored: $('save-restored'),
  empty: $('empty'), emptyText: $('empty-text'),
  modes: $('modes'), modePreview: $('mode-preview'), modeEdit: $('mode-edit'), preview: $('preview'),
  toolbar: $('toolbar'), format: $('format'), outline: $('outline'), outlineToggle: $('outline-toggle'),
  menu: $('view-menu'), viewToggle: $('view-toggle'), wrap: $('set-wrap'), numbers: $('set-numbers'), wide: $('set-wide'),
  size: $('size-reset'), sizeUp: $('size-up'), sizeDown: $('size-down'), copyAll: $('copy-all'), help: $('help'), shortcuts: $('shortcuts'), shortcutsList: $('shortcuts-list'), shortcutsClose: $('shortcuts-close'), cursor: $('cursor'), stats: $('stats'),
};

const state = {
  file: null, loaded: false, loading: false, saving: null, saveAgain: false, syncing: false,
  // The file as last read or written: its bytes (base64), text, and the editor's document for it.
  baseline: '', baseText: '', baseDoc: null, baseHash: '', eol: '\n', bom: false,
  text: '', // The current text until the editor exists; then the editor holds it.
  settled: false, // The recovery-draft check is over, so editing may begin.
  conflict: false, error: false, message: '', notice: null, canWrite: false, canAttach: false,
  attachments: [], pendingComment: null, revision: 0, draftStored: false, wholeDrafts: false,
  markdown: false, mode: 'edit',
  // A restored draft is matched by file name and contents only, so it is never written until the
  // user types, saves, or chooses Save: two different files can share a name and contents.
  restored: false,
  // Antigravity sends no notice when the user's message (and the attached context) goes out, so
  // attachments start over once the user leaves this pane, which is how a message gets sent.
  attachmentsStale: false,
};

// View settings, saved for every file by the plugin server, which puts them into the page.
const settings = { wrap: true, numbers: true, wide: false, size: 0 };
try { Object.assign(settings, JSON.parse(ui.root.dataset.settings || '{}')); } catch { /* the defaults */ }

// The editor and the preview are set up the first time they are shown. (esbuild compiles require()
// of a bundled module into a synchronous, run-once initializer.) A Markdown file that is only read
// never pays for the editor.
let editor = null, preview = null, find = null;
function ensureEditor() {
  if (editor) return editor;
  const { create } = require('./editor-core.js');
  editor = create({
    parent: ui.code, uri: state.file.name, text: state.text, markdown: state.markdown, wrap: settings.wrap,
    onChange() {
      if (!state.loaded) return;
      state.revision++; state.restored = false;
      if (!state.conflict) { state.error = false; state.message = ''; }
      scheduleDraft(); scheduleSave(); requestRender(); scheduleStats();
      renderPreview(); // A task ticked in the Preview.
    },
    onPosition() { if (dirty()) scheduleDraft(); },
    onSelection() { if (state.mode === 'edit') selectionMoved(); },
    onSave() { save(); },
    onSearch(open) { ui.find.setAttribute('aria-pressed', String(open)); },
  });
  state.baseDoc = editor.doc;
  editor.setReadOnly(!editable());
  return editor;
}
function ensurePreview() {
  return preview ??= require('./preview.js').createPreview(ui.preview, { onChange: () => find?.refresh() });
}
function ensureFind() {
  return find ??= require('./preview-find.js').createPreviewFind({ container: ui.preview, mount: ui.toolbar,
    onToggle(open) { ui.find.setAttribute('aria-pressed', String(open)); } });
}

const editable = () => state.settled && state.canWrite;
const currentText = () => editor ? editor.text : state.text;
// Documents are immutable and share structure, so this compares only what changed, once per edit.
let comparedDoc = null, comparedBase = null, differs = false;
function dirty() {
  if (!state.loaded || !editor) return false;
  const { doc } = editor;
  if (doc !== comparedDoc || state.baseDoc !== comparedBase) {
    comparedDoc = doc; comparedBase = state.baseDoc;
    differs = !doc.eq(state.baseDoc);
  }
  return differs;
}
let saveTimer = 0, draftTimer = 0, noticeTimer = 0;

const host = createHost({ name: 'Edits', version: VERSION });

// ---- Rendering --------------------------------------------------------------------------------

// Writes to the DOM only when a value changed: render() runs on every edit.
const written = new Map();
function set(el, key, value) {
  let values = written.get(el);
  if (!values) written.set(el, values = {});
  if (values[key] === value) return;
  values[key] = value;
  if (key.startsWith('data-') || key.startsWith('aria-')) el.setAttribute(key, value); else el[key] = value;
}
const previewKeys = [...ui.popup.querySelectorAll('[data-preview-key]')];

let renderFrame = 0;
function requestRender() { renderFrame ||= requestAnimationFrame(render); }

function render() {
  cancelAnimationFrame(renderFrame); renderFrame = 0;
  const unsaved = dirty(), busy = state.saving || unsaved, inPreview = state.mode === 'preview';
  const text = !state.file ? '' : state.loading && !state.loaded ? 'Loading…' : state.conflict || state.error ? state.message :
    !state.settled ? '' : !state.canWrite ? 'Read only' : state.restored && unsaved ? 'Restored unsaved edits' : busy ? 'Saving…' : 'Saved';
  // Preview stays quiet about a file nobody has touched here.
  set(ui.status, 'textContent', inPreview && !state.revision && ['Saved', 'Read only'].includes(text) ? '' : text);
  set(ui.status, 'title', text === 'Saved' ? 'Saved and verified on disk' :
    text === 'Read only' ? 'Antigravity does not allow writing this file from here.' : '');
  set(ui.status, 'data-error', String(state.error));
  set(ui.status, 'data-kind', text === 'Saved' ? 'saved' : text === 'Saving…' ? 'busy' : '');
  set(ui.conflict, 'hidden', !state.conflict);
  set(ui.restored, 'hidden', !(state.restored && unsaved && !state.conflict && state.canWrite));
  set(ui.empty, 'hidden', !!(state.file && (state.loaded || state.loading)));
  set(ui.root, 'data-shown', String(state.loaded));
  set(ui.root, 'data-ready', String(state.settled));
  set(ui.root, 'data-mode', state.mode);
  set(ui.root, 'data-writable', String(editable()));
  set(ui.toolbar, 'hidden', !state.loaded);
  set(ui.modes, 'hidden', !state.markdown || !state.loaded);
  set(ui.outlineToggle, 'hidden', !state.markdown);
  set(ui.format, 'hidden', !state.markdown || inPreview || !editable());
  set(ui.wide, 'hidden', !state.markdown);
  set(ui.modePreview, 'aria-pressed', String(inPreview));
  set(ui.modeEdit, 'aria-pressed', String(!inPreview));
  editor?.setReadOnly(!editable());
  updateHistory();
  const count = state.attachments.length, attached = count > 0 && !state.attachmentsStale;
  set(ui.attached, 'hidden', !attached);
  set(ui.attachedLabel, 'textContent', count === 1 ? '1 item attached to your next message' : `${count} items attached to your next message`);
  set(ui.footer, 'data-error', String(!!state.notice?.error));
  set(ui.hint, 'textContent', state.notice?.text ?? '');
  set(ui.footer, 'hidden', !state.loaded);
  for (const el of previewKeys) set(el, 'textContent', inPreview ? el.dataset.previewKey : keys(el.dataset.editKey));
}

function updateHistory() {
  const { undo, redo } = editor?.history ?? {};
  set(ui.undo, 'disabled', !undo || !editable());
  set(ui.redo, 'disabled', !redo || !editable());
}

function notice(text, error = false) {
  clearTimeout(noticeTimer);
  state.notice = { text, error };
  noticeTimer = setTimeout(() => { state.notice = null; render(); }, error ? 8000 : 5000);
  render();
}

// Markdown files open in Preview, like Antigravity's own viewer; Edit shows the editor. Switching
// keeps the place: both views start at the same line. target may name another one, as { line }, or
// a position for the cursor, as { at, height }.
let editorTop = 0;
function setMode(mode, target = null) {
  if (mode === 'preview' && !state.markdown) mode = 'edit';
  const switched = state.mode !== mode && state.loaded;
  // Read the place before the view goes away.
  const top = target?.line ?? (!switched ? 1 : mode === 'edit' ? preview?.topLine() ?? 1 : editorTop = editor?.topLine() ?? 1);
  state.mode = mode; ticked = 0;
  hideSelection(); closeComposer(false); closePopovers(); ui.shortcuts.close(); find?.hide();
  if (mode === 'preview') renderPreview();
  else if (state.loaded) ensureEditor();
  render(); updateCursor();
  if (mode === 'edit' && state.loaded) {
    if (target?.at !== undefined) editor.placeCursor(target.at, target.height);
    // Bring the cursor along when the reader has moved on since the last edit.
    else if (switched && top > 1 && Math.abs(top - editorTop) > 2) editor.placeCursor(editor.lineStart(Math.floor(top)), 4);
    editor.focus();
  } else if (switched && !target) preview.scrollToLine(top);
}

function renderPreview() {
  if (state.mode === 'preview') ensurePreview().update(currentText());
}

// Shows text in whichever views exist. Call after adopt(), so the base document matches.
function showDocument(text, position) {
  state.text = text;
  if (editor && editor.text !== text) editor.setDocument({ uri: state.file.name, text, selection: position,
    scrollAnchor: position?.scrollAnchor, scrollOffset: position?.scrollOffset });
  updateBaseDoc();
  ticked = 0;
  renderPreview(); scheduleStats();
}
function updateBaseDoc() {
  if (editor) state.baseDoc = editor.text === state.baseText ? editor.doc : require('./editor-core.js').textOfString(state.baseText);
}

// ---- File access through Antigravity ----------------------------------------------------------

async function readDisk() {
  const result = await host.readResource(state.file.resourceUri);
  const content = result?.contents?.[0];
  if (typeof content?.blob === 'string') return content.blob;
  if (typeof content?.text === 'string') return encode(content.text);
  throw new Error('Antigravity returned no contents for this file.');
}

async function writeDisk(blob) {
  const result = await host.request(WRITE_METHOD, { uri: state.file.resourceUri, blob });
  if (result?.isError) throw new Error('Antigravity refused to write the file.');
}

// ---- Recovery drafts (kept by the plugin server, since frames have no lasting storage) --------

async function tool(name, args) {
  const result = await host.callTool(name, args);
  if (result?.isError) throw new Error(result.content?.[0]?.text || `${name} failed.`);
  return result?.structuredContent ?? {};
}

function scheduleDraft() {
  clearTimeout(draftTimer);
  draftTimer = setTimeout(storeDraft, DRAFT_DELAY);
}

// The fingerprint of the file version edits are based on, computed when a draft first needs it.
const baseHash = () => state.baseHash ||= fingerprint(state.baseline);

async function storeDraft() {
  clearTimeout(draftTimer);
  if (!state.settled) return;
  const key = { name: state.file.name, baseHash: baseHash() };
  try {
    if (dirty()) {
      const text = currentText(), position = editor.getPosition();
      state.draftStored = true; // Before the request, so a save that finishes meanwhile clears it.
      if (!state.wholeDrafts) {
        // Only the changed region travels; the file version it applies to is part of the key.
        try { await tool('save_draft', { ...key, patch: changedRange(state.baseText, text), position }); return; } catch { /* try the whole text */ }
      }
      // A plugin server from before patches, still running after an update, wants the whole text.
      await tool('save_draft', { ...key, draft: text, position });
      state.wholeDrafts = true;
    } else if (state.draftStored) {
      state.draftStored = false;
      await tool('clear_draft', key);
    }
  } catch { /* Recovery is best effort; autosave is the primary path. */ }
}

async function clearDraftFor(hash) {
  if (!state.draftStored || !hash) return;
  state.draftStored = false;
  try { await tool('clear_draft', { name: state.file.name, baseHash: hash }); } catch { /* best effort */ }
}

// ---- Loading, saving, syncing ------------------------------------------------------------------

function adopt(base64) {
  const value = decode(base64);
  Object.assign(state, { baseline: base64, baseText: value.text, eol: value.eol, bom: value.bom, baseHash: '' });
  return value.text;
}

async function load() {
  const { file } = state;
  Object.assign(state, { loading: true, loaded: false, settled: false, error: false, message: '', restored: false, draftStored: false });
  render();
  try {
    const disk = await readDisk();
    if (state.file !== file) return;
    const text = adopt(disk);
    state.loaded = true; state.conflict = false;
    // Show the file right away; editing starts once the recovery check below is done.
    showDocument(text);
    setMode(state.markdown ? 'preview' : 'edit', { line: 1 });
    await restoreDraft(file);
    if (state.file !== file) return;
    state.settled = true;
  } catch (error) {
    if (state.file !== file) return;
    state.error = true; state.message = error.message;
    ui.emptyText.textContent = error.message;
  } finally { if (state.file === file) { state.loading = false; render(); } }
}

async function restoreDraft(file) {
  let draft;
  try { ({ draft } = await tool('load_draft', { name: file.name, baseHash: baseHash() })); } catch { /* No recovery available. */ }
  if (!draft || state.file !== file) return;
  const text = draft.patch ? applyChange(state.baseText, draft.patch) : draft.draft;
  if (typeof text !== 'string' || text === state.baseText) return;
  // Restored edits open in the editor so they are visible.
  ensureEditor();
  showDocument(text, draft.position);
  state.draftStored = true; state.restored = true;
  setMode('edit');
}

function scheduleSave(delay = AUTOSAVE_DELAY) {
  clearTimeout(saveTimer); saveTimer = 0;
  if (!editable() || state.conflict || state.restored || !dirty()) return;
  saveTimer = setTimeout(() => { saveTimer = 0; save(); }, delay);
}

// Read-before-write conflict detection and read-back verification, as in Raw-mode editors.
async function write() {
  const { text, doc } = editor;
  try {
    const blob = encode(text, state);
    if (await readDisk() !== state.baseline) {
      state.conflict = true;
      throw new Error('File changed on disk while you were editing.');
    }
    await writeDisk(blob);
    if (await readDisk() !== blob) throw new Error('Save could not be verified. Retrying…');
    const previousHash = state.draftStored ? baseHash() : '';
    Object.assign(state, { baseline: blob, baseText: text, baseDoc: doc, baseHash: '' });
    await clearDraftFor(previousHash);
    if (dirty()) scheduleDraft();
  } catch (error) {
    state.error = true;
    state.message = state.conflict || error.message.endsWith('Retrying…') ? error.message : `${error.message} Retrying…`;
  }
}

function save() {
  state.restored = false;
  if (state.saving) { state.saveAgain = true; return state.saving; }
  clearTimeout(saveTimer); saveTimer = 0;
  if (!editable() || state.conflict || !dirty()) return Promise.resolve();
  state.error = false; state.message = '';
  state.saving = write().finally(() => {
    const again = state.saveAgain;
    state.saving = null; state.saveAgain = false;
    if (state.error && !state.conflict) scheduleSave(RETRY_DELAY);
    else if (dirty()) scheduleSave(again ? 0 : AUTOSAVE_DELAY);
    render();
  });
  render();
  return state.saving;
}

async function useDisk() {
  state.conflict = false; state.error = false; state.message = '';
  try {
    const disk = await readDisk();
    await clearDraftFor(baseHash());
    showDocument(adopt(disk));
  } catch (error) { state.error = true; state.message = error.message; }
  render();
}

async function discardRestored() {
  state.restored = false;
  // Clear first: once the edits are gone from the screen, closing the pane must not bring them back.
  await clearDraftFor(baseHash());
  showDocument(state.baseText);
  render();
}

async function keepMine() {
  try {
    const disk = await readDisk(), previousHash = baseHash();
    adopt(disk); updateBaseDoc();
    state.conflict = false; state.error = false; state.message = '';
    await clearDraftFor(previousHash);
    scheduleDraft();
    save();
  } catch (error) { state.error = true; state.message = error.message; }
  render();
}

// While there are no pending edits, pick up changes made by agents or other apps.
const visible = () => !document.hidden && window.innerWidth > 0; // A frame in a hidden tab has no size.
async function syncFromDisk() {
  if (!state.settled || state.saving || state.conflict || state.syncing || dirty() || !visible()) return;
  state.syncing = true;
  try {
    const { file, revision } = state, disk = await readDisk();
    if (state.file !== file || disk === state.baseline || dirty() || state.saving || state.revision !== revision) return;
    showDocument(adopt(disk));
    notice('Updated with changes made outside Edits.');
  } catch { /* A transient read failure is retried on the next interval. */ }
  finally { state.syncing = false; }
}
let syncTimer = 0;
async function syncLoop() {
  clearTimeout(syncTimer);
  await syncFromDisk();
  clearTimeout(syncTimer);
  syncTimer = setTimeout(syncLoop, Math.max(SYNC_INTERVAL, Math.min(SYNC_MAX, state.baseline.length / SYNC_BYTES_PER_MS)));
}

// ---- Quote and Comment -------------------------------------------------------------------------

async function attach(kind, sel, text) {
  if (state.attachmentsStale) { state.attachments = []; state.attachmentsStale = false; }
  state.attachments.push({ label: attachmentLabel({ kind, name: state.file.name, sel }), text });
  try {
    debug('attach.request', { count: state.attachments.length, caps: host.capabilities });
    const result = await host.request('ui/update-model-context', { content: contextBlocks(state.attachments) });
    debug('attach.result', result);
    render();
    return true;
  } catch (error) {
    debug('attach.error', { message: error?.message, code: error?.code, data: error?.data });
    state.attachments.pop();
    notice('Antigravity did not accept the attachment.', true);
    return false;
  }
}

async function clearAttachments() {
  state.attachments = [];
  try { await host.request('ui/update-model-context', { content: [] }); } catch { /* nothing attached */ }
  render();
  if (state.mode === 'edit') editor?.focus();
}

// The current text's lines, split once per version of the text.
let linesOf = null, lines = [];
function sourceLines() {
  const text = currentText();
  if (text !== linesOf) { linesOf = text; lines = text.split('\n'); }
  return lines;
}
// The nearest nonblank source line, for the context that frames a quote from the preview.
function sourceLine(number, step) {
  const lines = sourceLines();
  for (let n = number + step; n >= 1 && n <= lines.length; n += step) if (lines[n - 1].trim()) return lines[n - 1];
  return '';
}

// A selection in the Markdown preview, mapped to source lines through the blocks' data-line tags.
function previewRange() {
  const selection = document.getSelection();
  if (!selection || selection.isCollapsed || !selection.rangeCount) return null;
  let range = selection.getRangeAt(0);
  if (!ui.preview.contains(range.commonAncestorContainer)) {
    // Dragged past the edge of the Preview: keep the part inside it.
    if (!range.intersectsNode(ui.preview)) return null;
    range = range.cloneRange();
    if (!ui.preview.contains(range.startContainer)) range.setStart(ui.preview, 0);
    if (!ui.preview.contains(range.endContainer)) range.setEnd(ui.preview, ui.preview.childNodes.length);
  }
  return range.startContainer === range.endContainer && !range.toString().trim() ? null : range;
}
// The first or last visible character of a selection, as { node, at }. A selection often ends at the
// very start of the next block (a triple click does), which holds none of its text.
function edgeCharacter(range, atEnd) {
  let node = atEnd ? range.endContainer : range.startContainer, offset = atEnd ? range.endOffset : range.startOffset;
  const walker = document.createTreeWalker(ui.preview, NodeFilter.SHOW_TEXT), step = () => atEnd ? walker.previousNode() : walker.nextNode();
  if (node.nodeType !== 3) {
    // Between two elements: go on from the nearest text inside the selection.
    const child = node.childNodes[offset];
    if (child) { walker.currentNode = child; node = !atEnd && child.nodeType === 3 ? child : step(); }
    else {
      let last = node;
      while (last.lastChild) last = last.lastChild;
      walker.currentNode = last; node = atEnd && last.nodeType === 3 ? last : step();
    }
    offset = node && atEnd ? node.data.length : 0;
  } else walker.currentNode = node;
  for (; node; node = step(), offset = node && atEnd ? node.data.length : 0) {
    let at = atEnd ? offset - 1 : offset;
    while (at >= 0 && at < node.data.length && !node.data[at].trim()) at += atEnd ? -1 : 1;
    if (at < 0 || at >= node.data.length) continue;
    return { node, at };
  }
  return null;
}
// Where a selection starts or ends on screen. Only its two edge characters are measured: asking for
// every rectangle of a long selection is slow.
function edgeRect(range, atEnd) {
  const found = edgeCharacter(range, atEnd);
  if (!found) return null;
  const edge = document.createRange();
  edge.setStart(found.node, found.at); edge.setEnd(found.node, found.at + 1);
  return edge.getBoundingClientRect();
}
const previewEnds = range => ({ backward: document.getSelection().direction === 'backward', start: edgeRect(range, false), end: edgeRect(range, true) });
// The source lines of a character in the Preview: its own line in a code block or a paragraph, and
// otherwise the lines of the smallest block around it.
function characterLines({ node, at }) {
  const el = node.parentElement.closest('[data-line]'), range = el && preview.linesAt(el);
  if (!range) return null;
  const code = node.parentElement.closest('pre code'), box = code ?? (el.matches('p') ? el : null);
  if (!box) return range;
  const before = document.createRange();
  before.setStart(box, 0); before.setEnd(node, at);
  const breaks = text => text.split('\n').length - 1;
  const fenced = code && /^[\s>]*(?:(?:[-*+]|\d+[.)])\s+)*(?:`{3,}|~{3,})/.test(sourceLines()[range.start - 1] ?? '');
  // Line breaks in the source are kept in the text. If they do not add up, stay with the block.
  if (!code && breaks(box.textContent.trimEnd()) !== range.end - range.start) return range;
  const line = Math.min(range.end, range.start + (fenced ? 1 : 0) + breaks(before.toString()));
  return { start: line, end: line };
}
function previewSelection() {
  const range = previewRange(), from = range && edgeCharacter(range, false), to = range && edgeCharacter(range, true);
  if (!from || !to) return null;
  const selection = document.getSelection(), whole = selection.getRangeAt(0).compareBoundaryPoints(Range.START_TO_START, range) === 0 &&
    selection.getRangeAt(0).compareBoundaryPoints(Range.END_TO_END, range) === 0;
  const text = (whole ? selection.toString() : range.toString()).replace(/^(?:[^\S\n]*\n)+/, '').trimEnd();
  if (!text) return null;
  const first = characterLines(from), last = characterLines(to), total = sourceLines().length;
  const startLine = Math.min(first?.start || 1, total);
  let endLine = Math.min(Math.max(startLine, (last ?? first)?.end || startLine), total);
  // A list item's lines include the blank ones after it.
  while (endLine > startLine && !sourceLines()[endLine - 1].trim()) endLine--;
  // The rest of the block on both sides tells repeated words apart.
  const around = ({ node, at }, after) => {
    const block = node.parentElement.closest('td, th, li, p, pre, h1, h2, h3, h4, h5, h6, [data-line]');
    if (!block || !ui.preview.contains(block)) return '';
    const rest = document.createRange();
    rest.selectNodeContents(block);
    if (after) rest.setStart(node, at + 1); else rest.setEnd(node, at);
    return after ? rest.toString().trimEnd() : rest.toString().trimStart();
  };
  return { text, startLine, endLine, linePrefix: around(from, false), lineSuffix: around(to, true),
    lineBefore: sourceLine(startLine, -1), lineAfter: sourceLine(endLine, 1) };
}

function currentSelection() {
  return state.mode === 'preview' ? previewSelection() : editor?.selection();
}

async function quote() {
  const sel = currentSelection();
  if (!sel || !state.canAttach) return;
  hideSelection();
  if (await attach('quote', sel, formatQuote({ name: state.file.name, sel, unsaved: dirty() })))
    notice('Quote attached to your next message.');
}

// The Preview's selection moves into the comment box with the focus, so the text a comment is about is
// marked meanwhile, and selected again afterwards.
let commented = null;
function openComposer() {
  const sel = currentSelection();
  if (!sel || !state.canAttach) return;
  commented = state.mode === 'preview' ? previewRange().cloneRange() : null;
  if (commented && window.Highlight) CSS.highlights.set('edits-comment', new Highlight(commented));
  const spot = selectionSpot();
  state.pendingComment = sel;
  hideSelection();
  ui.composer.hidden = false;
  ui.composerInput.value = '';
  ui.composerInput.style.height = '';
  ui.submit.disabled = true;
  place(ui.composer, spot ?? { top: 80, bottom: 80, left: 24 });
  ui.composerInput.focus();
}

function closeComposer(refocus = true) {
  if (ui.composer.hidden) return;
  ui.composer.hidden = true; state.pendingComment = null;
  if (window.Highlight) CSS.highlights.delete('edits-comment');
  if (refocus && state.mode === 'edit') editor?.focus();
  else if (refocus) {
    ui.preview.focus({ preventScroll: true });
    if (commented?.startContainer.isConnected && commented.endContainer.isConnected) {
      const selection = document.getSelection();
      selection.removeAllRanges(); selection.addRange(commented);
    }
  }
  commented = null;
}

async function submitComment() {
  const sel = state.pendingComment, comment = ui.composerInput.value.trim();
  if (!sel || !comment || ui.submit.disabled) return;
  // The box stays open until the comment is attached, so a failure never loses the note.
  ui.submit.disabled = true;
  const attached = await attach('comment', sel, formatComment({ name: state.file.name, sel, comment, unsaved: dirty() }));
  ui.submit.disabled = false;
  if (!attached || state.pendingComment !== sel) return;
  closeComposer();
  hideSelection();
  notice('Comment attached to your next message.');
}

// The end of the selection the user is at: below the last line, or above the first one after
// selecting upward. When that end is off screen, the other one, or else the bottom of the pane.
function selectionSpot() {
  let ends = null;
  if (state.mode === 'preview') { const range = previewRange(); ends = range && previewEnds(range); }
  else if (editor?.hasSelection) ends = editor.selectionEnds();
  if (!ends) return null;
  const pane = (state.mode === 'preview' ? ui.preview : ui.code).getBoundingClientRect();
  const shown = rect => rect && rect.bottom > pane.top && rect.top < pane.bottom;
  const order = ends.backward ? ['start', 'end'] : ['end', 'start'];
  for (const name of order) if (shown(ends[name])) return { left: ends[name].left, top: ends[name].top, bottom: ends[name].bottom, above: name === 'start' };
  const spans = ends.start && ends.end && ends.start.top < pane.top && ends.end.bottom > pane.bottom;
  return spans ? { left: pane.left + 24, top: pane.bottom - 12, bottom: pane.bottom, above: true } : null;
}

// Puts a floating element next to a spot, on its other side when there is no room.
function place(el, spot) {
  const root = ui.root.getBoundingClientRect(), pane = (state.mode === 'preview' ? ui.preview : ui.code).getBoundingClientRect();
  const width = el.offsetWidth, height = el.offsetHeight, over = spot.top - height - 8, under = spot.bottom + 8;
  const above = spot.above ? over > pane.top : under + height > pane.bottom && over > pane.top;
  const top = Math.max(pane.top + 4, Math.min(above ? over : under, pane.bottom - height - 4)) - root.top;
  el.style.left = `${Math.max(8, Math.min(spot.left - root.left - 12, root.width - width - 8))}px`;
  el.style.top = `${top}px`;
}

// While a selection is being made or the page scrolls, nothing is measured or drawn. The pill
// appears once things hold still, so selecting costs no more than the browser's own work.
let pointerDown = false, settleTimer = 0;
function hideSelection() { clearTimeout(settleTimer); if (!ui.popup.hidden) ui.popup.hidden = true; }
function selectionMoved(delay = 120) {
  hideSelection();
  if (!pointerDown) settleTimer = setTimeout(updateSelection, delay);
}
function updateSelection() {
  updateCursor();
  if (pointerDown || !state.loaded || !state.canAttach || !ui.composer.hidden || (state.mode === 'edit' && !editor?.hasFocus)) return hideSelection();
  const spot = selectionSpot();
  if (!spot) return hideSelection();
  ui.popup.hidden = false;
  place(ui.popup, spot);
}

// ---- Status bar --------------------------------------------------------------------------------

const count = (number, word) => `${number.toLocaleString('en-US')} ${word}${number === 1 ? '' : 's'}`;
function updateCursor() {
  if (state.mode === 'preview' || !editor) return set(ui.cursor, 'textContent', '');
  const { line, column, selected } = editor.cursor;
  set(ui.cursor, 'textContent', selected ? `${selected.toLocaleString('en-US')} selected` : `Ln ${line}, Col ${column}`);
}
let statsTimer = 0;
function scheduleStats() { clearTimeout(statsTimer); statsTimer = setTimeout(updateStats, 400); }
function updateStats() {
  const text = currentText();
  if (!state.markdown || text.length > 2e6) return set(ui.stats, 'textContent', count(editor ? editor.doc.lines : sourceLines().length, 'line'));
  const words = countWords(text);
  set(ui.stats, 'textContent', words < 200 ? count(words, 'word') : `${count(words, 'word')} · ${Math.round(words / 230)} min read`);
}

// ---- Outline and view options ------------------------------------------------------------------

// The shortcut sheet: [action, shortcuts, 'md' when it exists only for Markdown files]. A word such as
// "to" between two shortcuts is shown as it is.
const SHORTCUTS = [
  ['View', [['Switch Preview and Edit', ['⇧⌘V'], 'md'], ['Outline', ['⇧⌘O'], 'md'], ['Wrap lines', ['⌥Z']], ['Keyboard shortcuts', ['⌥⌘/']]]],
  ['In the Preview', [['Edit at a word', ['Double-click'], 'md'], ['Switch to Edit', ['E'], 'md'], ['Quote the selection', ['Q'], 'md'],
    ['Comment on the selection', ['C'], 'md']]],
  ['File', [['Find', ['⌘F']], ['Find and replace', ['⌥⌘F']], ['Undo', ['⌘Z']], ['Redo', ['⇧⌘Z']], ['Save now', ['⌘S']]]],
  ['Selected text', [['Quote', ['⌥⌘L']], ['Comment', ['⌥⌘M']]]],
  ['Text style', [['Bold', ['⌘B'], 'md'], ['Italic', ['⌘I'], 'md'], ['Strikethrough', ['⇧⌘X'], 'md'], ['Code', ['⌘E'], 'md'], ['Link', ['⌘K'], 'md']]],
  ['Paragraph', [['Headings', ['⌥⌘1', 'to', '⌥⌘3'], 'md'], ['Plain text', ['⌥⌘0'], 'md'], ['Numbered list', ['⇧⌘7'], 'md'],
    ['Bulleted list', ['⇧⌘8'], 'md'], ['Task list', ['⇧⌘9'], 'md']]],
];
// The keys of a shortcut, one by one: ⇧ ⌘ V, or Ctrl Shift V.
const keyCaps = combo => /^[⌥⇧⌘]/.test(combo) ? (mac ? [...combo] : keys(combo).split('+')) : [combo];
function fillShortcuts() {
  const make = (tag, content, className = '') => {
    const el = Object.assign(document.createElement(tag), { className });
    el.append(...[content].flat()); return el;
  };
  ui.shortcutsList.replaceChildren(...SHORTCUTS.flatMap(([title, all]) => {
    const rows = all.filter(([, , only]) => !only || state.markdown);
    return rows.length ? [make('section', [make('h3', title), make('dl', rows.map(([label, combos]) => make('div', [make('dt', label),
      make('dd', combos.map(combo => combo === 'to' ? combo : make('span', keyCaps(combo).map(cap => make('kbd', cap)), 'edits-keys')))])))])] : [];
  }));
}
// A modal dialog: the page behind it rests, and closing gives the focus back to where it was.
function toggleShortcuts() {
  if (ui.shortcuts.open) return ui.shortcuts.close();
  if (!state.loaded) return;
  closePopovers(); hideSelection(); fillShortcuts();
  ui.shortcuts.showModal();
  ui.shortcutsList.scrollTop = 0;
}

const popovers = [[ui.outline, ui.outlineToggle], [ui.menu, ui.viewToggle]];
function closePopovers() {
  for (const [el, button] of popovers) if (!el.hidden) { el.hidden = true; button.setAttribute('aria-expanded', 'false'); }
}
function togglePopover(el, button) {
  const open = el.hidden;
  closePopovers(); hideSelection();
  if (!open) return;
  if (el === ui.outline) fillOutline();
  el.hidden = false; button.setAttribute('aria-expanded', 'true');
  const current = el.querySelector('[aria-current="true"]') ?? el.querySelector('button:not([hidden])');
  current?.scrollIntoView({ block: 'nearest' }); current?.focus({ preventScroll: true });
}
function fillOutline() {
  const headings = outlineOf(currentText()), lowest = Math.min(...headings.map(heading => heading.level));
  const top = (state.mode === 'preview' ? preview.topLine() : editor.topLine()) + .5;
  const current = headings.findLast(heading => heading.line <= top) ?? headings[0];
  ui.outline.replaceChildren(...headings.map(heading => {
    const button = Object.assign(document.createElement('button'), { type: 'button', textContent: heading.text, title: heading.text });
    button.style.setProperty('--depth', heading.level - lowest);
    button.dataset.depth = heading.level - lowest;
    if (heading === current) button.setAttribute('aria-current', 'true');
    button.addEventListener('click', () => {
      closePopovers();
      if (state.mode === 'preview') { preview.scrollToLine(heading.line); ui.preview.focus({ preventScroll: true }); }
      else { editor.placeCursor(editor.lineStart(heading.line), 4); editor.focus(); }
    });
    return button;
  }));
  if (!headings.length) ui.outline.append(Object.assign(document.createElement('p'), { textContent: 'No headings in this file.' }));
}

function applySettings() {
  for (const [key, el] of [['wrap', ui.wrap], ['numbers', ui.numbers], ['wide', ui.wide]]) {
    ui.root.dataset[key] = String(settings[key]);
    el.setAttribute('aria-checked', String(settings[key]));
  }
  document.documentElement.style.setProperty('--edits-step', settings.size);
  ui.size.textContent = `${Math.round((13 + settings.size) / .13)}%`;
  ui.sizeDown.disabled = settings.size <= -3; ui.sizeUp.disabled = settings.size >= 8;
  editor?.setWrap(settings.wrap); editor?.remeasure();
}
function changeSetting(key, value) {
  settings[key] = value;
  applySettings(); hideSelection();
  tool('save_settings', { settings: { [key]: value } }).catch(() => { /* It still holds for this view. */ });
}

// ---- Working in the Preview --------------------------------------------------------------------

// The text of an element, with a break between its blocks and cells so words do not run together,
// and how far into it a place in one of its text nodes is.
function textWithin(el, node, offset) {
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  let text = '', at = 0, block = null;
  while (walker.nextNode()) {
    const current = walker.currentNode, next = current.parentElement.closest('td, th, p, li, pre, blockquote, h1, h2, h3, h4, h5, h6');
    if (next !== block) { text += '\n'; block = next; }
    if (current === node) at = text.length + offset;
    text += current.data;
  }
  return { text, at };
}
// Double-click opens the editor with the cursor on the same word, at the same height.
function editAt(event) {
  if (event.target.closest('button, a, .edits-task')) return;
  const place = document.caretPositionFromPoint?.(event.clientX, event.clientY), node = place?.offsetNode ?? event.target;
  const el = (node.nodeType === 1 ? node : node.parentElement)?.closest('[data-line]'), range = el && preview.linesAt(el);
  if (!range) return setMode('edit');
  const { text, at } = textWithin(el, node, place?.offset ?? 0);
  const before = sourceLines().slice(0, range.start - 1).reduce((sum, line) => sum + line.length + 1, 0);
  setMode('edit', { at: before + sourcePosition(sourceLines().slice(range.start - 1, range.end).join('\n'), text, at),
    height: event.clientY - ui.preview.getBoundingClientRect().top - 10 });
}

// Ticking a task edits its line in the source, through the editor, so it saves and undoes like typing.
let ticked = 0;
function toggleTask(box) {
  const range = editable() && preview.linesAt(box);
  if (!range) return;
  const line = sourceLines()[range.start - 1], match = /^([\s>]*(?:(?:[-*+]|\d+[.)])\s+)+\[)([ xX])\]/.exec(line);
  if (!match) return;
  const boxes = () => [...ui.preview.querySelectorAll('.edits-task')], index = document.activeElement === box ? boxes().indexOf(box) : -1;
  const at = ensureEditor().lineStart(range.start) + match[1].length;
  ticked++;
  editor.replace(at, at + 1, match[2] === ' ' ? 'x' : ' ');
  if (index >= 0) boxes()[index]?.focus({ preventScroll: true });
}

async function copy(text, button) {
  let copied = false;
  try { await navigator.clipboard.writeText(text); copied = true; } catch {
    const area = Object.assign(document.createElement('textarea'), { value: text });
    document.body.append(area); area.select();
    try { copied = document.execCommand('copy'); } catch { /* not allowed */ }
    area.remove();
  }
  if (!copied) return notice('Copying is not allowed here.', true);
  if (!button) return notice('Copied.');
  if (button.dataset.copied) return;
  const icon = button.innerHTML;
  button.dataset.copied = 'true';
  button.innerHTML = require('./preview.js').COPIED_ICON;
  setTimeout(() => { button.innerHTML = icon; delete button.dataset.copied; }, 1000);
}

// ---- Events ------------------------------------------------------------------------------------

for (const [el, label] of [[ui.undo, 'Undo (⌘Z)'], [ui.redo, 'Redo (⇧⌘Z)'], [ui.find, 'Find (⌘F) · Replace (⌥⌘F)'],
  [ui.comment, 'Comment on the selection'], [ui.quote, 'Quote the selection in your next message']]) el.title = keys(label);
for (const el of ui.root.querySelectorAll('[data-keys]')) el.textContent = keys(el.dataset.keys);
for (const el of [...ui.format.querySelectorAll('button'), ui.help]) el.title = keys(el.title);
for (const el of [ui.popup, ui.undo, ui.redo, ui.format, ui.help])
  for (const type of ['mousedown', 'pointerdown']) el.addEventListener(type, event => event.preventDefault(), { capture: true });
ui.undo.addEventListener('click', () => editor?.undo());
ui.redo.addEventListener('click', () => editor?.redo());
ui.find.addEventListener('click', () => {
  closePopovers();
  if (state.mode === 'edit') return editor?.toggleSearch();
  if (find?.shown) { find.hide(); ui.preview.focus(); } else openFind();
});
// Opens Find in the Preview, starting from a short selection.
function openFind() {
  const range = previewRange(), text = range?.startContainer === range?.endContainer ? range?.toString().trim() ?? '' : '';
  hideSelection(); closePopovers();
  ensureFind().open(text.length <= 200 ? text : '');
}
ui.format.addEventListener('click', event => { const button = event.target.closest('[data-format]'); if (button) editor?.format(button.dataset.format); });
for (const [el, button] of popovers) {
  button.addEventListener('click', () => togglePopover(el, button));
  el.addEventListener('keydown', event => {
    const items = [...el.querySelectorAll('button:not([hidden], :disabled)')], at = items.indexOf(document.activeElement);
    if (event.key === 'Escape') { closePopovers(); button.focus(); }
    else if (event.key === 'ArrowDown') items[(at + 1) % items.length]?.focus();
    else if (event.key === 'ArrowUp') items[(at - 1 + items.length) % items.length]?.focus();
    else return;
    event.preventDefault(); event.stopPropagation();
  });
}
for (const [key, el] of [['wrap', ui.wrap], ['numbers', ui.numbers], ['wide', ui.wide]]) el.addEventListener('click', () => changeSetting(key, !settings[key]));
ui.sizeUp.addEventListener('click', () => changeSetting('size', Math.min(8, settings.size + 1)));
ui.sizeDown.addEventListener('click', () => changeSetting('size', Math.max(-3, settings.size - 1)));
ui.size.addEventListener('click', () => changeSetting('size', 0));
ui.help.addEventListener('click', toggleShortcuts);
ui.shortcutsClose.addEventListener('click', () => ui.shortcuts.close());
ui.shortcuts.addEventListener('click', event => { if (event.target === ui.shortcuts) ui.shortcuts.close(); }); // The backdrop.
ui.shortcuts.addEventListener('close', () => selectionMoved());
ui.copyAll.addEventListener('click', () => { closePopovers(); copy(currentText()); });
// Selecting with the pointer: wait for the release before showing the pill.
window.addEventListener('pointerdown', event => {
  if (!event.target.closest?.('.edits-popover, #outline-toggle, #view-toggle')) closePopovers();
  if (event.button === 0 && event.target.closest?.('.edits-preview, .edits-code')) { pointerDown = true; hideSelection(); }
}, { capture: true });
const released = () => { if (pointerDown) { pointerDown = false; selectionMoved(20); } };
for (const type of ['pointerup', 'pointercancel', 'blur']) window.addEventListener(type, released, { capture: true });
// A release outside the frame can go unseen; the next move tells.
window.addEventListener('pointermove', event => { if (pointerDown && !(event.buttons & 1)) released(); }, { capture: true, passive: true });
ui.preview.addEventListener('dblclick', editAt);
ui.preview.addEventListener('keydown', event => {
  if (event.target.matches('.edits-task') && (event.key === ' ' || event.key === 'Enter')) { event.preventDefault(); toggleTask(event.target); }
});
ui.modePreview.addEventListener('click', () => setMode('preview'));
ui.modeEdit.addEventListener('click', () => setMode('edit'));
// Links open outside the view (http and https only); everything else stays put.
ui.preview.addEventListener('click', event => {
  const box = event.target.closest('.edits-task');
  if (box) return toggleTask(box);
  const link = event.target.closest('a[href]');
  if (!link) return;
  event.preventDefault();
  let url;
  try { url = new URL(link.getAttribute('href'), 'https://invalid.example/'); } catch { return; }
  if (link.getAttribute('href').startsWith('#')) {
    let name = url.hash.slice(1);
    try { name = decodeURIComponent(name); } catch { /* as written */ }
    preview.slug(name)?.scrollIntoView();
  } else if (['http:', 'https:'].includes(url.protocol) && url.hostname !== 'invalid.example') {
    host.request('ui/open-link', { url: url.href }).catch(() => notice('Antigravity could not open the link.', true));
  }
});
ui.useDisk.addEventListener('click', useDisk);
ui.keepMine.addEventListener('click', keepMine);
ui.quote.addEventListener('click', quote);
ui.comment.addEventListener('click', openComposer);
// Copy buttons on Preview code blocks and tables. A table is copied as its Markdown.
ui.preview.addEventListener('click', event => {
  const button = event.target.closest('.edits-copy, .edits-table-copy');
  if (!button) return;
  if (button.matches('.edits-copy')) return copy(button.closest('.edits-codeblock')?.querySelector('code')?.textContent ?? '', button);
  const range = preview.linesAt(button);
  if (range) copy(sourceLines().slice(range.start - 1, range.end).join('\n').trimEnd(), button);
});
// Preview has no text input, so single keys work like the native viewer: C comments, Q quotes, and
// E edits. ⌘Z takes back tasks ticked in this Preview, but never anything older than that.
window.addEventListener('keydown', event => {
  if (state.mode !== 'preview' || !ui.composer.hidden || event.target.closest?.('input, textarea, .edits-popover')) return;
  const key = event.key.toLowerCase(), mod = event.metaKey || event.ctrlKey;
  // Always handled here: left alone, the browser would undo or redo typing in the hidden editor.
  if (mod && !event.altKey && (key === 'z' || key === 'y')) {
    event.preventDefault();
    if (key === 'z' && !event.shiftKey && ticked) { ticked--; editor.undo(); }
    return;
  }
  if (mod && !event.altKey && !event.shiftKey && key === 'a') { event.preventDefault(); document.getSelection().selectAllChildren(ui.preview); return; }
  if (mod || event.altKey) return;
  if (key === '?' && state.loaded) { event.preventDefault(); toggleShortcuts(); return; }
  if (key === 'e' && state.loaded) { event.preventDefault(); setMode('edit'); return; }
  if ((key !== 'c' && key !== 'q') || !previewRange()) return;
  event.preventDefault();
  if (key === 'c') openComposer(); else quote();
});
// The comment box grows with its text, and Add Comment needs some.
ui.composerInput.addEventListener('input', () => {
  ui.submit.disabled = !ui.composerInput.value.trim();
  ui.composerInput.style.height = 'auto';
  ui.composerInput.style.height = `${Math.min(300, ui.composerInput.scrollHeight)}px`;
});
// Preview selections: CodeMirror reports its own, the rendered Markdown needs the document's.
document.addEventListener('selectionchange', () => { if (state.mode === 'preview') selectionMoved(); });
// The pill steps aside while the page scrolls and comes back when it stops.
ui.preview.addEventListener('scroll', () => { if (!document.getSelection().isCollapsed) selectionMoved(150); }, { passive: true });
ui.clearAttached.addEventListener('click', clearAttachments);
ui.cancel.addEventListener('click', () => closeComposer());
// A plain button rather than a form: view frames may block form submission.
ui.submit.addEventListener('click', submitComment);
ui.saveRestored.addEventListener('click', () => save());
ui.discardRestored.addEventListener('click', discardRestored);
ui.composerInput.addEventListener('keydown', event => {
  event.stopPropagation();
  if (event.key === 'Escape') { event.preventDefault(); closeComposer(); }
  else if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) { event.preventDefault(); submitComment(); }
});
window.addEventListener('keydown', event => {
  // Nothing behind the shortcut sheet reacts while it is open.
  if (ui.shortcuts.open) {
    const mod = event.metaKey || event.ctrlKey, toggle = event.key === '?' || (mod && event.altKey && event.code === 'Slash');
    if (toggle || event.key === 'Escape' || (mod && ['f', 's'].includes(event.key.toLowerCase()))) event.preventDefault();
    if (toggle || event.key === 'Escape') ui.shortcuts.close();
    event.stopImmediatePropagation();
    return;
  }
  // The comment box keeps its keys, and AltGr (Ctrl+Alt on Windows) types characters.
  if (!ui.composer.hidden || event.getModifierState('AltGraph')) return;
  if (event.altKey && !event.metaKey && !event.ctrlKey && !event.shiftKey && event.code === 'KeyZ') {
    event.preventDefault(); event.stopImmediatePropagation();
    return changeSetting('wrap', !settings.wrap);
  }
  if ((event.metaKey || event.ctrlKey) && event.shiftKey && !event.altKey && event.code === 'KeyV' && state.markdown && state.loaded) {
    event.preventDefault(); event.stopImmediatePropagation();
    return setMode(state.mode === 'edit' ? 'preview' : 'edit');
  }
  if ((event.metaKey || event.ctrlKey) && event.shiftKey && !event.altKey && event.code === 'KeyO' && state.markdown && state.loaded) {
    event.preventDefault(); event.stopImmediatePropagation();
    return togglePopover(ui.outline, ui.outlineToggle);
  }
  if (!(event.metaKey || event.ctrlKey) || event.shiftKey) return;
  const action = event.altKey ? ({ KeyM: 'comment', KeyL: 'quote', KeyF: 'replace', Slash: 'shortcuts' })[event.code] :
    ({ f: 'find', s: 'save', l: 'quote' })[event.key.toLowerCase()];
  if (!action) return;
  if ((action === 'quote' || action === 'comment') && !(state.mode === 'preview' ? previewRange() : editor?.hasFocus && editor.hasSelection)) return;
  event.preventDefault(); event.stopImmediatePropagation();
  if (action === 'shortcuts') return toggleShortcuts();
  if (action === 'find' && state.mode === 'preview') { if (state.loaded) openFind(); return; }
  if (action === 'replace' && state.mode === 'preview') setMode('edit');
  if (action === 'find' || action === 'replace') editor?.openSearch({ replace: action === 'replace' });
  else if (action === 'save') save();
  else if (action === 'quote') quote();
  else openComposer();
}, { capture: true });
// Frames can be removed without warning, so flush on every chance the page gets.
for (const type of ['pagehide', 'visibilitychange']) window.addEventListener(type, () => {
  if (type === 'visibilitychange' && !document.hidden) return;
  if (dirty()) { storeDraft(); save(); }
});
// Check right away when the pane comes back into view or gets the focus.
for (const type of ['focus', 'resize']) window.addEventListener(type, () => { if (visible()) wake(); });
document.addEventListener('visibilitychange', () => { if (visible()) wake(); });
let lastWake = 0;
function wake() {
  if (performance.now() - lastWake < SYNC_INTERVAL) return;
  lastWake = performance.now();
  syncLoop();
}
syncTimer = setTimeout(syncLoop, SYNC_INTERVAL);
window.addEventListener('blur', () => {
  if (!state.attachments.length || !ui.composer.hidden) return;
  state.attachmentsStale = true;
  render();
});

// ---- Host connection ---------------------------------------------------------------------------

// Antigravity's Google Sans option: load the same web font the app uses (declared in the view's
// CSP by the server) and apply the app's own variable-font settings (styles.css).
const GOOGLE_SANS_URL = 'https://fonts.googleapis.com/css2?family=Google+Sans:ital,wght@0,400..700;1,400..700&family=Google+Sans+Flex:ROND,opsz,slnt,wdth,wght@0..100,6..144,-10..0,92..100,100..1000&display=swap';
function applyFont(fontFamily) {
  const googleSans = /google sans/i.test(fontFamily || '');
  if (googleSans) document.body.dataset.agyFont = 'google-sans'; else delete document.body.dataset.agyFont;
  if (googleSans && !document.getElementById('google-sans')) {
    document.head.append(Object.assign(document.createElement('link'), { id: 'google-sans', rel: 'stylesheet', href: GOOGLE_SANS_URL }));
  }
}

function applyContext(context) {
  if (!context) return;
  if (context.theme) applyTheme(context.theme);
  if (context.styles?.variables) {
    applyStyleVariables(context.styles.variables);
    applyFont(context.styles.variables['--font-sans']);
  }
  if (context.styles?.css?.fonts) applyFontCss(context.styles.css.fonts);
  if (context[RESOURCES_KEY]) state.canWrite = !!context[RESOURCES_KEY].write;
}

// Capabilities vary by surface; read them before acting on the first notification.
function refreshCapabilities() {
  state.canWrite = !!host.context[RESOURCES_KEY]?.write;
  state.canAttach = !!host.capabilities?.updateModelContext;
}

function openFile(file) {
  if (!file?.resourceUri || typeof file.resourceUri !== 'string') return;
  refreshCapabilities();
  if (state.file?.resourceUri === file.resourceUri) return;
  state.file = { name: String(file.name || file.resourceUri.split('/').pop() || 'file'), resourceUri: file.resourceUri };
  state.markdown = isMarkdown(state.file.name);
  document.title = `${state.file.name} · Edits`;
  load();
}

host.ontoolinput = params => openFile(params?.arguments?.file);
host.ontoolresult = result => openFile(result?.structuredContent?.file);
host.oncontext = context => { debug('host.context', context); applyContext(context); render(); };

applySettings();
render();
if (DEBUG) {
  debugSink(text => host.callTool('save_draft', { name: '__edits_debug__', baseHash: 'debug', draft: text }));
  window.addEventListener('error', event => debug('window.error', { message: event.message, line: event.lineno }));
  window.addEventListener('unhandledrejection', event => debug('unhandled', { message: event.reason?.message ?? String(event.reason) }));
  window.addEventListener('keydown', event => { if (event.metaKey || event.ctrlKey) debug('key', { key: event.key, code: event.code, alt: event.altKey }); }, { capture: true });
  document.addEventListener('selectionchange', () => { const text = String(document.getSelection()); if (text) debug('dom.selection', { mode: state.mode, length: text.length }); });
  host.onother = message => debug('host.notification', message);
  window.addEventListener('focus', () => debug('window.focus', {}));
  window.addEventListener('blur', () => debug('window.blur', {}));
  for (const id of ['quote', 'comment', 'composer-submit']) document.getElementById(id).addEventListener('click', () => debug(`click.${id}`, {}), { capture: true });
}
try {
  await host.connect();
  debug('connected', { hostInfo: host.info, caps: host.capabilities, contextKeys: Object.keys(host.context), resources: host.context[RESOURCES_KEY], displayMode: host.context.displayMode });
  debug('styles', host.context.styles);
  debug('theme', { theme: host.context.theme, platform: host.context.platform, scheme: getComputedStyle(document.documentElement).colorScheme });
  refreshCapabilities();
  if (!state.file) ui.emptyText.textContent = 'Open a text file from the side panel to edit it here.';
} catch (error) {
  ui.emptyText.textContent = `Edits could not connect to Antigravity: ${error.message}`;
}
render();
