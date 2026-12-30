// Edits: the file viewer view. Antigravity loads this page in an isolated frame when a supported
// file opens in the side panel, and passes an opaque URI for that file. The view reads and writes
// the file through Antigravity (MCP Apps resources), autosaves, and attaches Quote and Comment to
// the user's next message as model context.
import { createHost, applyTheme, applyStyleVariables, applyFontCss } from './host.js';
import { decode, encode, fingerprint, changedRange, applyChange, isMarkdown, formatQuote, formatComment, contextBlocks, attachmentLabel } from './text.js';
import { DEBUG, debug, debugSink } from './debug.js';

const VERSION = '0.7.0';
const AUTOSAVE_DELAY = 800, RETRY_DELAY = 3000, DRAFT_DELAY = 400;
// Outside changes are found by re-reading the file, so large files are checked less often.
const SYNC_INTERVAL = 2000, SYNC_MAX = 15000, SYNC_BYTES_PER_MS = 256;
const WRITE_METHOD = 'com.google.antigravity/resources/write';
const RESOURCES_KEY = 'com.google.antigravity/resources';
const mac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
const keys = text => mac ? text : text.replace(/⌥⌘/g, 'Ctrl+Alt+').replace(/⇧⌘/g, 'Ctrl+Shift+').replace(/⌘/g, 'Ctrl+');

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

// The editor and the preview are set up the first time they are shown. (esbuild compiles require()
// of a bundled module into a synchronous, run-once initializer.) A Markdown file that is only read
// never pays for the editor.
let editor = null, preview = null;
function ensureEditor() {
  if (editor) return editor;
  const { create } = require('./editor-core.js');
  editor = create({
    parent: ui.code, uri: state.file.name, text: state.text,
    onChange() {
      if (!state.loaded) return;
      state.revision++; state.restored = false;
      if (!state.conflict) { state.error = false; state.message = ''; }
      scheduleDraft(); scheduleSave(); requestRender();
    },
    onPosition() { if (dirty()) scheduleDraft(); },
    onSelection() { updateSelection(); updateHistory(); },
    onSave() { save(); },
    onSearch(open) { ui.find.setAttribute('aria-pressed', String(open)); },
  });
  state.baseDoc = editor.doc;
  editor.setReadOnly(!editable());
  return editor;
}
function ensurePreview() {
  return preview ??= require('./preview.js').createPreview(ui.preview);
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
  // Like the native viewer, Preview stays quiet unless something needs attention.
  set(ui.status, 'textContent', inPreview && ['Saved', 'Read only'].includes(text) ? '' : text);
  set(ui.status, 'title', text === 'Saved' ? 'Saved and verified on disk' :
    text === 'Read only' ? 'Antigravity does not allow writing this file from here.' : '');
  set(ui.status, 'data-error', String(state.error));
  set(ui.conflict, 'hidden', !state.conflict);
  set(ui.restored, 'hidden', !(state.restored && unsaved && !state.conflict && state.canWrite));
  set(ui.empty, 'hidden', !!(state.file && (state.loaded || state.loading)));
  set(ui.root, 'data-shown', String(state.loaded));
  set(ui.root, 'data-ready', String(state.settled));
  set(ui.root, 'data-mode', state.mode);
  set(ui.modes, 'hidden', !state.markdown || !state.loaded);
  set(ui.modePreview, 'aria-pressed', String(inPreview));
  set(ui.modeEdit, 'aria-pressed', String(!inPreview));
  editor?.setReadOnly(!editable());
  updateHistory();
  const count = state.attachments.length, attached = count > 0 && !state.attachmentsStale;
  set(ui.attached, 'hidden', !attached);
  set(ui.attachedLabel, 'textContent', count === 1 ? '1 item attached to your next message' : `${count} items attached to your next message`);
  set(ui.footer, 'data-error', String(!!state.notice?.error));
  set(ui.hint, 'textContent', state.notice?.text ?? '');
  // The footer only appears for notices and pending attachments; the native viewer has none.
  set(ui.footer, 'hidden', !state.notice && !attached);
  for (const el of previewKeys) set(el, 'textContent', inPreview ? el.dataset.previewKey : '');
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

// Markdown files open in Preview, like Antigravity's own viewer; Edit shows the editor.
function setMode(mode) {
  if (mode === 'preview' && !state.markdown) mode = 'edit';
  state.mode = mode;
  hideSelection(); closeComposer(false);
  if (mode === 'preview') renderPreview();
  else if (state.loaded) ensureEditor();
  render();
  if (mode === 'edit' && state.loaded) editor.focus();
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
  renderPreview();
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
    setMode(state.markdown ? 'preview' : 'edit');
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
  notice('Restored unsaved edits from your last session. Save or Discard them.');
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
  const range = selection.getRangeAt(0);
  return ui.preview.contains(range.commonAncestorContainer) && selection.toString().trim() ? range : null;
}
function previewRect(range) {
  const rects = range.getClientRects(), end = rects[rects.length - 1] ?? range.getBoundingClientRect();
  return { left: end.left, top: end.top, bottom: end.bottom };
}
function previewSelection() {
  const range = previewRange();
  if (!range) return null;
  const text = document.getSelection().toString();
  const first = preview.linesAt(range.startContainer), last = preview.linesAt(range.endContainer);
  const total = sourceLines().length;
  const startLine = first?.start || 1;
  const endLine = Math.max(startLine, (last ?? first)?.end || startLine);
  return { text, startLine: Math.min(startLine, total), endLine: Math.min(endLine, total), linePrefix: '', lineSuffix: '',
    lineBefore: sourceLine(startLine, -1), lineAfter: sourceLine(endLine, 1), rect: previewRect(range) };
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

function openComposer() {
  const sel = currentSelection();
  if (!sel || !state.canAttach) return;
  state.pendingComment = sel;
  hideSelection();
  ui.composer.hidden = false;
  ui.composerInput.value = '';
  ui.composerInput.style.height = '';
  ui.submit.disabled = true;
  place(ui.composer, sel.rect);
  ui.composerInput.focus();
}

function closeComposer(refocus = true) {
  if (ui.composer.hidden) return;
  ui.composer.hidden = true; state.pendingComment = null;
  if (refocus && state.mode === 'edit') editor?.focus();
}

async function submitComment() {
  const sel = state.pendingComment, comment = ui.composerInput.value.trim();
  if (!sel || !comment) return;
  closeComposer();
  if (await attach('comment', sel, formatComment({ name: state.file.name, sel, comment, unsaved: dirty() })))
    notice('Comment attached to your next message.');
}

// Positions a floating element below the selection end, or above it near the bottom.
function place(el, rect) {
  const root = ui.root.getBoundingClientRect();
  const code = (state.mode === 'preview' ? ui.preview : ui.code).getBoundingClientRect();
  const width = el.offsetWidth, height = el.offsetHeight;
  let top = rect.bottom - root.top + 6;
  if (rect.bottom + 6 + height > code.bottom) top = rect.top - root.top - height - 6;
  el.style.left = `${Math.max(8, Math.min(rect.left - root.left, root.width - width - 8))}px`;
  el.style.top = `${Math.max(code.top - root.top + 4, top)}px`;
}

function hideSelection() { ui.popup.hidden = true; }

function updateSelection() {
  if (!state.loaded || !state.canAttach || !ui.composer.hidden) return hideSelection();
  let rect;
  if (state.mode === 'preview') {
    const range = previewRange();
    rect = range && previewRect(range);
  } else if (editor?.hasSelection && editor.hasFocus) {
    rect = editor.selectionRect();
    const code = rect && ui.code.getBoundingClientRect();
    if (rect && (rect.bottom < code.top || rect.top > code.bottom)) rect = null;
  }
  if (!rect) return hideSelection();
  ui.popup.hidden = false;
  place(ui.popup, rect);
}

// ---- Events ------------------------------------------------------------------------------------

for (const [el, label] of [[ui.undo, 'Undo (⌘Z)'], [ui.redo, 'Redo (⇧⌘Z)'], [ui.find, 'Find (⌘F) · Replace (⌥⌘F)'],
  [ui.comment, 'Comment on the selection'], [ui.quote, 'Quote the selection in your next message']]) el.title = keys(label);
for (const el of ui.root.querySelectorAll('[data-keys]')) el.textContent = keys(el.dataset.keys);
for (const el of [ui.popup, ui.undo, ui.redo])
  for (const type of ['mousedown', 'pointerdown']) el.addEventListener(type, event => event.preventDefault(), { capture: true });
ui.undo.addEventListener('click', () => editor?.undo());
ui.redo.addEventListener('click', () => editor?.redo());
ui.find.addEventListener('click', () => { if (state.mode === 'preview') setMode('edit'); editor?.toggleSearch(); });
ui.modePreview.addEventListener('click', () => setMode('preview'));
ui.modeEdit.addEventListener('click', () => setMode('edit'));
// Links open outside the view (http and https only); everything else stays put.
ui.preview.addEventListener('click', event => {
  const link = event.target.closest('a[href]');
  if (!link) return;
  event.preventDefault();
  let url;
  try { url = new URL(link.getAttribute('href'), 'https://invalid.example/'); } catch { return; }
  if (link.getAttribute('href').startsWith('#')) {
    preview?.finish();
    document.getElementById(decodeURIComponent(url.hash.slice(1)))?.scrollIntoView();
  } else if (['http:', 'https:'].includes(url.protocol) && url.hostname !== 'invalid.example') {
    host.request('ui/open-link', { url: url.href }).catch(() => notice('Antigravity could not open the link.', true));
  }
});
ui.useDisk.addEventListener('click', useDisk);
ui.keepMine.addEventListener('click', keepMine);
ui.quote.addEventListener('click', quote);
ui.comment.addEventListener('click', openComposer);
// Copy buttons on Preview code blocks.
ui.preview.addEventListener('click', async event => {
  const button = event.target.closest('.edits-copy');
  if (!button) return;
  const code = button.closest('.edits-codeblock')?.querySelector('code')?.textContent ?? '';
  let copied = false;
  try { await navigator.clipboard.writeText(code); copied = true; } catch {
    const area = Object.assign(document.createElement('textarea'), { value: code });
    document.body.append(area); area.select();
    try { copied = document.execCommand('copy'); } catch { /* not allowed */ }
    area.remove();
  }
  if (!copied) return notice('Copying is not allowed here.', true);
  const icon = button.innerHTML;
  button.innerHTML = require('./preview.js').COPIED_ICON;
  setTimeout(() => { button.innerHTML = icon; }, 1000);
});
// Preview has no text input, so single keys work like the native viewer: C comments, Q quotes.
window.addEventListener('keydown', event => {
  if (state.mode !== 'preview' || event.metaKey || event.ctrlKey || event.altKey || !ui.composer.hidden) return;
  const key = event.key.toLowerCase();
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
let selectionFrame = 0;
document.addEventListener('selectionchange', () => {
  if (state.mode === 'preview') selectionFrame ||= requestAnimationFrame(() => { selectionFrame = 0; updateSelection(); });
});
ui.preview.addEventListener('scroll', () => { if (!ui.popup.hidden) updateSelection(); }, { passive: true });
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
  if (!(event.metaKey || event.ctrlKey) || event.shiftKey) return;
  const action = event.altKey ? ({ KeyM: 'comment', KeyF: 'replace' })[event.code] :
    ({ f: 'find', s: 'save', l: 'quote' })[event.key.toLowerCase()];
  if (!action) return;
  if ((action === 'quote' || action === 'comment') && !(editor?.hasFocus && editor.hasSelection)) return;
  event.preventDefault(); event.stopImmediatePropagation();
  if ((action === 'find' || action === 'replace') && state.mode === 'preview') setMode('edit');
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
