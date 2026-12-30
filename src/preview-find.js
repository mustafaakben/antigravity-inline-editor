// Find in the Markdown Preview. Matches are drawn with the CSS Custom Highlight API, so searching
// never changes the document's elements.
import { el, iconButton, optionButton, FIELD, INPUT } from './find-dom.js';

const MAX = 2000;
const escapeRegExp = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function createPreviewFind({ container, mount, onToggle }) {
  const input = el('input', { type: 'text', 'aria-label': 'Find', placeholder: 'Find', class: INPUT, spellcheck: 'false' });
  const caseButton = optionButton('case', 'Match Case (Aa)'), wordButton = optionButton('word', 'Match Whole Word (ab)');
  const field = el('div', { class: FIELD }, [input, el('div', { class: 'edits-find-options' }, [caseButton, wordButton])]);
  const count = el('span', { class: 'edits-find-count', 'aria-live': 'polite' });
  const previous = iconButton('up', 'Previous Match (Shift+Enter)'), next = iconButton('down', 'Next Match (Enter)');
  const close = iconButton('close', 'Close (Escape)', 14);
  const dom = el('div', { class: 'edits-find edits-preview-find', role: 'search', 'aria-label': 'Find in the preview' }, [
    el('div', { class: 'edits-find-row' }, [field, count, el('div', { class: 'edits-find-nav' }, [previous, next]), close])]);
  dom.hidden = true;
  mount.after(dom);

  let matches = [], index = -1, timer = 0;
  const pressed = button => button.getAttribute('aria-pressed') === 'true';

  function paint() {
    CSS.highlights.delete('edits-match'); CSS.highlights.delete('edits-match-current');
    if (matches.length) CSS.highlights.set('edits-match', new Highlight(...matches));
    if (matches[index]) {
      const current = new Highlight(matches[index]);
      current.priority = 1;
      CSS.highlights.set('edits-match-current', current);
    }
    const total = matches.length;
    count.textContent = !input.value ? '' : total ? `${index + 1} of ${total >= MAX ? `${MAX}+` : total}` : 'No Results';
    field.classList.toggle('edits-find-none', !!input.value && !total);
    previous.disabled = next.disabled = !total;
  }

  // Finds matches block by block, so one can span bold text or a link but never two paragraphs.
  function search() {
    matches = [];
    if (!input.value) return;
    const word = pressed(wordButton), source = escapeRegExp(input.value);
    const query = new RegExp(word ? `(?<![\\p{L}\\p{N}_])${source}(?![\\p{L}\\p{N}_])` : source, pressed(caseButton) ? 'gu' : 'giu');
    for (const block of container.children) {
      const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT,
        node => node.parentElement.closest('[data-find-ignore]') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT);
      const nodes = [], starts = [];
      let text = '';
      while (walker.nextNode()) { nodes.push(walker.currentNode); starts.push(text.length); text += walker.currentNode.data; }
      let n = 0;
      for (const { 0: found, index: from } of text.matchAll(query)) {
        const range = document.createRange(), to = from + found.length;
        while (n + 1 < nodes.length && starts[n + 1] <= from) n++;
        range.setStart(nodes[n], from - starts[n]);
        let m = n;
        while (m + 1 < nodes.length && starts[m + 1] < to) m++;
        range.setEnd(nodes[m], to - starts[m]);
        matches.push(range);
        if (matches.length >= MAX) return;
      }
    }
  }
  function reveal() {
    matches[index]?.startContainer.parentElement.scrollIntoView({ block: 'center', inline: 'nearest' });
  }
  // The first match at or below the top of what is on screen.
  function nearest() {
    const top = container.getBoundingClientRect().top;
    const found = matches.findIndex(range => range.getBoundingClientRect().bottom > top);
    return matches.length ? Math.max(0, found) : -1;
  }
  function commit() { search(); index = nearest(); paint(); reveal(); }
  function step(by) {
    if (!matches.length) return;
    index = (index + by + matches.length) % matches.length;
    paint(); reveal();
  }
  function hide() {
    if (dom.hidden) return;
    dom.hidden = true; clearTimeout(timer);
    matches = []; index = -1;
    CSS.highlights.delete('edits-match'); CSS.highlights.delete('edits-match-current');
    onToggle(false);
  }

  input.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(commit, 80); });
  for (const button of [caseButton, wordButton])
    button.addEventListener('click', () => { button.setAttribute('aria-pressed', String(!pressed(button))); commit(); });
  previous.addEventListener('click', () => step(-1));
  next.addEventListener('click', () => step(1));
  close.addEventListener('click', () => { hide(); container.focus(); });
  dom.addEventListener('keydown', event => {
    if (event.key === 'Escape') { hide(); container.focus(); }
    else if (event.key === 'Enter' && event.target === input) step(event.shiftKey ? -1 : 1);
    else if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'g') step(event.shiftKey ? -1 : 1);
    else return event.stopPropagation();
    event.preventDefault(); event.stopPropagation();
  });

  return {
    open(seed = '') {
      const opening = dom.hidden;
      dom.hidden = false;
      if (seed) input.value = seed;
      input.focus(); input.select();
      if (opening) onToggle(true);
      if (opening || seed) commit();
    },
    hide,
    get shown() { return !dom.hidden; },
    // The document changed under an open search: search again, keeping the place in the list.
    refresh() {
      if (dom.hidden || !input.value) return;
      clearTimeout(timer);
      timer = setTimeout(() => { search(); index = Math.min(Math.max(index, 0), matches.length - 1); paint(); }, 150);
    },
  };
}
