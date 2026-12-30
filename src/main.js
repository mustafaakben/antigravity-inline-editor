// Edits: the file viewer view. Antigravity loads this page in an isolated frame when a supported
// file opens in the side panel, and passes an opaque URI for that file. The view reads and writes
// the file through Antigravity (MCP Apps resources), autosaves, and attaches Quote and Comment to
// the user's next message as model context.
import { createHost, applyTheme, applyStyleVariables, applyFontCss } from './host.js';
import { decode, encode, fingerprint, changedRange, applyChange, isMarkdown, formatQuote, formatComment, contextBlocks, attachmentLabel,
  outlineOf, slugOf, countWords, syncDelay, clip } from './text.js';
import { DEBUG, debug, debugSink } from './debug.js';

const VERSION = '0.7.0';
const AUTOSAVE_DELAY = 800, RETRY_DELAY = 3000, DRAFT_DELAY = 400;
// Outside changes are found by re-reading the file; text.js (syncDelay) sets the pace.
const SYNC_INTERVAL = 2000;
const WRITE_METHOD = 'com.google.antigravity/resources/write';
const RESOURCES_KEY = 'com.google.antigravity/resources';
const mac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
const keys = text => mac ? text : text.replace(/⌥⌘/g, 'Ctrl+Alt+').replace(/⇧⌘/g, 'Ctrl+Shift+').replace(/⌘/g, 'Ctrl+').replace(/⌥/g, 'Alt+').replace(/⏎/g, 'Enter');

const $ = id => document.getElementById(id);
const ui = {
  root: $('edits'), status: $('status'), conflict: $('conflict'), locked: $('locked'), useDisk: $('use-disk'), keepMine: $('keep-mine'),
  undo: $('undo'), redo: $('redo'), find: $('find'), code: $('code'), footer: $('footer'), hint: $('hint'),
  attached: $('attached'), attachedLabel: $('attached-label'), attachedToggle: $('attached-toggle'), attachments: $('attachments'), clearAttached: $('clear-attached'),
  popup: $('selection'), comment: $('comment'), quote: $('quote'),
  composer: $('composer'), composerInput: $('composer-input'), cancel: $('composer-cancel'), submit: $('composer-submit'),
  restored: $('restored'), discardRestored: $('discard-restored'), saveRestored: $('save-restored'),
  empty: $('empty'), emptyText: $('empty-text'),
  modes: $('modes'), modePreview: $('mode-preview'), modeEdit: $('mode-edit'),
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

// One editor serves both views: Edit shows the text as it is, and Preview draws it as the finished
// page (live-preview.js). It is set up with the first file.
let editor = null;
function ensureEditor() {
  if (editor) return editor;
  const { create } = require('./editor-core.js');
  editor = create({
    parent: ui.code, uri: state.file.name, text: state.text, markdown: state.markdown, live: state.mode === 'preview', wrap: settings.wrap,
    onChange() {
      if (!state.loaded) return;
      quiet = 0;
      state.revision++; state.restored = false;
      if (!state.conflict) { state.error = false; state.message = ''; }
      scheduleDraft(); scheduleSave(); requestRender(); scheduleStats();
    },
    onPosition() { if (dirty()) scheduleDraft(); },
    onSelection() { selectionMoved(); },
    onAttached(id) { openAttachments(id); },
    onOpen: openLink, onCopy: copy,
    onSave() { save(); },
    onSearch(open) { ui.find.setAttribute('aria-pressed', String(open)); },
  });
  state.baseDoc = editor.doc;
  editor.setReadOnly(!editable());
  return editor;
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

let renderFrame = 0;
function requestRender() { renderFrame ||= requestAnimationFrame(render); }

function render() {
  cancelAnimationFrame(renderFrame); renderFrame = 0;
  const unsaved = dirty(), busy = state.saving || unsaved, inPreview = state.mode === 'preview';
  const text = !state.file ? '' : state.loading && !state.loaded ? 'Loading…' : state.conflict || state.error ? state.message :
    !state.settled ? '' : !state.canWrite ? 'Read only' : state.restored && unsaved ? 'Restored unsaved edits' : busy ? 'Saving…' : 'Saved';
  // Preview stays quiet about a file nobody has touched here, but always says when it cannot be edited.
  set(ui.status, 'textContent', inPreview && !state.revision && text === 'Saved' ? '' : text);
  set(ui.status, 'title', text === 'Saved' ? 'Saved and verified on disk' :
    text === 'Read only' ? 'Antigravity lets plugins save only files on this computer.' : '');
  set(ui.status, 'data-error', String(state.error));
  set(ui.status, 'data-kind', text === 'Saved' ? 'saved' : text === 'Saving…' ? 'busy' : '');
  set(ui.conflict, 'hidden', !state.conflict);
  set(ui.locked, 'hidden', !state.loaded || !state.settled || state.canWrite);
  set(ui.restored, 'hidden', !(state.restored && unsaved && !state.conflict && state.canWrite));
  set(ui.empty, 'hidden', !!(state.file && (state.loaded || state.loading)));
  set(ui.root, 'data-shown', String(state.loaded));
  set(ui.root, 'data-ready', String(state.settled));
  set(ui.root, 'data-mode', state.mode);
  set(ui.root, 'data-writable', String(editable()));
  set(ui.toolbar, 'hidden', !state.loaded);
  set(ui.modes, 'hidden', !state.markdown || !state.loaded);
  set(ui.outlineToggle, 'hidden', !state.markdown);
  set(ui.format, 'hidden', !state.markdown || !editable());
  set(ui.wide, 'hidden', !state.markdown);
  set(ui.modePreview, 'aria-pressed', String(inPreview));
  set(ui.modeEdit, 'aria-pressed', String(!inPreview));
  editor?.setReadOnly(!editable());
  updateHistory();
  const count = state.attachments.length, attached = count > 0 && !state.attachmentsStale;
  set(ui.attached, 'hidden', !attached);
  set(ui.attachedLabel, 'textContent', attachedSummary());
  if (!attached && !ui.attachments.hidden) closePopovers();
  set(ui.footer, 'data-error', String(!!state.notice?.error));
  set(ui.hint, 'textContent', state.notice?.text ?? '');
  set(ui.footer, 'hidden', !state.loaded);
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

// Markdown files open in Preview, like Antigravity's own viewer. Switching keeps the place.
function setMode(mode) {
  if (mode === 'preview' && !state.markdown) mode = 'edit';
  const switched = state.mode !== mode;
  state.mode = mode;
  hideSelection(); closeComposer(false); closePopovers(); ui.shortcuts.close();
  // In Edit the cursor comes along when the reader has moved on.
  editor?.setLive(mode === 'preview', { bringCursor: mode === 'edit' });
  if (state.loaded) ensureEditor();
  render(); updateCursor();
  // A file that was just opened is for reading until it is clicked.
  if (state.loaded && (mode === 'edit' || (switched && state.settled))) editor.focus();
}

// Shows text in the editor. Call after adopt(), so the base document matches.
function showDocument(text, position) {
  state.text = text;
  if (editor && editor.text !== text) editor.setDocument({ uri: state.file.name, text, selection: position,
    scrollAnchor: position?.scrollAnchor, scrollOffset: position?.scrollOffset });
  updateBaseDoc();
  scheduleStats();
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
    const reading = readDisk();
    // The editor and the file's language are set up while Antigravity reads the file.
    if (!editor) try { require('./editor-core.js').warm(file.name); } catch { /* create() reports it */ }
    const disk = await reading;
    if (state.file !== file) return;
    const text = adopt(disk);
    quiet = 0;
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
  } finally {
    if (state.file === file) { state.loading = false; render(); }
    debug('load.end', { settled: state.settled, canWrite: state.canWrite, canAttach: state.canAttach, error: state.message, mode: state.mode, resources: host.context[RESOURCES_KEY] });
  }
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
    if (state.file === file && disk === state.baseline) quiet++;
    if (state.file !== file || disk === state.baseline || dirty() || state.saving || state.revision !== revision) return;
    quiet = 0;
    showDocument(adopt(disk));
    notice('Updated with changes made outside Edits.');
  } catch { /* A transient read failure is retried on the next interval. */ }
  finally { state.syncing = false; }
}
let syncTimer = 0, quiet = 0; // quiet: checks in a row that found the file unchanged.
async function syncLoop() {
  clearTimeout(syncTimer);
  await syncFromDisk();
  clearTimeout(syncTimer);
  syncTimer = setTimeout(syncLoop, syncDelay(state.baseline.length, quiet));
}

// ---- Quote and Comment -------------------------------------------------------------------------

// Each quote or comment waiting for the next message: { id, kind, name, sel, comment, unsaved }.
// Antigravity shows them as one chip in the chat box; the list in the footer shows them one by one.
let attachmentIds = 0;
const attachmentText = item => item.kind === 'comment' ? formatComment(item) : formatQuote(item);
const sendAttachments = list => host.request('ui/update-model-context', { content: contextBlocks(list.map(item =>
  ({ label: attachmentLabel(item), text: attachmentText(item) }))) });
// Passages are tinted in the text and followed there, so the list can lead back to them.
function markAttachments() {
  if (!editor) return;
  const live = state.attachmentsStale ? [] : state.attachments.filter(item => item.name === state.file?.name);
  editor.setAttached(live.flatMap(item => {
    const range = editor.attachedRange(item.id) ?? (item.marked ? null : item.sel); // Once marked, only the followed place counts.
    item.marked = true;
    return range ? [{ id: item.id, from: range.from, to: range.to }] : [];
  }));
}
// "2 Comments", "1 Quote", or "3 items" when both kinds wait.
function attachedSummary() {
  const count = state.attachments.length, comments = state.attachments.filter(item => item.kind === 'comment').length;
  const word = comments === count ? 'Comment' : comments ? 'item' : 'Quote';
  return `${count} ${word}${count === 1 ? '' : 's'}`;
}
// Replaces the list with `next`. Antigravity has to take it first; otherwise nothing changes.
async function changeAttachments(next, failure) {
  try {
    debug('attach.request', { count: next.length, caps: host.capabilities });
    debug('attach.result', await sendAttachments(next));
  } catch (error) {
    debug('attach.error', { message: error?.message, code: error?.code, data: error?.data });
    notice(failure, true);
    return false;
  }
  state.attachments = next; state.attachmentsStale = false;
  markAttachments(); render();
  if (!ui.attachments.hidden) fillAttachments();
  return true;
}

function attach(kind, sel, comment = '') {
  const item = { id: ++attachmentIds, kind, name: state.file.name, sel, comment, unsaved: dirty() };
  return changeAttachments([...(state.attachmentsStale ? [] : state.attachments), item], 'Antigravity did not accept the attachment.');
}
const removeAttachment = id => changeAttachments(state.attachments.filter(item => item.id !== id), 'Antigravity did not take the change.');
const editAttachment = (id, comment) => changeAttachments(state.attachments.map(item => item.id === id ? { ...item, comment } : item), 'Antigravity did not take the change.');

async function clearAttachments() {
  state.attachments = [];
  try { await host.request('ui/update-model-context', { content: [] }); } catch { /* nothing attached */ }
  closePopovers(); markAttachments(); render();
  editor?.focus();
}

// The list behind the chip in the footer: every item with its lines, and what can be done with it.
const ICONS = {
  edit: '<svg width="15" height="15" viewBox="0 -960 960 960" fill="currentColor" aria-hidden="true"><path d="M200-200h57l391-391-57-57-391 391v57Zm-80 80v-170l528-527q12-11 26.5-17t30.5-6q16 0 31 6t26 18l55 56q12 11 17.500 26t5.500 30q0 16-5.500 30.500T817-647L290-120H120Zm640-584-56-56 56 56Zm-141 85-28-29 57 57-29-28Z"/></svg>',
  remove: '<svg width="15" height="15" viewBox="0 -960 960 960" fill="currentColor" aria-hidden="true"><path d="M280-120q-33 0-56.500-23.500T200-200v-520h-40v-80h200v-40h240v40h200v80h-40v520q0 33-23.500 56.500T680-120H280Zm400-600H280v520h400v-520ZM360-280h80v-360h-80v360Zm160 0h80v-360h-80v360ZM280-720v520-520Z"/></svg>',
  file: '<svg width="16" height="16" viewBox="0 -960 960 960" fill="currentColor" aria-hidden="true"><path d="M320-240h320v-80H320v80Zm0-160h320v-80H320v80ZM240-80q-33 0-56.500-23.500T160-160v-640q0-33 23.500-56.500T240-880h320l240 240v480q0 33-23.500 56.500T720-80H240Zm280-520v-200H240v640h480v-440H520ZM240-800v200-200 640-640Z"/></svg>',
};
const make = (tag, className, text) => Object.assign(document.createElement(tag), { className, ...(text === undefined ? {} : { textContent: text }) });
const lineLabel = sel => sel.startLine === sel.endLine ? `L${sel.startLine}` : `L${sel.startLine}–${sel.endLine}`;
let editingAttachment = 0;
function fillAttachments(focusId) {
  const items = state.attachments, names = [...new Set(items.map(item => item.name))];
  const header = make('header', 'edits-attachments-head');
  header.innerHTML = ICONS.file;
  header.append(make('span', 'edits-attachments-name', names.length === 1 ? names[0] : `${names.length} files`), make('span', 'edits-attachments-count', String(items.length)));
  const cards = items.map(item => {
    const card = make('article', 'edits-attachment'), top = make('div', 'edits-attachment-top'), here = item.name === state.file?.name;
    card.dataset.id = item.id; card.dataset.kind = item.kind;
    const go = make('button', 'edits-attachment-lines', `${names.length > 1 ? `${item.name} · ` : ''}${lineLabel(item.sel)}`);
    go.type = 'button'; go.title = here ? 'Show in the file' : ''; go.disabled = !here;
    go.addEventListener('click', () => { const range = editor?.attachedRange(item.id); if (range) { closePopovers(); editor.reveal(range); } else notice('That text is no longer in the file.'); });
    const actions = make('span', 'edits-attachment-actions');
    for (const [name, label, run] of [
      ['edit', item.kind === 'comment' ? 'Edit comment' : 'Add a comment', () => { editingAttachment = item.id; fillAttachments(item.id); }],
      ['remove', 'Remove', () => removeAttachment(item.id)]]) {
      const button = make('button', 'edits-icon'); button.type = 'button'; button.title = label; button.setAttribute('aria-label', label);
      button.dataset.action = name; button.innerHTML = ICONS[name]; button.addEventListener('click', run); actions.append(button);
    }
    top.append(go, make('span', 'edits-attachment-kind', item.kind === 'comment' ? 'Comment' : 'Quote'), actions);
    card.append(top);
    if (editingAttachment === item.id) {
      const input = make('textarea', 'edits-attachment-input'), row = make('div', 'edits-composer-actions');
      input.value = item.comment; input.rows = 1; input.placeholder = 'Leave a comment'; input.setAttribute('aria-label', 'Comment');
      const cancel = make('button', 'edits-text-button', 'Cancel'), save = make('button', 'edits-pill-button', 'Save');
      cancel.type = save.type = 'button';
      const size = () => { input.style.height = 'auto'; input.style.height = `${Math.min(200, input.scrollHeight)}px`; save.disabled = !input.value.trim(); };
      const done = () => { editingAttachment = 0; fillAttachments(item.id); };
      const submit = async () => {
        const comment = input.value.trim();
        if (!comment || save.disabled) return;
        save.disabled = true; editingAttachment = 0;
        // A quote that gets a note becomes a comment.
        if (!await changeAttachments(state.attachments.map(other => other.id === item.id ? { ...other, kind: 'comment', comment } : other), 'Antigravity did not take the change.')) { editingAttachment = item.id; save.disabled = false; }
      };
      input.addEventListener('input', size);
      input.addEventListener('keydown', event => {
        if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) { event.preventDefault(); event.stopPropagation(); submit(); }
        else if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); done(); }
        else if (event.key.startsWith('Arrow')) event.stopPropagation();
      });
      cancel.addEventListener('click', done); save.addEventListener('click', submit);
      row.append(cancel, save); card.append(input, row);
      requestAnimationFrame(() => { size(); input.focus(); input.setSelectionRange(input.value.length, input.value.length); });
    } else {
      if (item.comment) card.append(make('p', 'edits-attachment-note', item.comment));
      card.append(make('p', 'edits-attachment-quote', clip(item.sel.text.replace(/\s+/g, ' ').trim(), 140)));
    }
    return card;
  });
  ui.attachments.replaceChildren(header, ...cards);
  const target = focusId && ui.attachments.querySelector(`[data-id="${focusId}"]`);
  if (target) { target.scrollIntoView({ block: 'nearest' }); if (editingAttachment !== focusId) target.querySelector('.edits-attachment-lines:not(:disabled), [data-action]')?.focus({ preventScroll: true }); }
}
function openAttachments(id) {
  if (!state.attachments.length || state.attachmentsStale) return;
  if (ui.attachments.hidden) togglePopover(ui.attachments, ui.attachedToggle);
  fillAttachments(id);
  const card = id && ui.attachments.querySelector(`[data-id="${id}"]`);
  if (card) { card.dataset.flash = 'true'; setTimeout(() => delete card.dataset.flash, 900); }
}

async function quote() {
  const sel = editor?.selection();
  if (!sel || !state.canAttach) return;
  hideSelection();
  if (await attach('quote', sel))
    notice('Quote attached to your next message.');
}

function openComposer() {
  const sel = editor?.selection();
  if (!sel || !state.canAttach) return;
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
  if (refocus) editor?.focus();
}

async function submitComment() {
  const sel = state.pendingComment, comment = ui.composerInput.value.trim();
  if (!sel || !comment || ui.submit.disabled) return;
  // The box stays open until the comment is attached, so a failure never loses the note.
  ui.submit.disabled = true;
  const attached = await attach('comment', sel, comment);
  ui.submit.disabled = false;
  if (!attached || state.pendingComment !== sel) return;
  closeComposer();
  hideSelection();
  notice('Comment attached to your next message.');
}

// The end of the selection the user is at: below the last line, or above the first one after
// selecting upward. When that end is off screen, the other one, or else the bottom of the pane.
function selectionSpot() {
  const ends = editor?.hasSelection ? editor.selectionEnds() : null;
  if (!ends) return null;
  const pane = ui.code.getBoundingClientRect();
  const shown = rect => rect && rect.bottom > pane.top && rect.top < pane.bottom;
  const order = ends.backward ? ['start', 'end'] : ['end', 'start'];
  for (const name of order) if (shown(ends[name])) return { left: ends[name].left, top: ends[name].top, bottom: ends[name].bottom, above: name === 'start' };
  const spans = ends.start && ends.end && ends.start.top < pane.top && ends.end.bottom > pane.bottom;
  return spans ? { left: pane.left + 24, top: pane.bottom - 12, bottom: pane.bottom, above: true } : null;
}

// Puts a floating element next to a spot, on its other side when there is no room.
function place(el, spot) {
  const root = ui.root.getBoundingClientRect(), pane = ui.code.getBoundingClientRect();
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
  if (pointerDown || !state.loaded || !state.canAttach || !ui.composer.hidden || !editor?.hasFocus) return hideSelection();
  const spot = selectionSpot();
  if (!spot) return hideSelection();
  ui.popup.hidden = false;
  place(ui.popup, spot);
}

// ---- Status bar --------------------------------------------------------------------------------

const count = (number, word) => `${number.toLocaleString('en-US')} ${word}${number === 1 ? '' : 's'}`;
function updateCursor() {
  if (!editor) return;
  const { line, column, selected } = editor.cursor;
  set(ui.cursor, 'textContent', selected ? `${selected.toLocaleString('en-US')} selected` : state.mode === 'preview' ? '' : `Ln ${line}, Col ${column}`);
}
let statsTimer = 0;
function scheduleStats() { clearTimeout(statsTimer); statsTimer = setTimeout(updateStats, 400); }
function updateStats() {
  const text = currentText();
  if (!state.markdown || text.length > 2e6) return set(ui.stats, 'textContent', count(editor.doc.lines, 'line'));
  const words = countWords(text);
  set(ui.stats, 'textContent', words < 200 ? count(words, 'word') : `${count(words, 'word')} · ${Math.round(words / 230)} min read`);
}

// ---- Outline and view options ------------------------------------------------------------------

// The shortcut sheet: [action, shortcuts, 'md' when it exists only for Markdown files]. A word such as
// "to" between two shortcuts is shown as it is.
const SHORTCUTS = [
  ['View', [['Switch Preview and Edit', ['⇧⌘V'], 'md'], ['Outline', ['⇧⌘O'], 'md'], ['Open a link in the Preview', ['⌘Click'], 'md'], ['Wrap lines', ['⌥Z']], ['Keyboard shortcuts', ['⌥⌘/']]]],
  ['File', [['Find', ['⌘F']], ['Find and replace', ['⌥⌘F']], ['Undo', ['⌘Z']], ['Redo', ['⇧⌘Z']], ['Save now', ['⌘S']]]],
  ['Selected text', [['Quote', ['⌥⌘L']], ['Comment', ['⌥⌘C']]]],
  ['Text style', [['Bold', ['⌘B'], 'md'], ['Italic', ['⌘I'], 'md'], ['Strikethrough', ['⇧⌘X'], 'md'], ['Code', ['⌘E'], 'md'], ['Link', ['⌘K'], 'md']]],
  ['Paragraph', [['Headings', ['⌥⌘1', 'to', '⌥⌘3'], 'md'], ['Plain text', ['⌥⌘0'], 'md'], ['Numbered list', ['⇧⌘7'], 'md'],
    ['Bulleted list', ['⇧⌘8'], 'md'], ['Task list', ['⇧⌘9'], 'md'], ['Leave a code block', ['⌘⏎'], 'md']]],
];
// The keys of a shortcut, one by one: ⇧ ⌘ V, or Ctrl Shift V.
const keyCaps = combo => combo === '⌘Click' ? [mac ? '⌘' : 'Ctrl', 'Click'] : /^[⌥⇧⌘]/.test(combo) ? (mac ? [...combo] : keys(combo).split('+')) : [combo];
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

const popovers = [[ui.outline, ui.outlineToggle], [ui.menu, ui.viewToggle], [ui.attachments, ui.attachedToggle]];
function closePopovers() {
  for (const [el, button] of popovers) if (!el.hidden) { el.hidden = true; button.setAttribute('aria-expanded', 'false'); }
}
function togglePopover(el, button) {
  const open = el.hidden;
  closePopovers(); hideSelection();
  if (!open) return;
  if (el === ui.outline) fillOutline();
  if (el === ui.attachments) { editingAttachment = 0; fillAttachments(); }
  el.hidden = false; button.setAttribute('aria-expanded', 'true');
  const current = el.querySelector('[aria-current="true"]') ?? el.querySelector('button:not([hidden])');
  current?.scrollIntoView({ block: 'nearest' }); current?.focus({ preventScroll: true });
}
function fillOutline() {
  const headings = outlineOf(currentText()), lowest = Math.min(...headings.map(heading => heading.level));
  const top = editor.topLine() + .5;
  const current = headings.findLast(heading => heading.line <= top) ?? headings[0];
  ui.outline.replaceChildren(...headings.map(heading => {
    const button = Object.assign(document.createElement('button'), { type: 'button', textContent: heading.text, title: heading.text });
    button.style.setProperty('--depth', heading.level - lowest);
    button.dataset.depth = heading.level - lowest;
    if (heading === current) button.setAttribute('aria-current', 'true');
    button.addEventListener('click', () => {
      closePopovers();
      goToLine(heading.line);
    });
    return button;
  }));
  if (!headings.length) ui.outline.append(Object.assign(document.createElement('p'), { textContent: 'No headings in this file.' }));
}

function goToLine(line) { editor.placeCursor(editor.lineEnd(line), 16); editor.focus(); }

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

// Links open outside the view (http and https only), and #heading goes there. Everything else stays put.
function openLink(href) {
  if (href.startsWith('#')) {
    let name = href.slice(1);
    try { name = decodeURIComponent(name); } catch { /* as written */ }
    const used = new Map();
    for (const heading of outlineOf(currentText())) {
      const slug = slugOf(heading.text), count = used.get(slug) ?? 0;
      used.set(slug, count + 1);
      if ((count ? `${slug}-${count}` : slug) === name) return goToLine(heading.line);
    }
    return;
  }
  let url;
  try { url = new URL(href, 'https://invalid.example/'); } catch { return; }
  if (['http:', 'https:'].includes(url.protocol) && url.hostname !== 'invalid.example')
    host.request('ui/open-link', { url: url.href }).catch(() => notice('Antigravity could not open the link.', true));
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
  button.innerHTML = require('./preview.js').CHECK_ICON;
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
ui.find.addEventListener('click', () => { closePopovers(); editor?.toggleSearch(); });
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
  if (!event.target.closest?.('.edits-popover, #outline-toggle, #view-toggle, #attached-toggle')) closePopovers();
  if (event.button === 0 && event.target.closest?.('.cm-scroller')) { pointerDown = true; hideSelection(); }
}, { capture: true });
const released = () => { if (pointerDown) { pointerDown = false; selectionMoved(20); } };
for (const type of ['pointerup', 'pointercancel', 'blur']) window.addEventListener(type, released, { capture: true });
// A release outside the frame can go unseen; the next move tells.
window.addEventListener('pointermove', event => { if (pointerDown && !(event.buttons & 1)) released(); }, { capture: true, passive: true });
ui.modePreview.addEventListener('click', () => setMode('preview'));
ui.modeEdit.addEventListener('click', () => setMode('edit'));
ui.useDisk.addEventListener('click', useDisk);
ui.keepMine.addEventListener('click', keepMine);
ui.quote.addEventListener('click', quote);
ui.comment.addEventListener('click', openComposer);
// Before the Preview is clicked nothing has the focus, but these keys should still reach the page.
window.addEventListener('keydown', event => {
  if (state.mode !== 'preview' || !state.loaded || editor.hasFocus || !ui.composer.hidden || event.target.closest?.('input, textarea, .edits-popover')) return;
  const key = event.key.toLowerCase(), mod = event.metaKey || event.ctrlKey;
  if (event.altKey) return;
  if (mod && (key === 'z' || key === 'y')) { event.preventDefault(); if (key === 'y' || event.shiftKey) editor.redo(); else editor.undo(); }
  else if (mod && !event.shiftKey && key === 'a') { event.preventDefault(); editor.selectAll(); }
  else if (!mod && key === '?') { event.preventDefault(); toggleShortcuts(); }
});
// The comment box grows with its text, and Add Comment needs some.
ui.composerInput.addEventListener('input', () => {
  ui.submit.disabled = !ui.composerInput.value.trim();
  ui.composerInput.style.height = 'auto';
  ui.composerInput.style.height = `${Math.min(300, ui.composerInput.scrollHeight)}px`;
});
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
  const action = event.altKey ? // Not M: on a Mac, ⌥⌘M minimizes every window.
    ({ KeyC: 'comment', KeyL: 'quote', KeyF: 'replace', Slash: 'shortcuts' })[event.code] :
    ({ f: 'find', s: 'save', l: 'quote' })[event.key.toLowerCase()];
  if (!action) return;
  if ((action === 'quote' || action === 'comment') && !(editor?.hasFocus && editor.hasSelection)) return;
  event.preventDefault(); event.stopImmediatePropagation();
  if (action === 'shortcuts') return toggleShortcuts();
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
  quiet = 0;
  if (performance.now() - lastWake < SYNC_INTERVAL) return;
  lastWake = performance.now();
  syncLoop();
}
// Someone is using the pane: back to the full pace, with a check right away if it had slowed down.
for (const type of ['pointermove', 'pointerdown', 'keydown', 'wheel']) window.addEventListener(type, () => {
  if (syncDelay(state.baseline.length, quiet) > syncDelay(state.baseline.length, 0)) wake(); else quiet = 0;
}, { capture: true, passive: true });
syncTimer = setTimeout(syncLoop, SYNC_INTERVAL);
window.addEventListener('blur', () => {
  if (!state.attachments.length || !ui.composer.hidden) return;
  state.attachmentsStale = true;
  markAttachments(); render();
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
