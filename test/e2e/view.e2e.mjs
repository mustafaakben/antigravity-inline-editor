// End-to-end test of the Edits view in headless Chrome, against a mock MCP Apps host
// (harness.html) and the real plugin server. Run: npm run test:e2e
// Set CHROME_PATH if Chrome is not in a standard location; the test is skipped if none is found.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { readFile, mkdtemp, rm, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';

const root = fileURLToPath(new URL('../../', import.meta.url));
const CHROMES = [process.env.CHROME_PATH,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'].filter(Boolean);
async function findChrome() {
  for (const path of CHROMES) { try { await access(path); return path; } catch { /* next */ } }
  return null;
}

const chromePath = await findChrome();
const b64 = text => Buffer.from(text, 'utf8').toString('base64');
const unb64 = text => Buffer.from(text, 'base64').toString('utf8');
let chrome, http, mcp, profile, page, data;

// Plugin server over stdio, used by the harness for tools/call.
function startServer(dir) {
  const child = spawn(process.execPath, [join(root, 'plugin/server.mjs')], { env: { ...process.env, PLUGIN_DATA: dir }, stdio: ['pipe', 'pipe', 'inherit'] });
  const waiting = new Map(); let next = 0;
  createInterface({ input: child.stdout }).on('line', line => {
    const message = JSON.parse(line); waiting.get(message.id)?.(message); waiting.delete(message.id);
  });
  return { child, call: message => new Promise(resolve => { const id = ++next; waiting.set(id, resolve); child.stdin.write(JSON.stringify({ ...message, id }) + '\n'); }) };
}

async function cdpConnect(port) {
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const target = targets.find(t => t.type === 'page');
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  let id = 0; const pending = new Map();
  ws.onmessage = ({ data }) => { const m = JSON.parse(data); if (m.id) { pending.get(m.id)?.(m); pending.delete(m.id); } };
  const call = (method, params = {}) => new Promise((resolve, reject) => {
    const n = ++id; pending.set(n, m => m.error ? reject(new Error(`${method}: ${m.error.message}`)) : resolve(m.result));
    ws.send(JSON.stringify({ id: n, method, params }));
  });
  return {
    call, close: () => ws.close(),
    async eval(expression) {
      const result = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
      return result.result.value;
    },
  };
}

// Expressions evaluated in the harness page; `view` is the editor frame's document.
const V = 'document.getElementById("view").contentDocument';
const waitFor = async (expression, timeout = 6000) => {
  const end = Date.now() + timeout; let last;
  while (Date.now() < end) { last = await page.eval(expression).catch(e => e.message); if (last === true) return; await delay(100); }
  throw new Error(`Timed out waiting for ${expression} (last: ${JSON.stringify(last)})`);
};
const status = () => page.eval(`${V}.getElementById('status').textContent`);
const editorText = () => page.eval(`[...${V}.querySelectorAll('.cm-line')].map(l => l.textContent).join('\\n')`);
const disk = () => page.eval('host.disk.get(host.file.resourceUri)').then(unb64);
// Waits until the reloaded frame (not the previous one) has loaded its file.
const waitForFreshView = () => waitFor(`(() => { const w = document.getElementById('view').contentWindow;
  return !w.__stale && w.document.getElementById('edits')?.dataset.ready === 'true'; })()`);
async function openFile(name, text, options = {}) {
  await page.eval(`host.canWrite = ${options.canWrite ?? true}; host.failWrites = false; host.file = ${JSON.stringify({ name, resourceUri: `antigravity-file://view-${Date.now()}/${name}` })};
    host.disk.set(host.file.resourceUri, ${JSON.stringify(Buffer.from(text, 'utf8').toString('base64'))}); host.context = null;
    document.getElementById('view').contentWindow.__stale = true; host.reload(); true`);
  await waitForFreshView();
}
async function click(selector) {
  const box = await page.eval(`(() => { const f = document.getElementById('view').getBoundingClientRect();
    const r = ${V}.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
    return { x: f.left + r.left + Math.min(r.width / 2, 20), y: f.top + r.top + r.height / 2 }; })()`);
  for (const type of ['mousePressed', 'mouseReleased'])
    await page.call('Input.dispatchMouseEvent', { type, x: box.x, y: box.y, button: 'left', clickCount: 1 });
}
const type = text => page.call('Input.insertText', { text });
async function key(keyName, code, modifiers = 0, commands = []) {
  for (const t of ['keyDown', 'keyUp']) await page.call('Input.dispatchKeyEvent', { type: t, key: keyName, code, modifiers, ...(t === 'keyDown' ? { commands } : {}), windowsVirtualKeyCode: keyName.length === 1 ? keyName.toUpperCase().charCodeAt(0) : undefined });
}
const MOD = process.platform === 'darwin' ? 4 : 2; // Meta on macOS, Ctrl elsewhere.

before(async () => {
  if (!chromePath) return;
  data = await mkdtemp(join(tmpdir(), 'edits-e2e-data-'));
  profile = await mkdtemp(join(tmpdir(), 'edits-e2e-chrome-'));
  mcp = startServer(data);
  const harness = await readFile(join(root, 'test/e2e/harness.html'));
  http = createServer(async (req, res) => {
    if (req.method === 'POST' && req.url === '/mcp') {
      let body = ''; for await (const chunk of req) body += chunk;
      res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify(await mcp.call(JSON.parse(body))));
    }
    res.setHeader('content-type', 'text/html');
    // The page comes from the plugin server, as in Antigravity, so it carries the saved settings.
    res.end(req.url.startsWith('/editor.html') ? (await mcp.call({ jsonrpc: '2.0', method: 'resources/read', params: { uri: 'ui://inline-editor/editor.html' } })).result.contents[0].text : harness);
  });
  await new Promise(resolve => http.listen(0, '127.0.0.1', resolve));
  const port = 9300 + Math.floor(Math.random() * 500);
  chrome = spawn(chromePath, ['--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`,
    '--no-first-run', '--no-default-browser-check', '--window-size=900,700', `http://127.0.0.1:${http.address().port}/`], { stdio: 'ignore' });
  for (let i = 0; i < 50 && !page; i++) { try { page = await cdpConnect(port); } catch { await delay(200); } }
  // Including the frame's first page: a frame that is still empty hands its window on to the next
  // page, and with it the __stale mark that openFile() sets.
  await waitFor(`!!window.host && !!${V}?.getElementById('edits')`);
});

after(async () => {
  page?.close(); chrome?.kill(); mcp?.child.kill(); http?.close();
  await delay(300);
  for (const dir of [profile, data]) if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {});
});

// Locally the suite skips without Chrome; in CI a missing browser is a failure, not a green run.
if (!chromePath && process.env.CI) throw new Error('Chrome not found in CI. Set CHROME_PATH.');
const e2e = (name, fn) => test(name, { skip: !chromePath && 'Chrome not found (set CHROME_PATH)' }, fn);

e2e('opens the file the host passes and shows it as saved', async () => {
  await openFile('notes.txt', '# Title\n\nHello world\n');
  assert.equal(await editorText(), '# Title\n\nHello world\n');
  assert.equal(await status(), 'Saved');
  const init = await page.eval(`host.log.find(m => m.method === 'ui/initialize').params.appInfo.name`);
  assert.equal(init, 'Edits');
});

e2e('autosaves typed text and verifies it on disk', async () => {
  await openFile('notes.txt', 'alpha\n');
  await click('.cm-line');
  await key('End', 'End');
  await type(' beta');
  await waitFor(`host.disk.get(host.file.resourceUri) === ${JSON.stringify(b64('alpha beta\n'))}`);
  await waitFor(`${V}.getElementById('status').textContent === 'Saved'`);
});

e2e('keeps CRLF line endings and a byte order mark', async () => {
  await openFile('win.txt', '\ufeffone\r\ntwo\r\n');
  await click('.cm-line');
  await key('End', 'End');
  await type('!');
  await waitFor(`host.disk.get(host.file.resourceUri) === ${JSON.stringify(b64('\ufeffone!\r\ntwo\r\n'))}`);
});

e2e('picks up outside changes while there are no pending edits', async () => {
  await openFile('notes.txt', 'first\n');
  await page.eval(`host.disk.set(host.file.resourceUri, ${JSON.stringify(b64('changed by agent\n'))}); true`);
  await waitFor(`${V}.querySelector('.cm-line').textContent === 'changed by agent'`, 5000);
  assert.match(await page.eval(`${V}.getElementById('hint').textContent`), /Updated with changes made outside Edits/);
});

e2e('detects a conflict and keeps the user version on request', async () => {
  await openFile('notes.txt', 'base\n');
  await click('.cm-line');
  await key('End', 'End');
  await type(' mine');
  await page.eval(`host.disk.set(host.file.resourceUri, ${JSON.stringify(b64('theirs\n'))}); true`);
  await waitFor(`!${V}.getElementById('conflict').hidden`);
  assert.match(await status(), /changed on disk/);
  await click('#keep-mine');
  await waitFor(`host.disk.get(host.file.resourceUri) === ${JSON.stringify(b64('base mine\n'))}`);
});

e2e('undo after an autosave writes the earlier text back', async () => {
  await openFile('notes.txt', 'start\n');
  await click('.cm-line');
  await key('End', 'End');
  await type(' extra');
  await waitFor(`host.disk.get(host.file.resourceUri) === ${JSON.stringify(b64('start extra\n'))}`);
  await click('#undo');
  await waitFor(`host.disk.get(host.file.resourceUri) === ${JSON.stringify(b64('start\n'))}`);
});

e2e('opens find with the keyboard shortcut', async () => {
  await openFile('notes.txt', 'needle hay needle\n');
  await click('.cm-line');
  await key('f', 'KeyF', MOD);
  await waitFor(`!!${V}.querySelector('.edits-find input[aria-label=Find]')`);
  await type('needle');
  await waitFor(`${V}.querySelector('.edits-find-count').textContent.endsWith('of 2')`);
});

e2e('Quote attaches the selection as model context', async () => {
  await openFile('notes.txt', 'line one\nline two\n');
  await click('.cm-line');
  await key('Home', 'Home');
  await key('End', 'End', 8); // Shift+End selects the first line.
  await waitFor(`!${V}.getElementById('selection').hidden`);
  await click('#quote');
  await waitFor('!!host.context');
  const text = await page.eval('host.context.content[0].text');
  assert.match(text, /<quote file="notes.txt" lines="1">/);
  assert.match(text, /<selection>line one<\/selection>/);
  assert.equal(await page.eval(`${V}.getElementById('attached').hidden`), false);
});

e2e('restores unsaved edits after the view reloads', async () => {
  await openFile('draft.txt', 'saved text\n');
  await page.eval('host.failWrites = true; true');
  await click('.cm-line');
  await key('End', 'End');
  await type(' unsaved');
  await waitFor(`${V}.getElementById('status').textContent.includes('Retrying')`);
  await delay(800); // Let the recovery draft reach the server.
  await page.eval(`host.failWrites = false; document.getElementById('view').contentWindow.__stale = true; host.reload(); true`);
  await waitForFreshView();
  assert.equal(await editorText(), 'saved text unsaved\n');
  assert.equal(await status(), 'Restored unsaved edits');
  // Restored drafts are matched by name and contents, so they wait for the user before writing.
  await delay(1500);
  assert.equal(await disk(), 'saved text\n');
  await click('#save-restored');
  await waitFor(`host.disk.get(host.file.resourceUri) === ${JSON.stringify(b64('saved text unsaved\n'))}`);
});

e2e('a restored draft can be discarded', async () => {
  await openFile('discard.txt', 'kept\n');
  await page.eval('host.failWrites = true; true');
  await click('.cm-line');
  await key('End', 'End');
  await type(' lost');
  await waitFor(`${V}.getElementById('status').textContent.includes('Retrying')`);
  await delay(800);
  await page.eval(`host.failWrites = false; document.getElementById('view').contentWindow.__stale = true; host.reload(); true`);
  await waitForFreshView();
  await click('#discard-restored');
  await waitFor(`${V}.querySelector('.cm-line').textContent === 'kept'`);
  await page.eval(`document.getElementById('view').contentWindow.__stale = true; host.reload(); true`);
  await waitForFreshView();
  assert.equal(await status(), 'Saved', 'the discarded draft is gone');
  assert.equal(await disk(), 'kept\n');
});

e2e('Comment attaches the selection and the note', async () => {
  await openFile('notes.txt', 'alpha\nbeta\n');
  await click('.cm-line');
  await key('Home', 'Home');
  await key('End', 'End', 8);
  await waitFor(`!${V}.getElementById('selection').hidden`);
  await click('#comment');
  await waitFor(`!${V}.getElementById('composer').hidden`);
  await type('Rename this');
  await click('#composer-submit');
  await waitFor('!!host.context');
  const text = await page.eval('host.context.content[0].text');
  assert.match(text, /<comment file="notes.txt" lines="1">/);
  assert.match(text, /<note>Rename this<\/note>/);
  await click('#clear-attached');
  await waitFor('host.context.content.length === 0');
});

e2e('Quote and Comment work on a selection in the Markdown preview', async () => {
  await openFile('paper.md', '# Title\n\nFirst paragraph here.\n\nSecond paragraph.\n');
  await page.eval(`(() => { const doc = ${V}; const p = doc.querySelectorAll('#preview p')[1];
    const range = doc.createRange(); range.selectNodeContents(p);
    const sel = doc.getSelection(); sel.removeAllRanges(); sel.addRange(range); return true; })()`);
  await waitFor(`!${V}.getElementById('selection').hidden`);
  assert.equal(await page.eval(`${V}.querySelector('#quote .edits-key').textContent`), 'Q', 'Preview shows single-key shortcuts');
  await click('#quote');
  await waitFor('!!host.context');
  const text = await page.eval('host.context.content[0].text');
  assert.match(text, /<quote file="paper.md" lines="5">/);
  assert.match(text, /<selection>Second paragraph.<\/selection>/);
  assert.match(text, /<before>First paragraph here.<\/before>/);
  await page.eval(`(() => { const doc = ${V}; const h = doc.querySelector('#preview h1');
    const range = doc.createRange(); range.selectNodeContents(h);
    const sel = doc.getSelection(); sel.removeAllRanges(); sel.addRange(range); return true; })()`);
  await key('c', 'KeyC');
  await waitFor(`!${V}.getElementById('composer').hidden`);
  await type('Shorter title');
  await click('#composer-submit');
  await waitFor('host.context.content[0].text.includes("<note>Shorter title</note>")');
  assert.match(await page.eval('host.context.content[0].text'), /<comment file="paper.md" lines="1">/);
});

e2e('attachments start over after the user leaves the pane', async () => {
  await openFile('notes.txt', 'one\ntwo\n');
  await click('.cm-line');
  await key('Home', 'Home');
  await key('End', 'End', 8);
  await waitFor(`!${V}.getElementById('selection').hidden`);
  await click('#quote');
  await waitFor('!!host.context');
  await page.eval(`document.getElementById('view').contentWindow.dispatchEvent(new Event('blur')); true`);
  await waitFor(`${V}.getElementById('attached').hidden`);
  await click('.cm-line:nth-child(2)');
  await key('Home', 'Home');
  await key('End', 'End', 8);
  await waitFor(`!${V}.getElementById('selection').hidden`);
  await click('#quote');
  await waitFor('host.context.content[0].text.includes("<selection>two</selection>")');
  assert.doesNotMatch(await page.eval('host.context.content[0].text'), /<selection>one<\/selection>/);
});

e2e('Q quotes a Preview selection, and code blocks get a header with a copy button', async () => {
  await openFile('code.md', '# Code\n\n```python\ndef f():\n    return 1\n```\n');
  assert.equal(await page.eval(`${V}.querySelector('.edits-codeblock-header span').textContent`), 'python');
  assert.ok(await page.eval(`${V}.querySelectorAll('.edits-codeblock .tok-keyword').length`) > 0, 'code is highlighted');
  await page.eval(`(() => { const doc = ${V}; const h = doc.querySelector('#preview h1');
    const range = doc.createRange(); range.selectNodeContents(h);
    const sel = doc.getSelection(); sel.removeAllRanges(); sel.addRange(range); return true; })()`);
  await key('q', 'KeyQ');
  await waitFor('!!host.context');
  assert.match(await page.eval('host.context.content[0].text'), /<selection>Code<\/selection>/);
});

e2e('Markdown opens in Preview and switches to Edit', async () => {
  await openFile('readme.md', '# Hello\n\n- [x] done\n- [ ] todo\n\n<script>parent.pwned = 1</script>\n\n[site](https://example.com)\n');
  assert.equal(await page.eval(`${V}.getElementById('edits').dataset.mode`), 'preview');
  assert.equal(await page.eval(`${V}.querySelector('#preview h1').textContent`), 'Hello');
  // Visible, not just present: the preview fills the space and the editor is hidden.
  assert.ok(await page.eval(`${V}.getElementById('preview').getBoundingClientRect().height`) > 300);
  assert.ok(await page.eval(`${V}.querySelector('#preview h1').getBoundingClientRect().height`) > 0);
  assert.equal(await page.eval(`${V}.getElementById('code').getBoundingClientRect().height`), 0);
  assert.equal(await page.eval(`${V}.querySelectorAll('#preview .edits-task').length`), 2);
  assert.equal(await page.eval(`${V}.querySelectorAll('#preview .task-checked-content').length`), 1);
  assert.equal(await page.eval(`${V}.querySelector('#preview script')`), null, 'raw HTML is escaped');
  await click('#mode-edit');
  await waitFor(`${V}.getElementById('edits').dataset.mode === 'edit'`);
  await click('.cm-line');
  await key('End', 'End');
  await type(' world');
  await waitFor(`host.disk.get(host.file.resourceUri) === ${JSON.stringify(b64('# Hello world\n\n- [x] done\n- [ ] todo\n\n<script>parent.pwned = 1</script>\n\n[site](https://example.com)\n'))}`);
  await click('#mode-preview');
  await waitFor(`${V}.querySelector('#preview h1')?.textContent === 'Hello world'`);
  assert.equal(await page.eval('window.pwned'), undefined);
});

e2e('Preview follows outside changes', async () => {
  await openFile('live.md', '# One\n');
  await page.eval(`host.disk.set(host.file.resourceUri, ${JSON.stringify(b64('# Two\n'))}); true`);
  await waitFor(`${V}.querySelector('#preview h1')?.textContent === 'Two'`, 5000);
});

e2e('a long Markdown file streams in completely and keeps unchanged blocks on outside edits', async () => {
  const sections = Array.from({ length: 900 }, (_, i) => `## Part ${i}\n\nText ${i} with a [ref][r].\n\n\`\`\`js\nconst v${i} = ${i};\n\`\`\`\n\n`);
  const text = sections.join('') + '[r]: https://example.com/late\n';
  await openFile('long.md', text);
  await waitFor(`${V}.querySelectorAll('#preview h2').length === 900`);
  assert.equal(await page.eval(`[...${V}.querySelectorAll('#preview h2')].every((h, i) => h.textContent === 'Part ' + i)`), true, 'in order, none repeated');
  // The definition sits at the end, far beyond the first screen that is parsed on its own.
  await waitFor(`${V}.querySelector('#preview p a')?.getAttribute('href') === 'https://example.com/late'`);
  await page.eval(`(() => { const p = ${V}.getElementById('preview'); p.scrollTop = 4000; p.querySelectorAll('h2')[800].__kept = true; p.querySelectorAll('h2')[2].__kept = true; return true; })()`);
  const top = await page.eval(`${V}.getElementById('preview').scrollTop`);
  // An agent inserts lines in the middle: blocks above and below keep their elements.
  sections[400] = '## Part 400\n\nRewritten.\n\nExtra paragraph.\n\n';
  await page.eval(`host.disk.set(host.file.resourceUri, ${JSON.stringify(b64(sections.join('') + '[r]: https://example.com/late\n'))}); true`);
  await waitFor(`[...${V}.querySelectorAll('#preview p')].some(p => p.textContent === 'Extra paragraph.')`);
  assert.equal(await page.eval(`(() => { const h = ${V}.querySelectorAll('#preview h2'); return h.length === 900 && h[2].__kept && h[800].__kept; })()`), true);
  assert.equal(await page.eval(`${V}.getElementById('preview').scrollTop`), top);
  // Line numbers below the edit still match the source.
  await page.eval(`(() => { const doc = ${V}; const h = doc.querySelectorAll('#preview h2')[800]; h.scrollIntoView();
    const range = doc.createRange(); range.selectNodeContents(h);
    const sel = doc.getSelection(); sel.removeAllRanges(); sel.addRange(range); return true; })()`);
  await key('q', 'KeyQ');
  await waitFor('!!host.context');
  const line = sections.join('').split('\n').indexOf('## Part 800') + 1;
  assert.match(await page.eval('host.context.content[0].text'), new RegExp(`lines="${line}">`));
  await waitFor(`!!${V}.querySelectorAll('#preview .edits-codeblock')[799].querySelector('.tok-keyword')`);
});

e2e('recovery drafts carry only the changed text', async () => {
  await openFile('big.txt', 'line 😀 of text\n'.repeat(20000));
  await page.eval('host.failWrites = true; host.log.length = 0; true');
  await click('.cm-line');
  await key('End', 'End');
  await type(' 😁');
  await waitFor(`host.log.some(m => m.params?.name === 'save_draft')`);
  const sent = await page.eval(`host.log.find(m => m.params?.name === 'save_draft').params.arguments`);
  assert.deepEqual(sent.patch, { from: 15, to: 15, insert: ' 😁' });
  assert.equal(sent.draft, undefined);
  await page.eval(`host.failWrites = false; document.getElementById('view').contentWindow.__stale = true; host.reload(); true`);
  await waitForFreshView();
  assert.equal(await page.eval(`${V}.querySelector('.cm-line').textContent`), 'line 😀 of text 😁');
  await click('#save-restored');
  await waitFor(`${V}.getElementById('status').textContent === 'Saved'`);
  assert.equal(await disk(), 'line 😀 of text 😁\n' + 'line 😀 of text\n'.repeat(19999));
});

e2e('is read only when the host does not offer writes', async () => {
  await openFile('notes.txt', 'locked\n', { canWrite: false });
  assert.equal(await status(), 'Read only');
  await click('.cm-line');
  await type('x');
  await delay(1200);
  assert.equal(await disk(), 'locked\n');
});

// ---- Reading and formatting ----------------------------------------------------------------------

async function press(selector, { count = 1, word } = {}) {
  const box = await page.eval(`(() => { const f = document.getElementById('view').getBoundingClientRect(), doc = ${V};
    const el = doc.querySelector(${JSON.stringify(selector)}); let r = el.getBoundingClientRect();
    if (${JSON.stringify(word ?? '')}) { const w = doc.createTreeWalker(el, 4); while (w.nextNode()) { const at = w.currentNode.data.indexOf(${JSON.stringify(word ?? '')});
      if (at >= 0) { const range = doc.createRange(); range.setStart(w.currentNode, at); range.setEnd(w.currentNode, at + ${(word ?? '').length}); r = range.getBoundingClientRect(); break; } } }
    return { x: f.left + r.left + r.width / 2, y: f.top + r.top + r.height / 2 }; })()`);
  for (let n = 1; n <= count; n++) for (const type of ['mousePressed', 'mouseReleased'])
    await page.call('Input.dispatchMouseEvent', { type, x: box.x, y: box.y, button: 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount: n });
  return box;
}
const mode = () => page.eval(`${V}.getElementById('edits').dataset.mode`);
const filler = n => Array.from({ length: n }, (_, i) => `Paragraph number ${i} of the text.\n\n`).join('');

e2e('double-clicking a word in the Preview edits at that word', async () => {
  const text = `# Title\n\n${filler(80)}A [link](https://example.com/target) and **the target word** here.\n\n${filler(80)}`;
  await openFile('jump.md', text);
  await waitFor(`${V}.querySelectorAll('#preview p').length === 161`);
  await page.eval(`(() => { const p = ${V}.querySelector('#preview strong'); p.parentElement.id = 'goal'; p.scrollIntoView({ block: 'center' }); return true; })()`);
  await delay(100);
  const { y } = await press('#goal', { count: 2, word: 'target' });
  await waitFor(`${V}.getElementById('edits').dataset.mode === 'edit'`);
  await waitFor(`${V}.activeElement?.classList.contains('cm-content')`);
  await delay(200);
  const line = text.split('\n').findIndex(l => l.includes('**the target word**')) + 1;
  await waitFor(`${V}.getElementById('cursor').textContent.startsWith('Ln ${line}, ')`);
  const top = await page.eval(`${V}.querySelector('.cm-activeLine').getBoundingClientRect().top`);
  assert.ok(Math.abs(top - y) < 40, `the line stays where it was clicked (${top} for ${y})`);
  await type('X');
  await waitFor(`host.disk.get(host.file.resourceUri) !== ${JSON.stringify(b64(text))}`);
  assert.match(await disk(), /\(https:\/\/example\.com\/target\) and \*\*the [target]*X[target]* word\*\*/);
});

e2e('switching between Preview and Edit keeps the place', async () => {
  await openFile('place.md', filler(300));
  await page.eval(`${V}.getElementById('preview').scrollTop = 4000; true`);
  await delay(200);
  const first = () => page.eval(`(() => { const top = ${V}.getElementById('preview').getBoundingClientRect().top + 12;
    return Number([...${V}.querySelectorAll('#preview p')].find(p => p.getBoundingClientRect().bottom > top).textContent.match(/\\d+/)[0]); })()`);
  const before = await first();
  assert.ok(before > 20);
  await click('#mode-edit'); await delay(300);
  const line = Number((await page.eval(`${V}.getElementById('cursor').textContent`)).match(/Ln (\d+)/)[1]);
  assert.ok(Math.abs(line - (before * 2 + 1)) <= 2, `line ${line} for paragraph ${before}`);
  await click('#mode-preview'); await delay(300);
  assert.ok(Math.abs(await first() - before) <= 1);
});

e2e('ticking a task in the Preview saves it, and undo takes it back', async () => {
  const text = '# List\n\n- [ ] one\n- [x] two\n  - [ ] nested\n';
  await openFile('tasks.md', text);
  await waitFor(`${V}.getElementById('edits').dataset.writable === 'true'`);
  await press('#preview li li .edits-task');
  await waitFor(`${V}.querySelectorAll('#preview [aria-checked=true]').length === 2`);
  await waitFor(`host.disk.get(host.file.resourceUri) === ${JSON.stringify(b64(text.replace('[ ] nested', '[x] nested')))}`);
  assert.equal(await mode(), 'preview');
  await key('z', 'KeyZ', MOD);
  await waitFor(`host.disk.get(host.file.resourceUri) === ${JSON.stringify(b64(text))}`);
  // Quick ticks are steps of their own, and undo here never reaches an edit made before them.
  await click('#mode-edit'); await click('.cm-line'); await key('End', 'End'); await type(' typed'); await click('#mode-preview');
  await waitFor(`${V}.querySelector('#preview h1')?.textContent === 'List typed'`);
  for (let i = 0; i < 2; i++) await press('#preview .edits-task');
  // With the browser's own undo behind the key, as in a real window.
  for (let i = 0; i < 4; i++) await key('z', 'KeyZ', MOD, ['undo']);
  await waitFor(`host.disk.get(host.file.resourceUri) === ${JSON.stringify(b64(text.replace('List', 'List typed')))}`);
  await openFile('locked.md', text, { canWrite: false });
  await press('#preview .edits-task'); await delay(300);
  assert.equal(await page.eval(`${V}.querySelectorAll('#preview [aria-checked=true]').length`), 1);
});

e2e('Find works in the Preview without leaving it', async () => {
  await openFile('find.md', '# Needle\n\nA nee**dle** here.\n\nneedles\n\n```js\nneedle\n```\n');
  await key('f', 'KeyF', MOD);
  await waitFor(`!${V}.querySelector('.edits-preview-find').hidden`);
  await type('needle');
  const total = `${V}.querySelector('.edits-preview-find .edits-find-count').textContent`;
  await waitFor(`${total} === '1 of 4'`);
  await key('Enter', 'Enter');
  await waitFor(`${total} === '2 of 4'`);
  assert.equal(await page.eval(`[...document.getElementById('view').contentWindow.CSS.highlights.get('edits-match-current')][0].toString()`), 'needle', 'a match can span bold text');
  await click('.edits-preview-find [aria-label^="Match Whole"]');
  await waitFor(`${total}.endsWith('of 3')`);
  assert.equal(await mode(), 'preview');
  await key('Escape', 'Escape');
  await waitFor(`${V}.querySelector('.edits-preview-find').hidden`);
});

e2e('the outline lists headings and jumps to them in both modes', async () => {
  await openFile('outline.md', `# One\n\n${filler(60)}## Two *deep*\n\n\`\`\`sh\n# not a heading\n\`\`\`\n\n${filler(60)}`);
  await click('#outline-toggle');
  assert.deepEqual(await page.eval(`[...${V}.querySelectorAll('#outline button')].map(b => b.textContent)`), ['One', 'Two deep']);
  await click('#outline button:nth-child(2)');
  await delay(200);
  const offset = await page.eval(`${V}.querySelector('#preview h2').getBoundingClientRect().top - ${V}.getElementById('preview').getBoundingClientRect().top`);
  assert.ok(offset >= 0 && offset < 60, `heading at ${offset}`);
  await click('#mode-edit');
  await click('#outline-toggle'); await click('#outline button:nth-child(2)');
  await waitFor(`${V}.getElementById('cursor').textContent === 'Ln 123, Col 1'`);
});

e2e('formatting buttons and shortcuts edit the Markdown', async () => {
  await openFile('format.md', 'word\n');
  await click('#mode-edit');
  const text = `[...${V}.querySelectorAll('.cm-line')].map(l => l.textContent).join('|')`;
  await click('.cm-line');
  await key('b', 'KeyB', MOD); await waitFor(`${text} === '**word**|'`);
  await key('b', 'KeyB', MOD); await waitFor(`${text} === 'word|'`);
  await click('[data-format=heading]'); await waitFor(`${text} === '# word|'`);
  await click('[data-format=heading]'); await click('[data-format=heading]'); await click('[data-format=heading]'); await waitFor(`${text} === 'word|'`);
  await click('[data-format=task]'); await waitFor(`${text} === '- [ ] word|'`);
  await click('[data-format=list]'); await waitFor(`${text} === '- word|'`);
  await click('[data-format=list]'); await waitFor(`${text} === 'word|'`);
  await key('Home', 'Home'); await key('End', 'End', 8);
  await type('_'); await waitFor(`${text} === '_word_|'`);
});

e2e('wrapping can be turned off, and settings hold for the next file', async () => {
  await openFile('wide.md', `${'long '.repeat(200)}\n`);
  await click('#mode-edit');
  const overflow = `${V}.querySelector('.cm-scroller').scrollWidth > ${V}.querySelector('.cm-scroller').clientWidth + 50`;
  assert.equal(await page.eval(overflow), false, 'lines wrap by default');
  await key('z', 'KeyZ', 1);
  await waitFor(overflow);
  await click('#view-toggle'); await click('#size-up');
  await delay(300);
  await openFile('wide.txt', `${'long '.repeat(200)}\n`);
  assert.equal(await page.eval(overflow), true);
  assert.equal(await page.eval(`${V}.getElementById('size-reset').textContent`), '108%');
  await click('#view-toggle'); await click('#set-wrap'); await click('#size-reset');
  await waitFor(`!(${overflow})`);
  await delay(300);
});

e2e('the selection pill waits until the pointer is released', async () => {
  await openFile('drag.md', filler(20));
  const box = await page.eval(`(() => { const r = ${V}.querySelector('#preview p').getBoundingClientRect(); return { x: r.left + 5, y: r.top + 10 }; })()`);
  const mouse = (type, x, y, buttons = 1) => page.call('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons, clickCount: 1 });
  await mouse('mousePressed', box.x, box.y);
  for (let i = 1; i < 6; i++) await mouse('mouseMoved', box.x + 20 * i, box.y + 20 * i);
  await delay(300);
  assert.equal(await page.eval(`${V}.getElementById('selection').hidden`), true, 'nothing appears while selecting');
  await mouse('mouseReleased', box.x + 100, box.y + 100, 0);
  await waitFor(`!${V}.getElementById('selection').hidden`);
  await page.eval(`${V}.getElementById('preview').scrollTop = 40; true`);
  await waitFor(`${V}.getElementById('selection').hidden`);
  await waitFor(`!${V}.getElementById('selection').hidden`);
});

e2e('tables keep words whole, and alerts, images and front matter are shown', async () => {
  await openFile('rich.md', '---\ntitle: Notes\n---\n\n> [!WARNING]\n> Careful.\n\n| Section | v01 |\n|---|---|\n| Takeaways | ' + 'plain words '.repeat(40) + ' |\n\n![Chart](a.png)\n\n[go](#rich-title)\n\n## Rich title\n');
  assert.equal(await page.eval(`${V}.querySelector('dl.edits-front-matter dd').textContent`), 'Notes');
  assert.equal(await page.eval(`${V}.querySelector('.edits-alert-warning .edits-alert-title').textContent`), 'Warning');
  assert.equal(await page.eval(`${V}.querySelector('.edits-alert-warning p:last-child').textContent`), 'Careful.');
  assert.equal(await page.eval(`${V}.querySelector('.edits-image').textContent`), 'Chart');
  assert.equal(await page.eval(`(() => { const r = ${V}.createRange(); r.selectNodeContents(${V}.querySelector('#preview td')); return r.getClientRects().length; })()`), 1, 'the word is on one line');
  assert.equal(await page.eval(`${V}.querySelector('#preview h2').dataset.slug`), 'rich-title');
});

// Presses at one place `count` times, as a double or triple click does.
async function clicks(expression, count, dx = 5) {
  const box = await page.eval(`(() => { const r = ${expression}.getBoundingClientRect(); return { x: r.left + ${dx}, y: r.top + 10 }; })()`);
  for (let i = 1; i <= count; i++) for (const type of ['mousePressed', 'mouseReleased'])
    await page.call('Input.dispatchMouseEvent', { type, x: box.x, y: box.y, button: 'left', clickCount: i });
}
// Selects from one text to another in the Preview, by their first occurrence.
// The frame gets the keyboard focus too, as from a real selection.
const selectText = (from, to = from) => page.eval(`(() => { document.getElementById('view').contentWindow.focus(); const doc = ${V}, root = doc.getElementById('preview'), range = doc.createRange();
  const find = text => { const w = doc.createTreeWalker(root, 4); while (w.nextNode()) { const at = w.currentNode.data.indexOf(text); if (at >= 0) return [w.currentNode, at]; } };
  const a = find(${JSON.stringify(from)}), b = find(${JSON.stringify(to)}); range.setStart(...a); range.setEnd(b[0], b[1] + ${to.length});
  doc.getSelection().removeAllRanges(); doc.getSelection().addRange(range); return true; })()`);
const clearContext = () => page.eval('host.context = null; true');
const quoted = async () => { await waitFor('!!host.context'); const text = await page.eval('host.context.content[0].text'); await clearContext(); return text.slice(text.lastIndexOf('<quote')); };

e2e('selecting in the Preview quotes the right lines and the text around it', async () => {
  await openFile('lines.md', '# Top\n\nfirst word and\nsecond word here\nthird word\n\nNext one.\n\n```js\nlet a;\nlet bravo;\nlet c;\n```\n\n- item one\n- item two\n\n| A | B |\n|---|---|\n| x1 | y1 |\n| x2 | y2 |\n');
  // Inside one line of a paragraph, with what surrounds it.
  await selectText('second'); await key('q', 'KeyQ');
  let text = await quoted();
  assert.match(text, /lines="4"/); assert.match(text, /<selection>second<\/selection>/);
  assert.match(text, /<before>[^<]*first word and\s*<\/before>/); assert.match(text, /<after> word here/);
  await selectText('bravo'); await key('q', 'KeyQ');
  assert.match(await quoted(), /lines="11"/, 'a line in a code block');
  await selectText('item one', 'item two'); await key('q', 'KeyQ');
  assert.match(await quoted(), /lines="15-16"/);
  await selectText('y1', 'x2'); await key('q', 'KeyQ');
  assert.match(await quoted(), /lines="20-21"/);
  // A selection that runs to the start of the next block does not include that block.
  await page.eval(`(() => { const doc = ${V}, p = doc.querySelectorAll('#preview p'), r = doc.createRange(); r.setStart(p[0].firstChild, 0); r.setEnd(p[1], 0);
    doc.getSelection().removeAllRanges(); doc.getSelection().addRange(r); return true; })()`);
  await key('q', 'KeyQ');
  text = await quoted();
  assert.match(text, /lines="3-5"/); assert.match(text, /third word<\/selection>/);
  // Everything, with ⌘A.
  await key('a', 'KeyA', MOD); await key('q', 'KeyQ');
  text = await quoted();
  assert.match(text, /lines="1-21"/); assert.doesNotMatch(text, /Preview|Saved/);
});

e2e('the same shortcuts quote and comment in both modes', async () => {
  await openFile('keys.md', '# Title\n\nSome text.\n');
  await selectText('Some');
  await key('¬', 'KeyL', MOD | 1);
  assert.match(await quoted(), /lines="3"[\s\S]*<selection>Some<\/selection>/);
  await click('#mode-edit'); await click('.cm-line'); await key('Home', 'Home'); await key('End', 'End', 8);
  await waitFor(`!${V}.getElementById('selection').hidden`);
  assert.match(await page.eval(`${V}.querySelector('#quote .edits-key').textContent`), /L$/);
  await key('¬', 'KeyL', MOD | 1);
  assert.match(await quoted(), /<selection># Title<\/selection>/);
  await key('µ', 'KeyM', MOD | 1);
  await waitFor(`!${V}.getElementById('composer').hidden`);
});

e2e('a comment keeps its selection when cancelled and its note when it fails', async () => {
  await openFile('note.md', '# Title\n\nSome text.\n');
  await selectText('Some text'); await key('c', 'KeyC');
  await waitFor(`!${V}.getElementById('composer').hidden`);
  assert.equal(await page.eval(`document.getElementById('view').contentWindow.CSS.highlights.has('edits-comment')`), true);
  await key('Escape', 'Escape');
  assert.equal(await page.eval(`${V}.getSelection().toString()`), 'Some text');
  await key('c', 'KeyC');
  await waitFor(`!${V}.getElementById('composer').hidden`);
  await type('Keep me');
  await page.eval('host.failContext = true');
  await click('#composer-submit');
  await waitFor(`${V}.getElementById('hint').textContent.includes('did not accept')`);
  assert.equal(await page.eval(`${V}.getElementById('composer-input').value`), 'Keep me');
  await page.eval('host.failContext = false; true');
  await click('#composer-submit');
  await waitFor('!!host.context && host.context.content[0].text.includes("<note>Keep me</note>")');
  await waitFor(`${V}.getElementById('composer').hidden`);
});

e2e('a triple click in the editor quotes one line', async () => {
  await openFile('triple.txt', 'one two\nthree\n');
  await clicks(`${V}.querySelector('.cm-line')`, 3, 12);
  await waitFor(`!${V}.getElementById('selection').hidden`);
  await click('#quote');
  assert.match(await quoted(), /lines="1"/);
});

e2e('formatting shortcuts and the shortcut list', async () => {
  await openFile('fmt.md', 'one\ntwo\n');
  await key('?', 'Slash', 8);
  await waitFor(`${V}.getElementById('shortcuts').open`);
  await key('Escape', 'Escape');
  assert.equal(await page.eval(`${V}.getElementById('shortcuts').open`), false);
  await key('O', 'KeyO', MOD | 8);
  await waitFor(`!${V}.getElementById('outline').hidden`);
  await key('Escape', 'Escape');
  await click('#mode-edit'); await click('.cm-line');
  await key('2', 'Digit2', MOD | 1);
  await waitFor(`${V}.querySelector('.cm-line').textContent === '## one'`);
  await key('0', 'Digit0', MOD | 1);
  await waitFor(`${V}.querySelector('.cm-line').textContent === 'one'`);
  await key('a', 'KeyA', MOD); await key('7', 'Digit7', MOD | 8);
  assert.match(await editorText(), /^1\. one\n2\. two/);
  await key('9', 'Digit9', MOD | 8);
  assert.match(await editorText(), /^- \[ \] one\n- \[ \] two/);
  await key('9', 'Digit9', MOD | 8);
  await click('.cm-line'); await key('Home', 'Home'); await key('End', 'End', 8);
  await key('x', 'KeyX', MOD | 8);
  await waitFor(`${V}.querySelector('.cm-line').textContent === '~~one~~'`);
  await key('x', 'KeyX', MOD | 8); await key('e', 'KeyE', MOD);
  await waitFor(`${V}.querySelector('.cm-line').textContent === '\`one\`'`);
});

e2e('the ? button shows the shortcuts and leaves the page as it was', async () => {
  const open = () => page.eval(`${V}.getElementById('shortcuts').open`), mode = () => page.eval(`${V}.getElementById('edits').dataset.mode`);
  await openFile('help.md', 'one two\n\nthree\n');
  await click('#help');
  assert.equal(await open(), true);
  const rows = await page.eval(`[...${V}.querySelectorAll('#shortcuts dl > div')].map(r => [r.firstChild.textContent, [...r.querySelectorAll('kbd')].map(k => k.textContent).join(' ')])`);
  const caps = Object.fromEntries(rows);
  assert.equal(caps['Strikethrough'], process.platform === 'darwin' ? '⇧ ⌘ X' : 'Ctrl Shift X');
  assert.equal(caps['Switch to Edit'], 'E');
  // Keys do not reach the page behind it.
  await key('e', 'KeyE');
  assert.equal(await mode(), 'preview'); assert.equal(await open(), true);
  await key('?', 'Slash', 8); assert.equal(await open(), false, '? closes it again');
  await key('/', 'Slash', MOD | 1); assert.equal(await open(), true);
  // A click beside the sheet closes it; one inside does not.
  await click('#shortcuts h3'); assert.equal(await open(), true);
  for (const type of ['mousePressed', 'mouseReleased']) await page.call('Input.dispatchMouseEvent', { type, x: 5, y: 300, button: 'left', clickCount: 1 });
  assert.equal(await open(), false);
  // In the editor, the cursor and the selection are where they were.
  await click('#mode-edit'); await click('.cm-line'); await key('Home', 'Home'); await key('End', 'End', 8);
  await click('#help'); assert.equal(await open(), true);
  await click('#shortcuts-close'); assert.equal(await open(), false);
  await waitFor(`${V}.activeElement?.classList.contains('cm-content') && ${V}.getElementById('cursor').textContent === '7 selected'`);
  await waitFor(`!${V}.getElementById('selection').hidden`);
  await openFile('help.txt', 'plain\n');
  await click('#help');
  const plain = await page.eval(`${V}.getElementById('shortcuts-list').textContent`);
  assert.match(plain, /Save now/); assert.doesNotMatch(plain, /Bold|Preview|Outline/);
});
