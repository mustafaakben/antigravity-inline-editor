import { EditorState, EditorSelection, Compartment, Prec, Text, Transaction, StateField, StateEffect } from "@codemirror/state";
import { EditorView, keymap, Decoration, ViewPlugin, lineNumbers, highlightActiveLineGutter, highlightSpecialChars, drawSelection, dropCursor,
  rectangularSelection, crosshairCursor, highlightActiveLine } from "@codemirror/view";
import { indentWithTab, undo, redo, undoDepth, redoDepth, isolateHistory, history, defaultKeymap, historyKeymap } from "@codemirror/commands";
import { closeBrackets, autocompletion, closeBracketsKeymap, completionKeymap } from "@codemirror/autocomplete";
import { search, searchKeymap, highlightSelectionMatches } from "@codemirror/search";
import { createFindPanel, openFind, toggleFind, findTheme } from "./find-panel.js";
import { indentUnit, syntaxHighlighting, syntaxTree, ensureSyntaxTree, foldGutter, indentOnInput, defaultHighlightStyle, bracketMatching, foldKeymap } from "@codemirror/language";
import { classHighlighter } from "@lezer/highlight";
import { languageForFile } from "./languages.js";
import { livePreview } from "./live-preview.js";
import { changedRange } from "./text.js";

// CodeMirror's basic setup, without the lint keys: Edits has no linter, and they brought its code along.
const basicSetup = () => [
  lineNumbers(), highlightActiveLineGutter(), highlightSpecialChars(), history(), foldGutter(), drawSelection(), dropCursor(),
  EditorState.allowMultipleSelections.of(true), indentOnInput(), syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
  bracketMatching(), closeBrackets(), autocompletion(), rectangularSelection(), crosshairCursor(), highlightActiveLine(),
  highlightSelectionMatches(),
  keymap.of([...closeBracketsKeymap, ...defaultKeymap, ...searchKeymap, ...historyKeymap, ...foldKeymap, ...completionKeymap]),
];

// Passages attached to the next message (quotes and comments) are tinted, and keep their place as
// the text around them changes. The value of the effect is the whole list: [{ id, from, to }].
const setAttached = StateEffect.define();
const attachedField = StateField.define({
  create: () => Decoration.none,
  update(value, tr) {
    value = value.map(tr.changes);
    for (const effect of tr.effects) if (effect.is(setAttached)) {
      const length = tr.state.doc.length;
      value = Decoration.set(effect.value.filter(({ from, to }) => from < to && to <= length).map(({ id, from, to }) =>
        Decoration.mark({ class: "edits-attached-text", attributes: { "data-attached": String(id) }, id }).range(from, to)), true);
    }
    return value;
  },
  provide: field => EditorView.decorations.from(field),
});

// Sets up the language of a file ahead of the editor, while the file itself is still being read.
let warmed = null;
export const warm = name => { warmed = { name, language: languageForFile(name) }; };
// The language that warm() set up for this file, or a new one. Used once: an editor keeps its own.
function languageOf(name) {
  const ready = warmed?.name === name ? warmed.language : languageForFile(name);
  warmed = null;
  return ready;
}

// Colors come from the host's MCP Apps style variables (see styles.css), with fallbacks.
const theme = EditorView.theme({
  "&": { height: "100%", backgroundColor: "var(--edits-bg)", color: "var(--edits-fg)", fontSize: "calc(13px + var(--edits-step) * 1px)" },
  "&.cm-focused": { outline: "none" },
  ".cm-scroller": { overflow: "auto", fontFamily: "var(--edits-mono)", lineHeight: "1.65" },
  ".cm-content": { padding: "12px 0 40vh", caretColor: "var(--edits-fg)" },
  ".cm-line": { padding: "0 20px 0 12px" },
  ".cm-gutters": { backgroundColor: "transparent", color: "var(--edits-faint)", border: "none" },
  ".cm-lineNumbers .cm-gutterElement": { paddingLeft: "12px" },
  ".cm-activeLine, .cm-activeLineGutter": { backgroundColor: "var(--edits-active-line)" },
  ".cm-cursor, .cm-dropCursor": { borderLeftColor: "var(--edits-fg)" },
  "&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection": { backgroundColor: "var(--edits-selection) !important" },
  ".cm-panels": { backgroundColor: "var(--edits-bg)", color: "var(--edits-fg)", borderColor: "var(--edits-border)", fontFamily: "inherit" },
  ".cm-searchMatch": { backgroundColor: "var(--edits-match)" },
  ".cm-searchMatch.cm-searchMatch-selected": { backgroundColor: "var(--edits-match-current)", outline: "1px solid var(--edits-ring)" },
  ".cm-matchingBracket": { backgroundColor: "var(--edits-selection)", outline: "1px solid var(--edits-border)" },
  ".cm-nonmatchingBracket": { color: "var(--edits-danger)" },
  ".cm-foldPlaceholder": { background: "var(--edits-hover)", color: "var(--edits-fg)", border: "1px solid var(--edits-border)" },
  ".cm-tooltip": { backgroundColor: "var(--edits-bg-raised)", color: "var(--edits-fg)", border: "1px solid var(--edits-border)" },
  ".cm-tooltip-autocomplete > ul > li[aria-selected]": { backgroundColor: "var(--edits-hover)", color: "var(--edits-fg)" },
  ...findTheme,
});

// Nearest nonblank line, so Markdown's blank paragraph separators do not hide the context.
function neighbor(doc, number, step) {
  for (let n = number + step; n >= 1 && n <= doc.lines; n += step) {
    const text = doc.line(n).text;
    if (text.trim()) return text;
  }
  return "";
}

// Wrapped lines keep the indent of the text they continue, so lists and code stay readable.
const MARKER = /^ *(?:>+ ?)*(?:(?:[-*+]|\d+[.)]) +(?:\[[ xX]\] )?)?/, INDENT = /^ */;
const hangingIndent = markdown => ViewPlugin.fromClass(class {
  constructor(view) { this.decorations = this.build(view); }
  update(update) { if (update.docChanged || update.viewportChanged) this.decorations = this.build(update.view); }
  build(view) {
    const marks = [];
    for (const { from, to } of view.visibleRanges) for (let at = from; at <= to;) {
      const line = view.state.doc.lineAt(at), width = Math.min(40, (markdown ? MARKER : INDENT).exec(line.text)[0].length);
      if (width && line.length > 16) marks.push(Decoration.line({ attributes: { style: `text-indent:-${width}ch;padding-left:calc(12px + ${width}ch)` } }).range(line.from));
      at = line.to + 1;
    }
    return Decoration.set(marks);
  }
}, { decorations: plugin => plugin.decorations });

// ---- Markdown formatting -----------------------------------------------------------------------

// Puts marks such as ** around the selection, or takes them away when they are already there.
function toggleMark(view, mark) {
  const { state } = view, size = mark.length;
  if (state.readOnly) return true;
  view.dispatch(state.changeByRange(range => {
    let { from, to } = range;
    if (range.empty) { const word = state.wordAt(from); if (word) ({ from, to } = word); }
    const text = state.sliceDoc(from, to), run = mark[0];
    const outer = state.sliceDoc(from - size, from) === mark && state.sliceDoc(to, to + size) === mark &&
      // One * inside ** is bold, not italic.
      (size > 1 || (state.sliceDoc(from - 2, from - 1) !== run && state.sliceDoc(to + 1, to + 2) !== run) || state.sliceDoc(from - 3, from) === run.repeat(3));
    if (outer) return { changes: [{ from: from - size, to: from }, { from: to, to: to + size }], range: EditorSelection.range(range.anchor - size, range.head - size) };
    if (text.length > size * 2 && text.startsWith(mark) && text.endsWith(mark) && !(size === 1 && text[1] === run))
      return { changes: { from, to, insert: text.slice(size, -size) }, range: EditorSelection.range(from, to - size * 2) };
    return { changes: [{ from, insert: mark }, { from: to, insert: mark }], range: EditorSelection.range(range.anchor + size, range.head + size) };
  }), { userEvent: "input.format", scrollIntoView: true });
  return true;
}
// Typing a mark over a selection wraps the selection instead of replacing it.
const wrapSelection = EditorView.inputHandler.of((view, from, to, text) => {
  if (!["*", "_", "`", "~"].includes(text) || view.state.readOnly || view.state.selection.ranges.some(range => range.empty)) return false;
  view.dispatch(view.state.changeByRange(range => ({ changes: [{ from: range.from, insert: text }, { from: range.to, insert: text }],
    range: EditorSelection.range(range.anchor + 1, range.head + 1) })), { userEvent: "input.type" });
  return true;
});
function insertLink(view) {
  const { state } = view, { from, to } = state.selection.main;
  if (state.readOnly) return true;
  const text = state.sliceDoc(from, to), isUrl = /^https?:\/\/\S+$/.test(text);
  const insert = isUrl ? `[](${text})` : `[${text}](url)`;
  view.dispatch({ changes: { from, to, insert }, userEvent: "input.format", scrollIntoView: true,
    selection: isUrl || !text ? { anchor: from + 1 } : { anchor: from + text.length + 3, head: from + text.length + 6 } });
  return true;
}
// Enter on an empty bullet leaves the list. The blank line it leaves behind keeps Markdown from
// reading the next words as part of the last bullet. Inner bullets step out one level as usual.
function leaveList({ state, dispatch }) {
  const { main } = state.selection, line = state.doc.lineAt(main.head);
  if (state.readOnly || !main.empty || state.selection.ranges.length > 1 || main.head !== line.to || line.number === 1 ||
    !/^ {0,3}(?:[-*+]|\d{1,9}[.)])[ \t]+(?:\[[ xX]\][ \t]*)?$/.test(line.text)) return false;
  const above = state.doc.line(line.number - 1);
  if (!above.text.trim()) return false;
  let items = 0;
  for (let node = syntaxTree(state).resolveInner(line.from + /^ */.exec(line.text)[0].length, 1); node; node = node.parent) if (node.name === "ListItem") items++;
  if (items !== 1) return false;
  dispatch(state.update({ changes: { from: line.from, to: line.to, insert: state.lineBreak }, selection: { anchor: line.from + state.lineBreak.length },
    userEvent: "input", scrollIntoView: true }));
  return true;
}
// The fenced code block that holds the cursor, or null.
function codeAround(state) {
  const { head } = state.selection.main;
  let found = null;
  (ensureSyntaxTree(state, head, 100) ?? syntaxTree(state)).iterate({ from: head, to: head, enter(ref) {
    if (found) return false;
    if (ref.name === "FencedCode") { found = ref.node; return false; }
  } });
  return found;
}
// Puts the cursor on a normal line under the code block it is in. Without a closing fence everything
// down to the end of the file is code, so a missing one is written first.
function leaveCode({ state, dispatch }) {
  if (state.readOnly || state.selection.ranges.length > 1) return false;
  const node = codeAround(state);
  if (!node) return false;
  const { doc, lineBreak } = state, [open, close] = node.getChildren("CodeMark"), last = doc.lineAt(node.to);
  let from = last.to, insert = "";
  if (!close) {
    // In a list or a quote the closing fence needs the same start as the lines of code.
    const first = doc.lineAt(open.from), prefix = first.text.slice(0, open.from - first.from).replace(/[^>\s]/g, " ");
    const quotes = prefix.split(">").length - 1, blank = new RegExp(`^(?:\\s*>){0,${quotes}}\\s*$`).test(last.text);
    // An empty last line becomes the fence; any other line stays as it is.
    if (blank && last.from > first.from) from = last.from; else insert = lineBreak;
    insert += prefix + doc.sliceString(open.from, open.to);
  }
  const blankAt = number => number > doc.lines || !doc.line(number).text.trim();
  // An empty line that is already there is used, unless the next words would then join the text below it.
  if (close && last.number < doc.lines && blankAt(last.number + 1) && blankAt(last.number + 2)) {
    dispatch(state.update({ selection: { anchor: last.to + 1 }, userEvent: "select", scrollIntoView: true }));
    return true;
  }
  const changes = state.changes({ from, to: last.to, insert: insert + lineBreak + (blankAt(last.number + 1) ? "" : lineBreak) });
  const end = from + state.toText(insert).length + 1;
  // An undo step of its own, apart from the words typed next.
  dispatch(state.update({ changes, selection: { anchor: end }, userEvent: "input", annotations: isolateHistory.of("full"), scrollIntoView: true }));
  return true;
}
// Down on the last line of the file has nowhere to go, so in a code block it leaves the block.
function leaveCodeDown(view) {
  const { state } = view, { main } = state.selection;
  if (!main.empty || state.doc.lineAt(main.head).number < state.doc.lines) return false;
  // A long line can take several rows on screen; only the lowest one is the end.
  if (view.moveToLineBoundary(main, true).head < state.doc.length) return false;
  return leaveCode(view);
}
// So does a click in the empty space under a block that ends the file.
function leaveCodeClick(event, view) {
  const { state } = view, end = state.doc.length;
  if (event.button !== 0 || event.detail > 1 || event.shiftKey || event.altKey || event.metaKey || event.ctrlKey || state.readOnly) return false;
  if (event.clientY <= view.documentTop + view.lineBlockAt(end).bottom) return false;
  const atEnd = state.update({ selection: { anchor: end } }).state;
  if (!leaveCode({ state: atEnd, dispatch: ({ changes, selection }) =>
    view.dispatch({ changes, selection, userEvent: "input", annotations: isolateHistory.of("full"), scrollIntoView: true }) })) return false;
  event.preventDefault();
  view.focus();
  return true;
}
// Changes the start of every selected line. next(lines) returns a function from line to new line.
function changeLines(view, next) {
  const { state } = view, { from, to } = state.selection.main;
  if (state.readOnly) return true;
  const lines = [];
  for (let at = from; at <= to;) { const line = state.doc.lineAt(at); lines.push(line); at = line.to + 1; }
  if (lines.length > 1 && lines.at(-1).from === to) lines.pop();
  const used = lines.length > 1 ? lines.filter(line => line.text.trim()) : lines;
  const change = next(used.map(line => line.text));
  view.dispatch({ changes: used.map(line => {
    const text = change(line.text);
    let same = 0; // Keep the shared ending in place, so the cursor stays with its text.
    while (same < Math.min(text.length, line.length) && text.at(-1 - same) === line.text.at(-1 - same)) same++;
    return { from: line.from, to: line.to - same, insert: text.slice(0, text.length - same) };
  }), userEvent: "input.format", scrollIntoView: true });
  return true;
}
const LIST = /^(\s*)(?:(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?)?/;
// Makes the lines headings of one level, or plain text when they already are.
const setHeading = (view, level) => changeLines(view, texts => {
  const prefix = "#".repeat(level) + " ", on = !level || texts.every(text => text.startsWith(prefix));
  return text => (on ? "" : prefix) + text.replace(/^#{1,6}\s+/, "");
});
const FORMATS = {
  bold: view => toggleMark(view, "**"), italic: view => toggleMark(view, "*"), code: view => toggleMark(view, "`"), link: insertLink,
  strike: view => toggleMark(view, "~~"),
  ...Object.fromEntries([1, 2, 3].map(level => [`heading${level}`, view => setHeading(view, level)])), text: view => setHeading(view, 0),
  // Each press goes one level down: text, #, ##, ###, text.
  heading: view => changeLines(view, ([first]) => {
    const level = /^(#{1,6})\s/.exec(first ?? "")?.[1].length ?? 0, prefix = level >= 3 ? "" : `${"#".repeat(level + 1)} `;
    return text => prefix + text.replace(/^#{1,6}\s+/, "");
  }),
  list: view => changeLines(view, texts => {
    const on = texts.every(text => /^\s*[-*+]\s+(?!\[[ xX]\]\s)/.test(text));
    return text => text.replace(LIST, on ? "$1" : "$1- ");
  }),
  numbered: view => changeLines(view, texts => {
    const on = texts.every(text => /^\s*\d+[.)]\s/.test(text));
    let number = 0;
    return text => text.replace(LIST, on ? "$1" : (_, indent) => `${indent}${++number}. `);
  }),
  task: view => changeLines(view, texts => {
    const on = texts.every(text => /^\s*[-*+]\s+\[[ xX]\]\s/.test(text));
    return text => text.replace(LIST, on ? "$1" : "$1- [ ] ");
  }),
};

function create({ parent, markdown = false, live = false, wrap = true, uri = "", text = "", onChange = () => {}, onPosition = () => {}, onSave = () => {}, onSelection = () => {}, onAttached = () => {}, onSearch = () => {}, onOpen = () => {}, onCopy = () => {} }) {
  const documents = new Map();
  let textOf = null, textValue = "";
  const readOnly = new Compartment(), wrapping = new Compartment();
  let wrapped = wrap;
  // The Preview draws the page its own way and always wraps.
  const drawPage = markdown ? livePreview({ onOpen, onCopy }) : [];
  const wrapExtension = () => live ? drawPage : wrapped ? [EditorView.lineWrapping, hangingIndent(markdown)] : [];
  let currentUri = uri, locked = false, hostChange = false, frame = 0, destroyed = false, selectionFrame = 0;
  // Layout reads are not allowed inside update listeners, so selection consumers run next frame.
  const notifySelection = () => {
    if (!selectionFrame && !destroyed) selectionFrame = requestAnimationFrame(() => {
      selectionFrame = 0;
      if (!destroyed) onSelection();
    });
  };
  let generation = 0, restoreFrame = 0, restoring = false, pendingPosition = null, inChange = false;
  const position = () => {
    if (restoring && pendingPosition) return { ...pendingPosition };
    const top = view.scrollDOM.scrollTop;
    // Update callbacks cannot force a layout read; their existing viewport is sufficient.
    const block = inChange ? view.viewportLineBlocks.find(line => line.bottom > top) ?? view.lineBlockAt(view.viewport.from) : view.lineBlockAtHeight(top);
    return {
      anchor: view.state.selection.main.anchor, head: view.state.selection.main.head,
      scrollTop: top, scrollLeft: view.scrollDOM.scrollLeft,
      scrollAnchor: block.from, scrollOffset: top - block.top,
    };
  };
  const notifyPosition = () => {
    if (!frame && !destroyed && !restoring) frame = requestAnimationFrame(() => {
      frame = 0;
      if (!destroyed && !restoring) onPosition(position());
    });
  };
  const extensions = (fileUri) => [
    basicSetup(), theme, syntaxHighlighting(classHighlighter), languageOf(fileUri), wrapping.of(wrapExtension()), indentUnit.of("  "), EditorState.tabSize.of(2),
    ...(markdown ? [wrapSelection] : []), search({ top: true, createPanel: createFindPanel }), readOnly.of(EditorState.readOnly.of(locked)),
    Prec.highest(keymap.of([
      { key: "Mod-s", preventDefault: true, run: () => { onSave(); return true; } },
      ...(markdown ? [{ key: "Enter", run: leaveList }, { key: "Mod-Enter", run: leaveCode }, { key: "ArrowDown", run: leaveCodeDown }] : []),
      ...(markdown ? [["Mod-b", "bold"], ["Mod-i", "italic"], ["Mod-k", "link"], ["Mod-e", "code"], ["Mod-Shift-x", "strike"],
        ["Mod-Alt-0", "text"], ["Mod-Alt-1", "heading1"], ["Mod-Alt-2", "heading2"], ["Mod-Alt-3", "heading3"],
        ["Mod-Shift-7", "numbered"], ["Mod-Shift-8", "list"], ["Mod-Shift-9", "task"]].map(([key, format]) =>
        ({ key, preventDefault: true, run: FORMATS[format] })) : []),
      indentWithTab, ...searchKeymap,
    ])),
    attachedField,
    EditorView.domEventHandlers({
      mousedown: (event, view) => markdown && leaveCodeClick(event, view),
      scroll() { notifyPosition(); notifySelection(); },
      // A plain click on an attached passage shows it in the list; the cursor still goes there.
      click(event, view) {
        const id = event.target.closest?.("[data-attached]")?.dataset.attached;
        if (id && view.state.selection.main.empty) onAttached?.(Number(id));
        return false;
      },
      keydown(event) {
        if (event.key === "Tab" || ((event.metaKey || event.ctrlKey) && ["s", "f", "h"].includes(event.key.toLowerCase()))) event.stopPropagation();
        return false;
      },
    }),
    EditorView.updateListener.of(update => {
      if (update.docChanged && !hostChange) {
        inChange = true;
        try { onChange(); } finally { inChange = false; }
      }
      if (!hostChange && (update.selectionSet || update.docChanged)) notifyPosition();
      if (update.selectionSet || update.docChanged || update.focusChanged || update.geometryChanged) notifySelection();
    }),
  ];
  const selectionFor = (value, length) => EditorSelection.single(
    Math.max(0, Math.min(length, Number(value?.anchor) || 0)),
    Math.max(0, Math.min(length, Number(value?.head ?? value?.anchor) || 0)),
  );
  const newState = (fileUri, content, selection) => EditorState.create({
    doc: content, selection: selectionFor(selection, content.length), extensions: extensions(fileUri),
  });
  const view = new EditorView({ parent, state: newState(uri, text) });
  view.dom.setAttribute("aria-label", "File editor");
  view.contentDOM.setAttribute("aria-label", "Edit file contents");
  view.dom.dataset.findIgnore = "true";

  function setDocument({ uri: nextUri, text: nextText, selection, scrollTop, scrollLeft, scrollAnchor, scrollOffset }) {
    if (destroyed) return;
    const previous = position();
    documents.set(currentUri, { state: view.state, scroll: restoring ? null : view.scrollSnapshot(), ...previous });
    const saved = documents.get(nextUri);
    const restored = selection ?? saved ?? {};
    const run = ++generation;
    cancelAnimationFrame(restoreFrame);
    cancelAnimationFrame(frame);
    frame = 0;
    const valid = () => !destroyed && generation === run && currentUri === nextUri;
    const finish = () => {
      if (!valid()) return;
      restoring = false;
      pendingPosition = null;
      notifyPosition();
    };
    let state = saved?.state;
    const unchanged = state?.doc.toString() === nextText;
    if (!state) state = newState(nextUri, nextText, restored);
    else if (!unchanged) {
      // Text changed outside the editor (disk sync, conflict choice): apply it as one minimal,
      // undoable edit so earlier undo history survives and ⌘Z can step back past it.
      const { from, to, insert } = changedRange(state.doc.toString(), nextText);
      state = state.update({
        changes: { from, to, insert },
        ...(selection ? { selection: selectionFor(selection, nextText.length) } : {}),
        effects: readOnly.reconfigure(EditorState.readOnly.of(locked)),
        annotations: Transaction.userEvent.of("input.external"),
      }).state;
    } else state = state.update({
      selection: selectionFor(restored, state.doc.length),
      effects: readOnly.reconfigure(EditorState.readOnly.of(locked)),
    }).state;
    currentUri = nextUri;
    const top = scrollTop ?? saved?.scrollTop ?? 0, left = scrollLeft ?? saved?.scrollLeft ?? 0;
    const logicalAnchor = scrollAnchor ?? saved?.scrollAnchor;
    const logicalOffset = scrollOffset ?? saved?.scrollOffset ?? 0;
    const targetAnchor = Math.max(0, Math.min(state.doc.length, Number(logicalAnchor) || 0));
    restoring = true;
    pendingPosition = { anchor: state.selection.main.anchor, head: state.selection.main.head, scrollTop: top, scrollLeft: left, scrollAnchor: targetAnchor, scrollOffset: logicalOffset };
    hostChange = true;
    try {
      view.setState(state);
      if (unchanged && saved.scroll && scrollAnchor === undefined && (scrollTop === undefined || scrollTop === saved.scrollTop) && (scrollLeft === undefined || scrollLeft === saved.scrollLeft)) {
        view.dispatch({ effects: saved.scroll });
        restoreFrame = requestAnimationFrame(() => {
          if (valid()) view.requestMeasure({ read: () => null, write: finish });
        });
        return;
      }
      if (logicalAnchor !== undefined) view.dispatch({ effects: EditorView.scrollIntoView(targetAnchor, { y: "start", yMargin: 0 }) });
    } finally { hostChange = false; }
    // CM applies scrollIntoView after measure writes; correct the offset in the next frame.
    restoreFrame = requestAnimationFrame(() => {
      if (!valid()) return;
      view.requestMeasure({
        read: () => valid() ? logicalAnchor === undefined ? top : view.lineBlockAt(targetAnchor).top + logicalOffset : null,
        write: measuredTop => {
          if (!valid() || measuredTop === null) return;
          view.scrollDOM.scrollTop = measuredTop;
          view.scrollDOM.scrollLeft = left;
          finish();
        },
      });
    });
  }

  return {
    // The document as an immutable value: cheap to hold and compare (unlike its text).
    get doc() { return view.state.doc; },
    get text() {
      const { doc } = view.state;
      if (textOf !== doc) { textOf = doc; textValue = doc.toString(); }
      return textValue;
    },
    setDocument,
    getPosition: position,
    focus() { view.focus(); },
    get hasFocus() { return view.hasFocus; },
    undo() { undo(view); view.focus(); },
    redo() { redo(view); view.focus(); },
    get history() { return { undo: undoDepth(view.state), redo: redoDepth(view.state) }; },
    get hasSelection() { return !view.state.selection.main.empty; },
    // Where the selection starts and ends on screen, without collecting its text. An end that is
    // scrolled far away has no place.
    selectionEnds() {
      const { from, to } = view.state.selection.main;
      return from === to ? null : { backward: view.state.selection.main.head === from, start: view.coordsAtPos(from, 1), end: view.coordsAtPos(to, -1) };
    },
    get cursor() {
      const { main } = view.state.selection, line = view.state.doc.lineAt(main.head);
      return { line: line.number, column: main.head - line.from + 1, selected: main.to - main.from };
    },
    format(name) { FORMATS[name](view); view.focus(); },
    // Preview (true) or Edit (false). The place on screen stays: the cursor's line when it is in
    // view, and otherwise the line at the top.
    setLive(value, { bringCursor = false } = {}) {
      if (live === value) return;
      const pane = view.scrollDOM.getBoundingClientRect(), { head } = view.state.selection.main;
      const at = view.coordsAtPos(head), seen = at && at.top >= pane.top && at.bottom <= pane.bottom, top = this.topLine();
      live = value;
      const line = view.state.doc.line(Math.min(view.state.doc.lines, Math.floor(top)));
      view.dispatch({ effects: [wrapping.reconfigure(wrapExtension()), EditorView.scrollIntoView(seen ? head : line.from, { y: "start", yMargin: seen ? at.top - pane.top : 4 })],
        ...(bringCursor && !seen ? { selection: { anchor: line.from } } : {}) });
    },
    selectAll() { view.dispatch({ selection: { anchor: 0, head: view.state.doc.length } }); view.focus(); },
    // The passages attached to the next message: [{ id, from, to }], replacing the earlier list.
    setAttached(list) { view.dispatch({ effects: setAttached.of(list) }); },
    // Where an attached passage is now, or null once its text is gone.
    attachedRange(id) {
      let found = null;
      view.state.field(attachedField).between(0, view.state.doc.length, (from, to, value) => { if (value.spec.id === id) found = { from, to }; });
      return found;
    },
    // Selects a passage and brings it into view.
    reveal({ from, to }) {
      view.dispatch({ selection: { anchor: from, head: to }, effects: EditorView.scrollIntoView(from, { y: "center" }), userEvent: "select" });
      view.focus();
    },
    setWrap(value) {
      if (wrapped === value) return;
      wrapped = value;
      view.dispatch({ effects: wrapping.reconfigure(wrapExtension()) });
    },
    // Fonts, sizes, or gutters changed outside the editor's knowledge.
    remeasure() { view.requestMeasure(); },
    // The line at the top of the screen, with a fraction for how far into it the screen starts.
    topLine() {
      const top = view.scrollDOM.scrollTop;
      if (top < 8) return 1;
      const block = view.lineBlockAtHeight(top - view.documentPadding.top + 4);
      const first = view.state.doc.lineAt(block.from).number, lines = view.state.doc.lineAt(block.to).number - first + 1; // A table is one block.
      return first + Math.max(0, Math.min(.99, (top - view.documentPadding.top - block.top) / (block.height || 1))) * lines;
    },
    scrollToLine(number) {
      const { doc } = view.state;
      view.dispatch({ effects: EditorView.scrollIntoView(doc.line(Math.max(1, Math.min(doc.lines, Math.floor(number)))).from, { y: "start", yMargin: 4 }) });
    },
    // Puts the cursor at a position, at a height within the pane (in pixels) when one is given.
    placeCursor(at, height) {
      const position = Math.max(0, Math.min(view.state.doc.length, at));
      view.dispatch({ selection: { anchor: position }, effects: EditorView.scrollIntoView(position, height === undefined ? { y: "center" } :
        { y: "start", yMargin: Math.max(4, height) }) });
    },
    lineEnd(number) { const { doc } = view.state; return doc.line(Math.max(1, Math.min(doc.lines, number))).to; },
    lineStart(number) { const { doc } = view.state; return doc.line(Math.max(1, Math.min(doc.lines, number))).from; },
    // Always an undo step of its own.
    replace(from, to, insert) { view.dispatch({ changes: { from, to, insert }, userEvent: "input", annotations: isolateHistory.of("full") }); },
    // Describes the main nonempty selection with 1-based inclusive lines and nearby context.
    selection() {
      const { from, to } = view.state.selection.main;
      if (from === to) return null;
      const doc = view.state.doc, first = doc.lineAt(from);
      let last = doc.lineAt(to);
      if (last.from === to && last.number > first.number) last = doc.line(last.number - 1);
      return {
        from, to, text: doc.sliceString(from, to), startLine: first.number, endLine: last.number,
        linePrefix: doc.sliceString(first.from, from), lineSuffix: doc.sliceString(Math.min(to, last.to), last.to),
        lineBefore: neighbor(doc, first.number, -1), lineAfter: neighbor(doc, last.number, 1),
        // Matches Raw's comment anchors: 50 adjacent characters without line breaks.
        textBefore: doc.sliceString(Math.max(0, from - 200), from).replace(/\n/g, "").slice(-50),
        textAfter: doc.sliceString(to, Math.min(doc.length, to + 200)).replace(/\n/g, "").slice(0, 50),
      };
    },
    setReadOnly(value) {
      if (locked === !!value) return;
      locked = !!value;
      view.dispatch({ effects: readOnly.reconfigure(EditorState.readOnly.of(locked)) });
    },
    // Find opens without Replace; replace:true opens both. toggleSearch closes an open panel.
    openSearch({ replace = false } = {}) { openFind(view, { replace, onToggle: onSearch }); },
    toggleSearch() { return toggleFind(view, { onToggle: onSearch }); },
    destroy() {
      destroyed = true;
      cancelAnimationFrame(frame);
      cancelAnimationFrame(restoreFrame);
      cancelAnimationFrame(selectionFrame);
      documents.clear();
      view.destroy();
    },
  };
}

export const textOfString = text => Text.of(text.split("\n"));
export { create };
