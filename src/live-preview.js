// The writable Preview: the editor's own document, drawn as the finished page. The file stays plain
// Markdown. Marks such as # and ** are only hidden, and come back where the cursor is, so Edit and
// Preview share one text, one cursor, and one undo history.
//
// Two parts draw it. A view plugin styles text and hides marks for what is on screen. A state field
// holds whole blocks (tables and front matter) that are shown rendered until the cursor is in them;
// CodeMirror wants anything that replaces line breaks to come from the state.
import { StateField, StateEffect, EditorState, EditorSelection, Prec, Transaction } from "@codemirror/state";
import { EditorView, Decoration, ViewPlugin, WidgetType } from "@codemirror/view";
import { isolateHistory } from "@codemirror/commands";
import { syntaxTree, ensureSyntaxTree } from "@codemirror/language";
import { sourcePosition } from "./text.js";

const rendered = () => require("./preview.js"); // markdown-it, only once a table or front matter shows.
const macKeys = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
const withMod = event => macKeys ? event.metaKey : event.ctrlKey;

// ---- Where marks are shown ----------------------------------------------------------------------

// `at` is the place whose marks show: the cursor, or null while nobody is writing. It stands still
// while the pointer is down, so text never moves under a click or a drag, and a selection made with
// the pointer shows no marks at all.
// Focus often comes just ahead of a click, as when returning from the chat box, so it shows marks
// only after FOCUS_DELAY, or at once when the cursor is moved or something is typed.
const FOCUS_DELAY = 150;
const setPressed = StateEffect.define(), setFocused = StateEffect.define();
const cursorField = StateField.define({
  create: () => ({ focused: false, pressed: false, dragged: false, at: null }),
  update(value, tr) {
    let { focused, pressed, dragged, at } = value;
    for (const effect of tr.effects) {
      if (effect.is(setPressed)) pressed = effect.value;
      else if (effect.is(setFocused)) focused = effect.value;
    }
    if (tr.selection) dragged = tr.isUserEvent("select.pointer");
    if (tr.docChanged && tr.isUserEvent("input")) pressed = false; // Typing can overtake the release.
    if (tr.isUserEvent("input.type") || (tr.annotation(Transaction.userEvent) === "select" && tr.selection)) focused = true;
    const { main } = tr.state.selection;
    if (!pressed) at = focused && !tr.state.readOnly && (main.empty || !dragged) ? main.head : null;
    else if (at !== null) at = tr.changes.mapPos(at);
    return focused === value.focused && pressed === value.pressed && dragged === value.dragged && at === value.at ? value : { focused, pressed, dragged, at };
  },
});

// ---- Widgets ------------------------------------------------------------------------------------

const element = (tag, className, text = "") => Object.assign(document.createElement(tag), { className, textContent: text });

class Mark extends WidgetType { // A bullet, a rule, or the title of an alert.
  constructor(className, text = "") { super(); this.className = className; this.text = text; }
  eq(other) { return other.className === this.className && other.text === this.text; }
  toDOM() { return element("span", this.className, this.text); }
  ignoreEvent() { return false; }
}

class Task extends WidgetType {
  constructor(checked) { super(); this.checked = checked; }
  eq(other) { return other.checked === this.checked; }
  toDOM(view) {
    const slot = element("span", "edits-li edits-li-task"), box = element("span", "edits-task");
    box.setAttribute("role", "checkbox"); box.setAttribute("aria-checked", String(this.checked));
    box.setAttribute("aria-label", this.checked ? "Done" : "Not done");
    if (this.checked) box.innerHTML = rendered().CHECK_ICON;
    box.addEventListener("mousedown", event => event.preventDefault());
    box.addEventListener("click", () => {
      if (view.state.readOnly) return;
      const line = view.state.doc.lineAt(view.posAtDOM(slot)), found = /\[([ xX])\]/.exec(line.text);
      if (!found) return;
      const from = line.from + found.index + 1;
      view.dispatch({ changes: { from, to: from + 1, insert: found[1] === " " ? "x" : " " }, userEvent: "input.task", annotations: isolateHistory.of("full") });
    });
    slot.append(box);
    return slot;
  }
  ignoreEvent() { return true; }
}

class Inline extends WidgetType { // An image, or a character written as &name;.
  constructor(source) { super(); this.source = source; }
  eq(other) { return other.source === this.source; }
  toDOM() { const el = element("span", ""); el.innerHTML = rendered().inlineHtml(this.source); return el; }
  ignoreEvent() { return false; }
}

// The first line of a code block: its language and a copy button.
class Fence extends WidgetType {
  constructor(language, onCopy) { super(); this.language = language; this.onCopy = onCopy; }
  eq(other) { return other.language === this.language; }
  toDOM(view) {
    const el = element("span", "edits-fence"), button = element("button", "edits-copy");
    button.type = "button"; button.title = "Copy code"; button.setAttribute("aria-label", "Copy code");
    button.innerHTML = rendered().COPY_ICON;
    button.addEventListener("mousedown", event => event.preventDefault());
    button.addEventListener("click", () => {
      let node = syntaxTree(view.state).resolveInner(view.posAtDOM(el), 1);
      while (node && node.name !== "FencedCode") node = node.parent;
      // In a list or a quote every line has its own piece, without the marks before it.
      this.onCopy((node?.getChildren("CodeText") ?? []).map(part => view.state.sliceDoc(part.from, part.to)).join(""), button);
    });
    el.append(element("span", "", this.language), button);
    return el;
  }
  ignoreEvent(event) { return !!event.target.closest?.("button"); }
}

// A table or front matter, rendered. A click puts the cursor at the same word in its source, and a
// selection made inside it becomes the same selection there.
class Block extends WidgetType {
  constructor(kind, source, references, actions) { super(); Object.assign(this, { kind, source, references, actions }); }
  eq(other) { return other.kind === this.kind && other.source === this.source && other.references === this.references; }
  get estimatedHeight() { return this.source.split("\n").length * 34 + 32; }
  toDOM(view) {
    const el = element("div", `edits-block edits-block-${this.kind}`);
    el.innerHTML = this.kind === "table" ? rendered().blockHtml(this.source, this.references) : rendered().frontMatterHtml(this.source);
    // The press focuses the editor. If the cursor is already here, the block would turn into its source
    // before the release, and the click would be lost.
    el.addEventListener("mousedown", event => { if (event.button === 0) view.dispatch({ effects: setPressed.of(true) }); });
    el.addEventListener("click", event => {
      const copy = event.target.closest(".edits-table-copy"), link = event.target.closest("a[href]");
      if (copy) return this.actions.onCopy(this.source, copy);
      if (link) event.preventDefault();
      if (link && (withMod(event) || view.state.readOnly)) return this.actions.onOpen(link.getAttribute("href"));
      const selection = document.getSelection(), start = view.posAtDOM(el) + (this.kind === "front" ? 4 : 0);
      const inside = selection && !selection.isCollapsed && el.contains(selection.anchorNode) && el.contains(selection.focusNode);
      const caret = document.caretPositionFromPoint?.(event.clientX, event.clientY);
      const head = inside ? this.place(el, selection.focusNode, selection.focusOffset) : this.place(el, caret?.offsetNode ?? event.target, caret?.offset ?? 0);
      const anchor = inside ? this.place(el, selection.anchorNode, selection.anchorOffset) : head;
      view.dispatch({ selection: { anchor: start + anchor, head: start + head }, userEvent: "select" });
      view.focus();
    });
    return el;
  }
  // The offset in the source of a place in the rendered block.
  place(el, node, offset) {
    if (!el.contains(node)) node = el;
    const holder = node.nodeType === 1 ? node : node.parentElement, lines = this.source.split("\n");
    const cell = holder.closest("td, th"), row = holder.closest("[data-line]");
    if (cell && row) {
      // Walk to the cell: escaped bars and bars in code do not divide cells.
      const line = lines[Number(row.dataset.line) - 1] ?? "", cells = [], bar = /\\.|`[^`]*`|\|/g;
      let from = /^\s*\|?/.exec(line)[0].length;
      bar.lastIndex = from;
      for (let match; (match = bar.exec(line));) if (match[0] === "|") { cells.push([from, match.index]); from = match.index + 1; }
      if (line.slice(from).trim()) cells.push([from, line.length]);
      const [start, end] = cells[cell.cellIndex] ?? [line.length, line.length], text = line.slice(start, end);
      const before = lines.slice(0, Number(row.dataset.line) - 1).reduce((sum, item) => sum + item.length + 1, 0);
      const lead = /^\s*/.exec(text)[0].length;
      return before + start + Math.max(Math.min(lead, text.length), sourcePosition(text, cell.textContent, offsetWithin(cell, node, offset)));
    }
    const entry = holder.closest("dt, dd");
    if (!entry) return sourcePosition(this.source, el.textContent, offsetWithin(el, node, offset));
    // Front matter: a name, or a value somewhere after its name.
    const name = entry.matches("dd") ? entry.previousElementSibling.textContent : "";
    const start = name ? Math.max(0, `\n${this.source}`.indexOf(`\n${name}:`)) + name.length + 1 : 0;
    return start + sourcePosition(this.source.slice(start), entry.textContent, offsetWithin(entry, node, offset));
  }
  ignoreEvent() { return true; }
}
function offsetWithin(el, node, offset) {
  const range = document.createRange();
  range.setStart(el, 0);
  try { range.setEnd(node, offset); } catch { return 0; }
  return range.toString().length;
}

// ---- Link addresses -----------------------------------------------------------------------------

// Definitions such as [name]: https://…, read once per version of the text and only when needed.
const definitions = new WeakMap(), key = label => label.trim().replace(/\s+/g, " ").toLowerCase();
function definitionsOf(doc) {
  let found = definitions.get(doc);
  if (!found) {
    found = { map: new Map(), text: "" };
    for (const match of doc.toString().matchAll(/^ {0,3}\[([^\]\n]+)\]:[ \t]*<?([^\s>]+)>?.*$/gm)) {
      if (!found.map.has(key(match[1]))) found.map.set(key(match[1]), match[2]);
      found.text += `${match[0]}\n`;
    }
    definitions.set(doc, found);
  }
  return found;
}

// ---- Whole blocks -------------------------------------------------------------------------------

// Where front matter ends, or 0 without any. It has to begin on the first line.
function frontMatterEnd(doc) {
  if (doc.lines < 2 || doc.line(1).text !== "---") return 0;
  for (let n = 2, last = Math.min(doc.lines, 200); n <= last; n++) { const line = doc.line(n); if (line.text === "---") return line.to; }
  return 0;
}

const blockField = actions => StateField.define({
  // The first screens only: the rest is read in the background, and update() follows it.
  create(state) { return blocksOf(state, ensureSyntaxTree(state, Math.min(state.doc.length, 8_000), 40) ?? syntaxTree(state), actions); },
  update(value, tr) {
    const tree = syntaxTree(tr.state);
    // An open block stays open, and a closed one closed, until the pointer is released.
    if (tr.state.field(cursorField).pressed && !tr.docChanged) return value;
    if (!tr.docChanged && tree === value.tree && value.ranges.every(range => holds(tr.state, range) === range.open)) return value;
    return blocksOf(tr.state, tree, actions);
  },
  provide: field => EditorView.decorations.from(field, value => value.decorations),
});
// Whether the cursor or the whole selection is within a block, which then shows its source.
function holds(state, { from, to }) {
  const { main } = state.selection;
  return state.field(cursorField).focused && main.from >= from && main.to <= to;
}
function blocksOf(state, tree, actions) {
  const { doc } = state, ranges = [], front = frontMatterEnd(doc);
  if (front) ranges.push({ kind: "front", from: 0, to: front });
  for (let node = tree.topNode.firstChild; node; node = node.nextSibling)
    if (node.name === "Table" && node.from >= front) ranges.push({ kind: "table", from: doc.lineAt(node.from).from, to: doc.lineAt(node.to).to });
  const marks = [];
  for (const range of ranges) {
    range.open = holds(state, range);
    if (range.open) continue;
    const source = range.kind === "front" ? doc.sliceString(doc.line(2).from, Math.max(doc.line(2).from, front - 4)) : doc.sliceString(range.from, range.to);
    const references = range.kind === "table" && /\][[\s|]/.test(source) ? definitionsOf(doc).text : "";
    marks.push(Decoration.replace({ widget: new Block(range.kind, source, references, actions), block: true }).range(range.from, range.to));
  }
  return { tree, ranges, front, decorations: Decoration.set(marks) };
}

// ---- Text and marks -----------------------------------------------------------------------------

const ALERT = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*$/i;
const INLINE = { StrongEmphasis: "edits-strong", Emphasis: "edits-em", Strikethrough: "edits-strike", InlineCode: "edits-inline-code" };
const hidden = Decoration.replace({}), bullet = Decoration.replace({ widget: new Mark("edits-li edits-li-bullet", "•") });
const rule = Decoration.replace({ widget: new Mark("edits-rule") });
const styled = new Map();
const style = className => { if (!styled.has(className)) styled.set(className, Decoration.mark({ class: className })); return styled.get(className); };

function draw(view, blocks, actions) {
  const { state } = view, { doc } = state, { from: top, to: bottom } = view.viewport;
  const tree = ensureSyntaxTree(state, bottom, 40) ?? syntaxTree(state);
  const { at } = state.field(cursorField), { front, ranges } = state.field(blocks);
  const marks = [], indents = [], lines = new Map();
  const touches = (from, to) => at !== null && at >= from && at <= to;
  const add = (decoration, from, to) => { if (to > from) marks.push(decoration.range(from, to)); };
  // Only within one line: a view plugin may not hide line breaks.
  const hide = (from, to) => { if (to > from && doc.lineAt(from).to >= to) marks.push(hidden.range(from, to)); };
  const lineInfo = from => { if (!lines.has(from)) lines.set(from, { classes: [], quote: 0, list: 0 }); return lines.get(from); };
  const eachLine = (from, to, run) => {
    const end = Math.min(to, bottom);
    for (let line = doc.lineAt(Math.max(from, top)); ; line = doc.lineAt(line.to + 1)) { run(line, lineInfo(line.from)); if (line.to >= end) break; }
  };
  const spaceAfter = (position, limit) => { let end = position; while (end < limit && /[ \t]/.test(doc.sliceString(end, end + 1))) end++; return end; };
  const link = href => Decoration.mark({ class: "edits-a", attributes: { "data-href": href, title: `${href}\n${state.readOnly ? "Click" : macKeys ? "⌘-click" : "Ctrl+click"} to open` } });
  const block = (from, to, name) => {
    const first = doc.lineAt(from).from, last = doc.lineAt(to).from;
    eachLine(from, to, (line, info) => info.classes.push(name, ...(line.from === first ? [`${name}-first`] : []), ...(line.from === last ? [`${name}-last`] : [])));
  };
  const quoteMark = ({ from, to }) => {
    if (at !== null && at >= from && at < to) add(style("edits-mark"), from, to);
    else hide(from, Math.min(to + 1, spaceAfter(to, doc.lineAt(to).to)));
  };
  if (front && top < front && ranges[0]?.open) block(0, front, "edits-source");

  tree.iterate({ from: top, to: bottom, enter(ref) {
    const { name, from, to } = ref;
    if (name === "Document") return;
    if (to <= front) return false;
    const heading = /^(ATX|Setext)Heading(\d)$/.exec(name);
    if (heading) {
      const node = ref.node, found = node.getChildren("HeaderMark"), line = doc.lineAt(from);
      if (heading[1] === "ATX") {
        // "#" becomes a heading with the space after it.
        const text = spaceAfter(found[0].to, line.to);
        if (text === found[0].to) return;
        lineInfo(line.from).classes.push("edits-h", `edits-h${heading[2]}`);
        if (touches(line.from, line.to)) for (const mark of found) add(style("edits-mark"), mark.from, mark.to);
        else {
          hide(found[0].from, text);
          if (found[1]) { let start = found[1].from; while (start > text && /[ \t]/.test(doc.sliceString(start - 1, start))) start--; hide(start, found[1].to); }
        }
      } else if (found[0] && found[0].to - found[0].from >= 3) { // Not yet for "-", which may start a list.
        eachLine(from, found[0].from - 1, (_, info) => info.classes.push("edits-h", `edits-h${heading[2]}`));
        if (touches(from, to)) add(style("edits-mark"), found[0].from, found[0].to); else hide(found[0].from, found[0].to);
      }
      return;
    }
    if (INLINE[name]) {
      const node = ref.node, first = node.firstChild, last = node.lastChild;
      add(style(INLINE[name]), from, to);
      if (!first || first === last || last.from <= first.to) return;
      if (touches(from, to)) { add(style("edits-mark"), first.from, first.to); add(style("edits-mark"), last.from, last.to); }
      else { hide(first.from, first.to); hide(last.from, last.to); }
      return;
    }
    switch (name) {
      case "Link": {
        const node = ref.node, found = node.getChildren("LinkMark"), url = node.getChild("URL"), label = node.getChild("LinkLabel");
        if (found.length < 2) return;
        const start = found[0].to, end = found[1].from, text = doc.sliceString(start, end);
        const named = label && doc.sliceString(label.from + 1, label.to - 1);
        const href = url ? doc.sliceString(url.from, url.to).replace(/^<|>$/g, "") : definitionsOf(doc).map.get(key(named || text));
        if (!href || !text.trim()) return;
        add(link(href), start, end);
        if (touches(from, to)) { add(style("edits-mark"), from, start); add(style("edits-mark"), end, to); }
        else { hide(from, start); hide(end, to); }
        return;
      }
      case "Image":
        if (!touches(from, to) && doc.lineAt(from).to >= to) marks.push(Decoration.replace({ widget: new Inline(doc.sliceString(from, to)) }).range(from, to));
        return false;
      case "Autolink": case "URL": {
        const parent = ref.node.parent?.name;
        if (name === "URL" && ["Link", "Image", "Autolink", "LinkReference"].includes(parent)) return;
        const wrapped = name === "Autolink" ? 1 : 0, text = doc.sliceString(from + wrapped, to - wrapped);
        add(link(/^[a-z][a-z\d+.-]*:/i.test(text) ? text : text.includes("@") ? `mailto:${text}` : `https://${text}`), from + wrapped, to - wrapped);
        if (wrapped && !touches(from, to)) { hide(from, from + 1); hide(to - 1, to); }
        return false;
      }
      case "Escape": add(style("edits-plain"), from, to); if (!touches(from, to)) hide(from, from + 1); return;
      case "Entity": if (!touches(from, to)) marks.push(Decoration.replace({ widget: new Inline(doc.sliceString(from, to)) }).range(from, to)); return;
      case "HorizontalRule": {
        const line = doc.lineAt(from);
        if (!touches(line.from, line.to)) marks.push(rule.range(from, to));
        return false;
      }
      case "Blockquote": {
        const first = doc.lineAt(from), nested = ref.node.parent?.name === "Blockquote";
        const text = first.text.slice(from - first.from).replace(/^>\s?/, ""), alert = !nested && ALERT.exec(text);
        eachLine(from, to, (_, info) => info.quote++);
        if (alert) {
          const kind = alert[1].toLowerCase(), start = first.to - text.length;
          block(from, to, "edits-alert-line");
          eachLine(from, to, (_, info) => info.classes.push(`edits-alert-${kind}`));
          if (touches(first.from, first.to)) add(style("edits-alert-title"), start, first.to);
          else marks.push(Decoration.replace({ widget: new Mark("edits-alert-title", kind[0].toUpperCase() + kind.slice(1)) }).range(start, first.to));
        }
        return;
      }
      case "QuoteMark": quoteMark(ref); return;
      case "ListItem": {
        const node = ref.node, mark = node.getChild("ListMark"), line = doc.lineAt(from);
        if (!mark) return;
        let end = Math.min(mark.to + 4, spaceAfter(mark.to, line.to));
        if (end === mark.to) return; // Only a "-" so far.
        const width = end - line.from, task = node.getChild("Task")?.getChild("TaskMarker"), ordered = node.parent.name === "OrderedList";
        eachLine(from, to, (item, info) => {
          info.list++;
          // The page shows the depth, so the spaces that make it in the source are hidden.
          const spaces = /^[ \t]*/.exec(item.text)[0].length, size = item.from === line.from ? from - line.from : Math.min(spaces, width);
          if (size && size <= spaces) { hide(item.from, item.from + size); indents.push(hidden.range(item.from, item.from + size)); }
        });
        if (from < top) return;
        if (task) end = Math.min(task.to + 1, line.to);
        if (at !== null && at >= from && at < end) add(style("edits-li edits-li-raw"), from, end);
        else if (task) {
          const checked = /x/i.test(doc.sliceString(task.from, task.to));
          marks.push(Decoration.replace({ widget: new Task(checked) }).range(from, end));
          if (checked) add(style("edits-done"), end, line.to);
        } else if (ordered) add(style("edits-li edits-li-number"), from, end);
        else marks.push(bullet.range(from, end));
        return;
      }
      case "FencedCode": {
        const node = ref.node, [open, close] = node.getChildren("CodeMark"), first = doc.lineAt(from), last = doc.lineAt(to);
        block(from, to, "edits-pre");
        node.getChildren("QuoteMark").forEach(quoteMark);
        if (touches(from, to)) {
          add(style("edits-mark"), open.from, first.to);
          if (close) add(style("edits-mark"), close.from, close.to);
        } else {
          const info = node.getChild("CodeInfo"), language = info ? doc.sliceString(info.from, info.to).split(/\s/)[0] : "";
          if (from >= top) marks.push(Decoration.replace({ widget: new Fence(language || "text", actions.onCopy) }).range(open.from, first.to));
          if (close && last.from !== first.from) hide(close.from, close.to);
        }
        return false;
      }
      case "CodeBlock": block(from, to, "edits-pre"); ref.node.getChildren("QuoteMark").forEach(quoteMark); return false;
      case "Table":
        if (!ranges.some(range => !range.open && range.from <= from && range.to >= to)) block(from, to, "edits-source");
        return false;
      case "LinkReference": eachLine(from, to, (_, info) => info.classes.push("edits-reference")); return false;
      case "HTMLBlock": case "CommentBlock": return false;
    }
  } });
  for (const [from, { classes, quote, list }] of lines) if (classes.length || quote || list)
    marks.push(Decoration.line({ class: [...classes, quote ? "edits-quote" : "", list ? "edits-list" : ""].filter(Boolean).join(" "),
      attributes: quote || list ? { style: `--quote:${quote};--list:${list}` } : {} }).range(from));
  return { decorations: Decoration.set(marks, true), indents: Decoration.set(indents, true) };
}

// ---- Putting it together ------------------------------------------------------------------------

export function livePreview(actions) {
  const blocks = blockField(actions);
  const text = ViewPlugin.fromClass(class {
    constructor(view) {
      this.view = view;
      this.tree = syntaxTree(view.state);
      Object.assign(this, draw(view, blocks, actions));
      this.release = event => {
        // A release outside the frame can go unseen; a move without a button tells. Give the release
        // itself time to arrive first, as some input tools report no button while it is held.
        const moved = event.type === "mousemove";
        if (moved && (event.buttons & 1 || this.releasing)) return;
        if (!view.state.field(cursorField, false)?.pressed) return;
        clearTimeout(this.releasing);
        // At the earliest after CodeMirror has finished with the same event.
        this.releasing = setTimeout(() => { this.releasing = 0; view.dispatch({ effects: [setPressed.of(false), setFocused.of(view.hasFocus)] }); }, moved ? 300 : 0);
      };
      for (const type of ["mouseup", "mousemove", "dragend", "blur"]) window.addEventListener(type, this.release, true);
      if (view.hasFocus) this.focus(0);
    }
    focus(delay) {
      clearTimeout(this.focusing);
      this.focusing = setTimeout(() => {
        const { focused, pressed } = this.view.state.field(cursorField);
        if (!pressed && focused !== this.view.hasFocus) this.view.dispatch({ effects: setFocused.of(this.view.hasFocus) });
      }, delay);
    }
    update(update) {
      if (update.focusChanged && update.view.hasFocus) this.focus(FOCUS_DELAY);
      const tree = syntaxTree(update.state);
      if (!update.docChanged && !update.viewportChanged && tree === this.tree && update.state.readOnly === update.startState.readOnly &&
        update.state.field(cursorField).at === update.startState.field(cursorField, false)?.at &&
        update.state.field(blocks) === update.startState.field(blocks, false)) return;
      this.tree = tree;
      Object.assign(this, draw(update.view, blocks, actions));
    }
    destroy() {
      clearTimeout(this.releasing); clearTimeout(this.focusing);
      for (const type of ["mouseup", "mousemove", "dragend", "blur"]) window.removeEventListener(type, this.release, true);
    }
  }, {
    decorations: plugin => plugin.decorations,
    provide: plugin => EditorView.atomicRanges.of(view => view.plugin(plugin)?.indents ?? Decoration.none),
  });
  return [
    cursorField, blocks, text, EditorView.lineWrapping, EditorView.editorAttributes.of({ class: "edits-live" }),
    EditorView.focusChangeEffect.of((_, focused) => focused ? null : setFocused.of(false)),
    Prec.highest(EditorView.domEventHandlers({
      mousedown(event, view) {
        if (event.button !== 0) return false;
        const link = event.target.closest?.("[data-href]");
        if (link && (withMod(event) || (view.state.readOnly && event.detail === 1))) {
          event.preventDefault();
          actions.onOpen(link.dataset.href);
          return true;
        }
        view.dispatch({ effects: setPressed.of(true) });
        return false;
      },
    })),
  ];
}
