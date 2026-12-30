// Language grammars, set up on first use. esbuild turns require() of a bundled module into a
// synchronous, run-once initializer, so opening a Python file never pays for the JavaScript,
// CSS, and HTML parser tables.
import { Prec } from '@codemirror/state';
import { keymap } from '@codemirror/view';
import { LanguageSupport } from '@codemirror/language';

const js = options => require('@codemirror/lang-javascript').javascript(options);
const json = () => require('@codemirror/lang-json').json();
const python = () => require('@codemirror/lang-python').python();
const css = () => require('@codemirror/lang-css').css();
const html = () => require('@codemirror/lang-html').html();
// With GitHub's additions (tables, tasks, strikethrough) and colors inside code blocks.
const markdown = () => {
  const { markdown, markdownLanguage, deleteMarkupBackward, insertNewlineContinueMarkupCommand } = require('@codemirror/lang-markdown');
  // Enter on an empty bullet steps out of the list; by default the second one would spread the list out instead.
  const keys = [{ key: 'Enter', run: insertNewlineContinueMarkupCommand({ nonTightLists: false }) }, { key: 'Backspace', run: deleteMarkupBackward }];
  const { language, support } = markdown({ base: markdownLanguage, codeLanguages: languageForFence, addKeymap: false });
  return new LanguageSupport(language, [support, Prec.high(keymap.of(keys))]);
};

const byExtension = {
  js: () => js({}), mjs: () => js({}), cjs: () => js({}), jsx: () => js({ jsx: true }),
  ts: () => js({ typescript: true }), tsx: () => js({ typescript: true, jsx: true }),
  json, py: python, pyw: python, md: markdown, markdown, css, html, htm: html,
};
const byFence = {
  ...byExtension, javascript: byExtension.js, typescript: byExtension.ts, jsonc: json, python, xml: html,
};

export function languageForFile(name) {
  const ext = name.split(/[?#]/)[0].split('.').pop().toLowerCase();
  return Object.hasOwn(byExtension, ext) ? byExtension[ext]() : [];
}

const languages = new Map();
function languageForFence(info) {
  const name = info.trim().split(/\s/)[0].toLowerCase();
  if (!Object.hasOwn(byFence, name)) return null;
  if (!languages.has(name)) languages.set(name, byFence[name]().language);
  return languages.get(name);
}
