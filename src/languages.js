// Language grammars, set up on first use. esbuild turns require() of a bundled module into a
// synchronous, run-once initializer, so opening a Python file never pays for the JavaScript,
// CSS, and HTML parser tables.
const js = options => require('@codemirror/lang-javascript').javascript(options);
const json = () => require('@codemirror/lang-json').json();
const python = () => require('@codemirror/lang-python').python();
const css = () => require('@codemirror/lang-css').css();
const html = () => require('@codemirror/lang-html').html();
const markdown = () => require('@codemirror/lang-markdown').markdown();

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

const parsers = new Map();
export function parserForFence(info) {
  const name = info.toLowerCase();
  if (!Object.hasOwn(byFence, name)) return null;
  if (!parsers.has(name)) parsers.set(name, byFence[name]().language.parser);
  return parsers.get(name);
}
