// Find and replace panel for Edits. It mirrors the look of Antigravity's own find bar (same layout
// and Material Symbols icons) and drives CodeMirror's search state, so commands stay native.
import { EditorSelection } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import {
  SearchQuery, setSearchQuery, getSearchQuery, findNext, findPrevious, replaceNext, replaceAll,
  openSearchPanel, closeSearchPanel, searchPanelOpen,
} from "@codemirror/search";
import { el, iconButton, optionButton, FIELD, INPUT, TEXT_BUTTON } from "./find-dom.js";

const MAX_COUNT = 1000, LARGE = 100_000;
const panels = new WeakMap();
const requested = new WeakMap();

// Match positions, up to MAX_COUNT.
function findMatches(state, query) {
  const matches = []; // from, to, from, to, …
  if (!query.search || !query.valid) return matches;
  const cursor = query.getCursor(state);
  for (let next = cursor.next(); !next.done && matches.length < MAX_COUNT * 2; next = cursor.next()) matches.push(next.value.from, next.value.to);
  return matches;
}

class FindPanel {
  constructor(view) {
    this.view = view;
    this.showReplace = !!requested.get(view)?.replace;
    this.origin = view.state.selection.main.from;
    const query = getSearchQuery(view.state);

    this.toggle = iconButton("chevron", "Toggle Replace (⌥⌘F)");
    this.toggle.classList.add("edits-find-toggle");
    this.find = el("input", { type: "text", "aria-label": "Find", placeholder: "Find", class: INPUT, "main-field": "true", spellcheck: "false" });
    this.caseButton = optionButton("case", "Match Case (Aa)");
    this.wordButton = optionButton("word", "Match Whole Word (ab)");
    this.regexButton = optionButton("regex", "Use Regular Expression (.*)");
    const options = el("div", { class: "edits-find-options" }, [this.caseButton, this.wordButton, this.regexButton]);
    this.findField = el("div", { class: FIELD }, [this.find, options]);
    this.count = el("span", { class: "edits-find-count", "aria-live": "polite" });
    this.prev = iconButton("up", "Previous Match (Shift+Enter)");
    this.next = iconButton("down", "Next Match (Enter)");
    this.close = iconButton("close", "Close (Escape)", 14);
    const findRow = el("div", { class: "edits-find-row" },
      [this.toggle, this.findField, this.count, el("div", { class: "edits-find-nav" }, [this.prev, this.next]), this.close]);

    this.replace = el("input", { type: "text", "aria-label": "Replace", placeholder: "Replace", class: INPUT, spellcheck: "false" });
    this.replaceOne = el("button", { type: "button", class: TEXT_BUTTON, title: "Replace (Enter)" }, ["Replace"]);
    this.replaceEvery = el("button", { type: "button", class: TEXT_BUTTON, title: "Replace All (⌘Enter)" }, ["Replace All"]);
    this.replaceRow = el("div", { class: "edits-find-row edits-find-replace" },
      [el("span", { class: "edits-find-spacer" }), el("div", { class: FIELD }, [this.replace]), this.replaceOne, this.replaceEvery]);

    this.dom = el("div", { class: "edits-find", role: "search", "aria-label": "Find and replace" }, [findRow, this.replaceRow]);
    this.dom.addEventListener("keydown", event => this.keydown(event));
    this.find.addEventListener("input", () => this.commit(true));
    this.replace.addEventListener("input", () => this.commit(false));
    for (const [button, key] of [[this.caseButton, "caseSensitive"], [this.wordButton, "wholeWord"], [this.regexButton, "regexp"]])
      button.addEventListener("click", () => { button.setAttribute("aria-pressed", String(button.getAttribute("aria-pressed") !== "true")); this.commit(true); });
    this.toggle.addEventListener("click", () => this.setReplace(!this.showReplace, true));
    this.prev.addEventListener("click", () => findPrevious(view));
    this.next.addEventListener("click", () => findNext(view));
    this.close.addEventListener("click", () => closeSearchPanel(view));
    this.replaceOne.addEventListener("click", () => replaceNext(view));
    this.replaceEvery.addEventListener("click", () => replaceAll(view));
    this.sync(query);
    this.setReplace(this.showReplace, false);
  }
  get top() { return true; }
  mount() { panels.set(this.view, this); requested.get(this.view)?.onToggle?.(true); this.render(); }
  destroy() { clearTimeout(this.timer); panels.delete(this.view); requested.get(this.view)?.onToggle?.(false); }
  // Mirrors a query set elsewhere (for example ⌘F seeding from a selection) into the inputs.
  sync(query) {
    this.query = query;
    if (this.find.value !== query.search) this.find.value = query.search;
    if (this.replace.value !== query.replace) this.replace.value = query.replace;
    this.caseButton.setAttribute("aria-pressed", String(query.caseSensitive));
    this.wordButton.setAttribute("aria-pressed", String(query.wholeWord));
    this.regexButton.setAttribute("aria-pressed", String(query.regexp));
  }
  commit(jump) {
    const query = new SearchQuery({
      search: this.find.value, replace: this.replace.value,
      caseSensitive: this.caseButton.getAttribute("aria-pressed") === "true",
      wholeWord: this.wordButton.getAttribute("aria-pressed") === "true",
      regexp: this.regexButton.getAttribute("aria-pressed") === "true",
    });
    if (query.eq(this.query)) return;
    this.query = query;
    const effects = [setSearchQuery.of(query)];
    // Live search: select the first match at or after where the search started.
    if (jump && query.search && query.valid) {
      const state = this.view.state;
      let match = query.getCursor(state, this.origin).next();
      if (match.done) match = query.getCursor(state, 0, this.origin).next();
      if (!match.done) {
        this.view.dispatch({ effects: [...effects, EditorView.scrollIntoView(match.value.from, { y: "center" })],
          selection: EditorSelection.single(match.value.from, match.value.to), userEvent: "select.search" });
        return;
      }
    }
    this.view.dispatch({ effects });
  }
  setReplace(show, focus) {
    this.showReplace = show && !this.view.state.readOnly;
    this.replaceRow.hidden = !this.showReplace;
    this.toggle.setAttribute("aria-expanded", String(this.showReplace));
    this.toggle.classList.toggle("edits-find-toggle-open", this.showReplace);
    if (focus) (this.showReplace ? this.replace : this.find).focus();
  }
  render() {
    clearTimeout(this.timer);
    const { state } = this.view, { main } = state.selection;
    // Moving the cursor only changes which match is current, so the search itself is reused.
    if (this.matchedDoc !== state.doc || this.matchedQuery !== this.query) {
      this.matches = findMatches(state, this.query);
      this.matchedDoc = state.doc; this.matchedQuery = this.query;
    }
    const total = this.matches.length / 2;
    let index = -1;
    for (let i = 0; i < total; i++) if (this.matches[i * 2] === main.from && this.matches[i * 2 + 1] === main.to) { index = i; break; }
    const capped = total >= MAX_COUNT ? `${MAX_COUNT}+` : `${total}`;
    this.count.textContent = !this.query.search ? "" : total === 0 ? "No Results" : `${index < 0 ? "?" : index + 1} of ${capped}`;
    this.findField.classList.toggle("edits-find-none", !!this.query.search && total === 0);
    this.prev.disabled = this.next.disabled = total === 0;
    const writable = !this.view.state.readOnly;
    this.replaceOne.disabled = this.replaceEvery.disabled = total === 0 || !writable;
    this.toggle.disabled = !writable;
  }
  update(update) {
    const query = getSearchQuery(update.state);
    if (!query.eq(this.query)) this.sync(query);
    // In large files, recount after a pause in typing rather than on every key.
    if (update.docChanged && update.state.doc.length > LARGE) {
      clearTimeout(this.timer);
      this.timer = setTimeout(() => this.render(), 150);
    } else if (update.docChanged || update.selectionSet || update.transactions.some(tr => tr.effects.some(effect => effect.is(setSearchQuery)))) this.render();
    if (update.startState.readOnly !== update.state.readOnly) this.setReplace(this.showReplace, false);
  }
  keydown(event) {
    const mod = event.metaKey || event.ctrlKey;
    if (event.key === "Escape") { event.preventDefault(); closeSearchPanel(this.view); }
    else if (event.key === "Enter" && event.target === this.find) { event.preventDefault(); (event.shiftKey ? findPrevious : findNext)(this.view); }
    else if (event.key === "Enter" && event.target === this.replace) { event.preventDefault(); (mod ? replaceAll : replaceNext)(this.view); }
    else if (mod && event.key.toLowerCase() === "g") { event.preventDefault(); (event.shiftKey ? findPrevious : findNext)(this.view); }
    else return;
    event.stopPropagation();
  }
}

export const createFindPanel = view => new FindPanel(view);

// Opens the panel (Find only unless replace is requested) or refocuses it when already open.
export function openFind(view, { replace = false, onToggle } = {}) {
  requested.set(view, { replace, onToggle });
  let panel = panels.get(view);
  if (!panel) {
    openSearchPanel(view);
    panel = panels.get(view);
    if (!panel) return false;
    const input = replace ? panel.replace : panel.find;
    input.focus(); input.select();
    return true;
  }
  const sel = view.state.selection.main, text = view.state.sliceDoc(sel.from, sel.to);
  // Seed from the selection only when invoked from the text, not while typing in the panel.
  if (view.hasFocus && text && !text.includes("\n") && text.length <= 200 && text !== panel.query.search) {
    panel.find.value = text;
    panel.origin = sel.from;
    panel.commit(false);
  }
  if (replace) panel.setReplace(true, false);
  const input = replace ? panel.replace : panel.find;
  input.focus(); input.select();
  return true;
}

export function toggleFind(view, options) {
  if (searchPanelOpen(view.state)) { closeSearchPanel(view); view.focus(); return false; }
  openFind(view, options);
  return true;
}

// Find bar styles live in styles.css; this keeps the panel border consistent with the editor.
export const findTheme = {
  ".cm-panels.cm-panels-top": { borderBottom: "1px solid var(--edits-border)" },
};
