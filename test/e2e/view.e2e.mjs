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

// What a reader sees: each line of the page as displayed, with hidden marks left out.
const shown = () => page.eval(`[...${V}.querySelectorAll('.cm-content > *')].map(l => l.textContent.replace(/[\u200b\ufeff]/g, '')).join('|')`);
// Selects a piece of the text by dragging over it. It lets go at the very end: a period is only
// about 3 px wide in Segoe UI, so stopping 1 px early leaves it out on Windows.
async function drag(word) {
  const box = await page.eval(`(() => { const f = document.getElementById('view').getBoundingClientRect(), doc = ${V}, w = doc.createTreeWalker(doc.querySelector('.cm-content'), 4);
    while (w.nextNode()) { const at = w.currentNode.data.indexOf(${JSON.stringify(word)}); if (at < 0) continue;
      const r = doc.createRange(); r.setStart(w.currentNode, at); r.setEnd(w.currentNode, at + ${word.length}); const b = r.getBoundingClientRect();
      return { left: f.left + b.left, right: f.left + b.right, y: f.top + b.top + b.height / 2 }; } })()`);
  const mouse = (type, x, buttons) => page.call('Input.dispatchMouseEvent', { type, x, y: box.y, button: 'left', buttons, clickCount: 1 });
  await mouse('mousePressed', box.left + 1, 1); await mouse('mouseMoved', (box.left + box.right) / 2, 1); await mouse('mouseMoved', box.right, 1); await mouse('mouseReleased', box.right, 0);
  await delay(50);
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
  // Chrome can take long to start on a busy CI machine.
  for (const end = Date.now() + 60000; !page && Date.now() < end;) { try { page = await cdpConnect(port); } catch { await delay(200); } }
  assert.ok(page, 'Chrome did not start within 60 seconds');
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

e2e('every attached item can be seen, changed and removed on its own', async () => {
  await openFile('notes.txt', 'alpha\nbeta\ngamma\n');
  const comment = async (line, note) => {
    await click(`.cm-line:nth-child(${line})`);
    await key('Home', 'Home');
    await key('End', 'End', 8);
    await waitFor(`!${V}.getElementById('selection').hidden`);
    await click('#comment');
    await waitFor(`!${V}.getElementById('composer').hidden`);
    await type(note);
    await click('#composer-submit');
    await waitFor(`host.context?.content[0]?.text.includes(${JSON.stringify(`<note>${note}</note>`)})`);
  };
  await comment(1, 'First note');
  await comment(2, 'Secnd note');
  assert.equal(await page.eval(`${V}.getElementById('attached-label').textContent`), '2 Comments');
  assert.equal(await page.eval(`${V}.querySelectorAll('.edits-attached-text').length`), 2);
  // The list shows each item with its line and its note.
  await click('#attached-toggle');
  await waitFor(`!${V}.getElementById('attachments').hidden`);
  assert.deepEqual(await page.eval(`[...${V}.querySelectorAll('.edits-attachment')].map(card => card.querySelector('.edits-attachment-lines').textContent + ' ' + card.querySelector('.edits-attachment-note').textContent)`),
    ['L1 First note', 'L2 Secnd note']);
  assert.equal(await page.eval(`${V}.querySelector('.edits-attachments-count').textContent`), '2');
  // Fix the second note.
  await click('.edits-attachment:nth-of-type(2) [data-action="edit"]');
  await waitFor(`${V}.activeElement?.className === 'edits-attachment-input'`);
  await key('a', 'KeyA', MOD, ['selectAll']);
  await type('Second note');
  await key('Enter', 'Enter');
  await waitFor('host.context.content[0].text.includes("<note>Second note</note>")');
  const text = await page.eval('host.context.content[0].text');
  assert.doesNotMatch(text, /Secnd/);
  assert.match(text, /<note>First note<\/note>/);
  // Remove the first one; the other stays, in the message and in the text.
  await click('.edits-attachment:nth-of-type(1) [data-action="remove"]');
  await waitFor('!host.context.content[0].text.includes("First note")');
  assert.match(await page.eval('host.context.content[0].text'), /<comment file="notes.txt" lines="2">/);
  assert.equal(await page.eval(`${V}.getElementById('attached-label').textContent`), '1 Comment');
  assert.equal(await page.eval(`${V}.querySelector('.edits-attached-text').textContent`), 'beta');
  // The line number leads back to the text.
  await click('.edits-attachment-lines');
  await waitFor(`${V}.getSelection().toString() === 'beta'`);
  // Removing the last one empties the message and closes the list.
  await click('#attached-toggle');
  await waitFor(`!${V}.getElementById('attachments').hidden`);
  await click('.edits-attachment [data-action="remove"]');
  await waitFor('host.context.content.length === 0');
  await waitFor(`${V}.getElementById('attachments').hidden && ${V}.getElementById('attached').hidden`);
  assert.equal(await page.eval(`${V}.querySelectorAll('.edits-attached-text').length`), 0);
});

e2e('Quote and Comment work on a selection in the Markdown preview', async () => {
  await openFile('paper.md', '# Title\n\nFirst paragraph here.\n\nSecond paragraph.\n');
  await drag('Second paragraph.');
  await waitFor(`!${V}.getElementById('selection').hidden`);
  await click('#quote');
  await waitFor('!!host.context');
  const text = await page.eval('host.context.content[0].text');
  assert.match(text, /<quote file="paper.md" lines="5">/);
  assert.match(text, /<selection>Second paragraph.<\/selection>/);
  assert.match(text, /<before>First paragraph here.<\/before>/);
  await drag('Title');
  await key('c', 'KeyC', MOD | 1);
  await waitFor(`!${V}.getElementById('composer').hidden`);
  await type('Shorter title');
  await click('#composer-submit');
  await waitFor('host.context.content[0].text.includes("<note>Shorter title</note>")');
  assert.match(await page.eval('host.context.content[0].text'), /<comment file="paper.md" lines="1">[^]*<selection>Title<\/selection>/);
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

e2e('code blocks in the Preview have colors, a language and a copy button', async () => {
  await openFile('code.md', '# Code\n\n```python\ndef f():\n    return 1\n```\n');
  assert.equal(await page.eval(`${V}.querySelector('.edits-fence span').textContent`), 'python');
  await waitFor(`${V}.querySelectorAll('.edits-pre .tok-keyword').length > 0`);
  await page.eval(`(() => { const w = document.getElementById('view').contentWindow; w.navigator.clipboard.writeText = async text => { window.__copied = text; }; return true; })()`);
  await click('.edits-copy');
  await waitFor(`window.__copied === 'def f():\\n    return 1'`);
  // The fences come back in place: the block keeps its height.
  const height = `[...${V}.querySelectorAll('.edits-pre')].reduce((sum, l) => sum + l.getBoundingClientRect().height, 0)`, before = await page.eval(height);
  await press('.edits-pre:nth-child(4)');
  await waitFor(`${V}.querySelector('.edits-pre').textContent === '\`\`\`python'`);
  assert.equal(await page.eval(height), before);
});

e2e('Markdown opens in Preview and switches to Edit', async () => {
  const text = '# Hello\n\n- [x] done\n- [ ] todo\n\n<script>parent.pwned = 1</script>\n\n[site](https://example.com)\n';
  await openFile('readme.md', text);
  assert.equal(await mode(), 'preview');
  assert.match(await shown(), /^Hello\|/, 'marks are hidden until the page is clicked');
  assert.equal(await page.eval(`${V}.querySelectorAll('.edits-task').length`), 2);
  assert.equal(await page.eval(`${V}.querySelectorAll('.edits-done').length`), 1);
  assert.match(await shown(), /\|site\|/);
  await click('#mode-edit');
  assert.equal(await editorText(), text, 'Edit shows the text as it is');
  await click('.cm-line');
  await key('End', 'End');
  await type(' world');
  await waitFor(`host.disk.get(host.file.resourceUri) === ${JSON.stringify(b64(text.replace('Hello', 'Hello world')))}`);
  await click('#mode-preview');
  await waitFor(`${V}.querySelector('.edits-h1')?.textContent.endsWith('Hello world')`);
  assert.equal(await page.eval('window.pwned'), undefined);
});

e2e('Preview follows outside changes', async () => {
  await openFile('live.md', '# One\n');
  await page.eval(`host.disk.set(host.file.resourceUri, ${JSON.stringify(b64('# Two\n'))}); true`);
  await waitFor(`${V}.querySelector('.edits-h1')?.textContent === 'Two'`, 5000);
});

e2e('a long Markdown file is drawn wherever it is scrolled to', async () => {
  const sections = Array.from({ length: 900 }, (_, i) => `## Part ${i}\n\nText ${i} with a [ref][r].\n\n| a | b |\n|---|---|\n| ${i} | x |\n\n\`\`\`js\nconst v${i} = ${i};\n\`\`\`\n\n`);
  await openFile('long.md', sections.join('') + '[r]: https://example.com/late\n');
  // The definition sits at the end, far beyond what is on screen.
  await waitFor(`${V}.querySelector('.edits-a')?.dataset.href === 'https://example.com/late'`);
  await click('#outline-toggle'); await page.eval(`${V}.querySelectorAll('#outline button')[800].click(); true`);
  await waitFor(`[...${V}.querySelectorAll('.edits-h2')].some(h => h.textContent.endsWith('Part 800'))`);
  await waitFor(`[...${V}.querySelectorAll('.edits-block-table td')].some(c => c.textContent === '800')`);
  await waitFor(`!!${V}.querySelector('.edits-pre .tok-keyword')`);
  assert.equal(await page.eval(`[...${V}.querySelectorAll('.cm-line')].some(l => l.textContent.startsWith('|'))`), false);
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
  assert.equal(await page.eval(`${V}.getElementById('locked').hidden`), false);
});

e2e('says in the Preview that a file is read only, and only then', async () => {
  await openFile('locked.md', '# Title\n', { canWrite: false });
  await waitFor(`${V}.getElementById('locked').hidden === false`);
  assert.equal(await status(), 'Read only');
  await openFile('open.md', '# Title\n');
  await waitFor(`${V}.querySelector('.cm-content')?.textContent.includes('Title') && ${V}.getElementById('format').hidden === false`);
  assert.equal(await page.eval(`${V}.getElementById('locked').hidden`), true);
});

// ---- Reading and formatting ----------------------------------------------------------------------

async function press(selector, { count = 1, word, hold = 0 } = {}) {
  const box = await page.eval(`(() => { const f = document.getElementById('view').getBoundingClientRect(), doc = ${V};
    const el = doc.querySelector(${JSON.stringify(selector)}); let r = el.getBoundingClientRect();
    if (${JSON.stringify(word ?? '')}) { const w = doc.createTreeWalker(el, 4); while (w.nextNode()) { const at = w.currentNode.data.indexOf(${JSON.stringify(word ?? '')});
      if (at >= 0) { const range = doc.createRange(); range.setStart(w.currentNode, at); range.setEnd(w.currentNode, at + ${(word ?? '').length}); r = range.getBoundingClientRect(); break; } } }
    return { x: f.left + r.left + r.width / 2, y: f.top + r.top + r.height / 2 }; })()`);
  for (let n = 1; n <= count; n++) for (const type of ['mousePressed', 'mouseReleased']) {
    await page.call('Input.dispatchMouseEvent', { type, x: box.x, y: box.y, button: 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount: n });
    if (hold && type === 'mousePressed') await delay(hold);
  }
  return box;
}
const mode = () => page.eval(`${V}.getElementById('edits').dataset.mode`);
const filler = n => Array.from({ length: n }, (_, i) => `Paragraph number ${i} of the text.\n\n`).join('');

e2e('typing in the Preview formats the text as it is written', async () => {
  await openFile('write.md', '\n');
  await click('.cm-line'); await waitFor(`${V}.activeElement?.classList.contains('cm-content')`);
  for (const char of '# HEADER') await type(char);
  assert.equal(await shown(), '# HEADER|', 'the mark shows while the cursor is on the line');
  assert.ok(await page.eval(`!!${V}.querySelector('.edits-h1')`));
  await key('Enter', 'Enter', 0, ['insertNewline']); await type('A **bold** word');
  assert.equal(await shown(), 'HEADER|A bold word|');
  await key('Enter', 'Enter'); await key('Enter', 'Enter'); await type('- one'); await key('Enter', 'Enter'); await type('two');
  assert.match(await shown(), /•one\|•two/);
  await waitFor(`host.disk.get(host.file.resourceUri) === ${JSON.stringify(b64('# HEADER\nA **bold** word\n\n- one\n- two\n'))}`);
  assert.equal(await mode(), 'preview');
  // Clicking into bold text brings its marks back; leaving hides them again.
  await press('.edits-strong');
  await waitFor(`${V}.querySelector('.edits-strong').textContent === '**bold**'`);
  await press('.edits-h1');
  await waitFor(`${V}.querySelector('.edits-strong').textContent === 'bold'`);
  // Undo and redo work here as in Edit, and formatting shortcuts too.
  await drag('word'); await key('b', 'KeyB', MOD);
  await waitFor(`${V}.querySelectorAll('.edits-strong').length === 2`);
  await key('z', 'KeyZ', MOD);
  await waitFor(`${V}.querySelectorAll('.edits-strong').length === 1`);
});

e2e('a word typed with a dash under it is not a heading, and # needs its space', async () => {
  await openFile('dash.md', '\n');
  await click('.cm-line'); await type('text'); await key('Enter', 'Enter'); await type('-');
  assert.equal(await page.eval(`!!${V}.querySelector('.edits-h')`), false);
  await type(' item'); assert.match(await shown(), /^text\|•item/);
  await openFile('tag.md', '#tag\n');
  assert.equal(await page.eval(`!!${V}.querySelector('.edits-h')`), false);
});

e2e('clicking a table cell edits its source at that word', async () => {
  const text = '| Name | Note |\n|---|---|\n| a \\\\| b | the **target** word |\n\nafter\n'.replace('\\\\', '\\');
  await openFile('table.md', text);
  assert.equal(await page.eval(`${V}.querySelectorAll('.edits-block-table td').length`), 2);
  // Held as long as a person holds it: focus must not swap the table for its source before the release.
  await press('.edits-block-table td:nth-child(2)', { word: 'target', hold: 120 });
  await waitFor(`!${V}.querySelector('.edits-block-table')`);
  await type('X');
  await waitFor(`host.disk.get(host.file.resourceUri) !== ${JSON.stringify(b64(text))}`);
  assert.match(await disk(), /the \*\*[target]*X[target]*\*\* word/);
  await press('.cm-line:last-child'); await key('ArrowUp', 'ArrowUp');
  await waitFor(`!!${V}.querySelector('.edits-block-table')`);
});

e2e('a click that also brings focus back keeps its place in a table', async () => {
  // Coming from the chat box, focus arrives just before the click, with the cursor still in the table.
  await openFile('return.md', '| Name | Note |\n|---|---|\n| one | the target word |\n\n# After\n');
  const box = await page.eval(`(() => { const f = document.getElementById('view').getBoundingClientRect(), r = ${V}.querySelectorAll('.edits-block-table td')[1].getBoundingClientRect();
    return { x: f.left + r.left + 40, y: f.top + r.top + r.height / 2 }; })()`);
  await page.eval(`${V}.querySelector('.cm-content').focus()`); await delay(30);
  // The move without a button is what some input tools send while it is held.
  for (const [type, buttons] of [['mousePressed', 1], ['mouseMoved', 0], ['mouseReleased', 0]]) {
    await page.call('Input.dispatchMouseEvent', { type, ...box, button: type === 'mouseMoved' ? 'none' : 'left', buttons, clickCount: 1 }); await delay(100);
  }
  await type('X');
  await waitFor(`host.disk.get(host.file.resourceUri) !== ${JSON.stringify(b64('| Name | Note |\n|---|---|\n| one | the target word |\n\n# After\n'))}`);
  assert.match(await disk(), /\| one \| the [target]*X[target]* word \|/);
});

e2e('Markdown inside a code block is colored too', async () => {
  await openFile('nested.md', 'Text\n\n```md\n# Inner title\n```\n');
  await waitFor(`[...${V}.querySelectorAll('.edits-pre [class*=tok-heading]')].some(el => el.textContent.includes('Inner title'))`);
});

e2e('Enter on an empty bullet leaves the list for good', async () => {
  await openFile('leave.md', 'Start\n');
  await click('.cm-line'); await key('End'); await key('Enter'); await key('Enter');
  await type('- alpha'); await key('Enter'); await type('beta'); await key('Enter'); await key('Enter'); await type('Done.');
  await waitFor(`host.disk.get(host.file.resourceUri) === ${JSON.stringify(b64('Start\n\n- alpha\n- beta\n\nDone.\n'))}`);
  // An inner bullet steps out one level first.
  await openFile('inner.md', '- a\n  - b\n');
  await press('.cm-line:nth-child(2)'); await key('End'); await key('Enter'); await key('Enter'); await type('c');
  await waitFor(`host.disk.get(host.file.resourceUri) === ${JSON.stringify(b64('- a\n  - b\n- c\n'))}`);
});

// Clicks in the empty space under the last line.
async function pressBelow() {
  const box = await page.eval(`(() => { const f = document.getElementById('view').getBoundingClientRect(), r = [...${V}.querySelectorAll('.cm-line')].at(-1).getBoundingClientRect();
    return { x: f.left + r.left + 60, y: f.top + r.bottom + 60 }; })()`);
  for (const type of ['mousePressed', 'mouseReleased']) await page.call('Input.dispatchMouseEvent', { type, ...box, button: 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount: 1 });
}
const onDisk = text => waitFor(`host.disk.get(host.file.resourceUri) === ${JSON.stringify(b64(text))}`);
const cursorAt = async selector => { await press(selector); await waitFor(`${V}.activeElement?.classList.contains('cm-content')`); await delay(50); await key('End', 'End'); };

e2e('a code block that ends the file can be left with the keys', async () => {
  // As it is written: the fence is never closed, and Enter only makes more code.
  await openFile('open.md', 'Start\n');
  await cursorAt('.cm-line:last-child');
  await type('```'); await key('Enter'); await type('Test'); await key('Enter'); await key('Enter');
  await key('ArrowDown', 'ArrowDown'); await type('# After');
  await onDisk('Start\n```\nTest\n\n```\n# After');
  assert.ok(await page.eval(`!!${V}.querySelector('.edits-h1')`), 'the new line is Markdown again');
  await key('z', 'KeyZ', MOD); await key('z', 'KeyZ', MOD);
  await onDisk('Start\n```\nTest\n\n');
  // Closed, with the fence as the last line: Down goes to the fence first, and then out.
  await openFile('closed.md', '~~~~js\nlet a;\n~~~~');
  await cursorAt('.cm-line:nth-child(2)');
  await key('ArrowDown', 'ArrowDown'); await key('ArrowDown', 'ArrowDown'); await type('after');
  await onDisk('~~~~js\nlet a;\n~~~~\nafter');
  // In Edit too, with the same number of marks as the opening fence.
  await openFile('edit.md', '````md\nTest');
  await click('#mode-edit'); await cursorAt('.cm-line:nth-child(2)');
  await key('ArrowDown', 'ArrowDown'); await type('after');
  await onDisk('````md\nTest\n````\nafter');
});

e2e('a click under a code block that ends the file leaves it', async () => {
  await openFile('open.md', '```\nTest\n');
  await pressBelow(); await type('after');
  await onDisk('```\nTest\n```\nafter');
  await openFile('closed.md', '```\nTest\n```');
  await pressBelow(); await type('after');
  await onDisk('```\nTest\n```\nafter');
  // Nothing is written when there is a line to go to, no code, or no permission to write.
  for (const [text, options] of [['```\nTest\n```\n'], ['plain'], ['```\nTest', { canWrite: false }]]) {
    await openFile('same.md', text, options);
    await pressBelow(); await delay(100);
    assert.equal(await page.eval(`${V}.getElementById('undo').disabled`), true, JSON.stringify(text));
    assert.equal(await page.eval(`${V}.querySelectorAll('.cm-line').length`), text.split('\n').length);
  }
});

e2e('the shortcut leaves a code block from any of its lines', async () => {
  const leave = async (text, line, expected) => {
    await openFile('leave-code.md', text);
    await cursorAt(`.cm-line:nth-child(${line})`);
    await key('Enter', 'Enter', MOD); await type('after');
    await onDisk(expected);
  };
  await leave('```\none\ntwo\n```\n\nNext\n', 2, '```\none\ntwo\n```\nafter\n\nNext\n');
  await leave('```\none\n```\nNext\n', 2, '```\none\n```\nafter\n\nNext\n');
  await leave('```\none\n```\n', 2, '```\none\n```\nafter');
  // In a quote and in a list the closing fence belongs to them, and the new line does not.
  await leave('> ```\n> one', 2, '> ```\n> one\n> ```\nafter');
  await leave('- ```\n  one', 2, '- ```\n  one\n  ```\nafter');
  // A long line wraps: Down goes through its rows first.
  await openFile('long.md', `\`\`\`\n${'word '.repeat(80)}`);
  await press('.cm-line:nth-child(2)', { word: 'word' }); await delay(200);
  await key('ArrowDown', 'ArrowDown'); await delay(100);
  assert.equal(await page.eval(`${V}.querySelectorAll('.cm-line').length`), 2);
});

e2e('links open with the modifier key and #links jump to their heading', async () => {
  await openFile('links.md', `[go](#far-away) and [site](https://example.com/x)\n\n${filler(60)}## Far away\n`);
  await press('.edits-a[data-href^=https]'); await delay(100);
  assert.equal(await page.eval(`host.log.some(m => m.method === 'ui/open-link')`), false, 'a plain click edits');
  await press('.cm-line:nth-child(3)');
  const modClick = async selector => { const box = await page.eval(`(() => { const r = ${V}.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
    for (const type of ['mousePressed', 'mouseReleased']) await page.call('Input.dispatchMouseEvent', { type, ...box, button: 'left', clickCount: 1, modifiers: MOD }); };
  await modClick('.edits-a[data-href^=https]');
  await waitFor(`host.log.some(m => m.method === 'ui/open-link' && m.params.url === 'https://example.com/x')`);
  await modClick('.edits-a[data-href^="#"]');
  await waitFor(`[...${V}.querySelectorAll('.edits-h2')].some(h => h.textContent.endsWith('Far away'))`);
});

e2e('switching between Preview and Edit keeps the place', async () => {
  await openFile('place.md', filler(300));
  await page.eval(`${V}.querySelector('.cm-scroller').scrollTop = 4000; true`);
  await delay(200);
  const first = () => page.eval(`(() => { const top = ${V}.querySelector('.cm-scroller').getBoundingClientRect().top + 12;
    return Number([...${V}.querySelectorAll('.cm-line')].find(p => p.textContent && p.getBoundingClientRect().bottom > top).textContent.match(/\\d+/)[0]); })()`);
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
  await press('.cm-line:nth-child(5) .edits-task');
  await waitFor(`${V}.querySelectorAll('[role=checkbox][aria-checked=true]').length === 2`);
  await waitFor(`host.disk.get(host.file.resourceUri) === ${JSON.stringify(b64(text.replace('[ ] nested', '[x] nested')))}`);
  assert.equal(await mode(), 'preview');
  // With the browser's own undo behind the key, as in a real window.
  await key('z', 'KeyZ', MOD, ['undo']);
  await waitFor(`host.disk.get(host.file.resourceUri) === ${JSON.stringify(b64(text))}`);
  // Quick ticks are undo steps of their own.
  for (let i = 0; i < 2; i++) await press('.edits-task');
  await key('z', 'KeyZ', MOD, ['undo']);
  await waitFor(`${V}.querySelector('.edits-task').getAttribute('aria-checked') === 'true'`);
  await openFile('locked.md', text, { canWrite: false });
  await press('.edits-task'); await delay(300);
  assert.equal(await page.eval(`${V}.querySelectorAll('[role=checkbox][aria-checked=true]').length`), 1);
});

e2e('Find and Replace work in the Preview without leaving it', async () => {
  await openFile('find.md', '# Needle\n\nA needle here.\n\nneedles\n');
  await key('f', 'KeyF', MOD);
  await waitFor(`!!${V}.querySelector('.edits-find input[aria-label=Find]')`);
  await type('needle');
  await waitFor(`${V}.querySelector('.edits-find-count').textContent.endsWith('of 3')`);
  await click('.edits-find [aria-label^="Match Whole"]');
  await waitFor(`${V}.querySelector('.edits-find-count').textContent.endsWith('of 2')`);
  assert.equal(await mode(), 'preview');
  await key('Escape', 'Escape');
  await waitFor(`!${V}.querySelector('.edits-find')`);
});

e2e('the outline lists headings and jumps to them in both modes', async () => {
  await openFile('outline.md', `# One\n\n${filler(60)}## Two *deep*\n\n\`\`\`sh\n# not a heading\n\`\`\`\n\n${filler(60)}`);
  await click('#outline-toggle');
  assert.deepEqual(await page.eval(`[...${V}.querySelectorAll('#outline button')].map(b => b.textContent)`), ['One', 'Two deep']);
  await click('#outline button:nth-child(2)');
  await delay(200);
  const offset = await page.eval(`[...${V}.querySelectorAll('.edits-h2')].at(-1).getBoundingClientRect().top - ${V}.querySelector('.cm-scroller').getBoundingClientRect().top`);
  assert.ok(offset >= 0 && offset < 60, `heading at ${offset}`);
  await click('#mode-edit');
  await click('#outline-toggle'); await click('#outline button:nth-child(2)');
  await waitFor(`${V}.getElementById('cursor').textContent.startsWith('Ln 123,')`);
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
  const box = await page.eval(`(() => { const r = ${V}.querySelector('.cm-line').getBoundingClientRect(); return { x: r.left + 40, y: r.top + 10 }; })()`);
  const mouse = (type, x, y, buttons = 1) => page.call('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons, clickCount: 1 });
  await mouse('mousePressed', box.x, box.y);
  for (let i = 1; i < 6; i++) await mouse('mouseMoved', box.x + 20 * i, box.y + 20 * i);
  await delay(300);
  assert.equal(await page.eval(`${V}.getElementById('selection').hidden`), true, 'nothing appears while selecting');
  await mouse('mouseReleased', box.x + 100, box.y + 100, 0);
  await waitFor(`!${V}.getElementById('selection').hidden`);
  await page.eval(`${V}.querySelector('.cm-scroller').scrollTop = 40; true`);
  await waitFor(`${V}.getElementById('selection').hidden`);
  await waitFor(`!${V}.getElementById('selection').hidden`);
});

e2e('tables keep words whole, and alerts, images and front matter are shown', async () => {
  await openFile('rich.md', '---\ntitle: Notes\n---\n\n> [!WARNING]\n> Careful.\n\n| Section | v01 |\n|---|---|\n| Takeaways | ' + 'plain words '.repeat(40) + ' |\n\n![Chart](a.png)\n\n***\n');
  assert.equal(await page.eval(`${V}.querySelector('dl.edits-front-matter dd').textContent`), 'Notes');
  assert.equal(await page.eval(`${V}.querySelector('.edits-alert-warning .edits-alert-title').textContent`), 'Warning');
  assert.match(await shown(), /\|Careful\.\|/);
  assert.equal(await page.eval(`${V}.querySelector('.edits-image').textContent`), 'Chart');
  assert.ok(await page.eval(`!!${V}.querySelector('.edits-rule')`));
  assert.equal(await page.eval(`(() => { const r = ${V}.createRange(); r.selectNodeContents(${V}.querySelector('.edits-block td')); return r.getClientRects().length; })()`), 1, 'the word is on one line');
  await press('dl.edits-front-matter dd', { word: 'Notes' });
  await waitFor(`${V}.querySelector('.cm-line').textContent === '---'`);
  await type('X');
  await waitFor(`/title: [Notes]*X[Notes]*$/.test(${V}.querySelectorAll('.cm-line')[1].textContent)`);
});

// Presses at one place `count` times, as a double or triple click does.
async function clicks(expression, count, dx = 5) {
  const box = await page.eval(`(() => { const r = ${expression}.getBoundingClientRect(); return { x: r.left + ${dx}, y: r.top + 10 }; })()`);
  for (let i = 1; i <= count; i++) for (const type of ['mousePressed', 'mouseReleased'])
    await page.call('Input.dispatchMouseEvent', { type, x: box.x, y: box.y, button: 'left', clickCount: i });
}
// Selects from one text to another in the Preview, by their first occurrence.
// The frame gets the keyboard focus too, as from a real selection.
const quoteKey = () => key('¬', 'KeyL', MOD | 1);
const clearContext = () => page.eval('host.context = null; true');
const quoted = async () => { await waitFor('!!host.context'); const text = await page.eval('host.context.content[0].text'); await clearContext(); return text.slice(text.lastIndexOf('<quote')); };

e2e('selecting in the Preview quotes the right lines and the text around it', async () => {
  await openFile('lines.md', '# Top\n\nfirst word and\nsecond word here\nthird word\n\n```js\nlet a;\nlet bravo;\n```\n\n- item one\n- item two\n\n| A | B |\n|---|---|\n| x1 | y11 |\n| x2 | y22 |\n');
  await drag('second'); await quoteKey();
  let text = await quoted();
  assert.match(text, /lines="4"/); assert.match(text, /<selection>second<\/selection>/);
  assert.match(text, /<before>[^<]*first word and\s*<\/before>/); assert.match(text, /<after> word here/);
  await drag('bravo'); await quoteKey();
  assert.match(await quoted(), /lines="9"/, 'a line in a code block');
  // From the start of one item to the end of the next, by keyboard.
  await press('.cm-line:nth-child(12)', { word: 'item one' });
  await key('End', 'End'); await key('ArrowDown', 'ArrowDown', 8); await quoteKey();
  assert.match(await quoted(), /lines="1[23]/);
  // A selection made inside a table is the same one in its source.
  await drag('y22'); await waitFor(`!${V}.querySelector('.edits-block-table')`); await quoteKey();
  assert.match(await quoted(), /lines="18">[^]*<selection>y22<\/selection>/);
  // Everything, with ⌘A, also before the page was clicked.
  await openFile('all.md', '# Top\n\nend\n');
  await key('a', 'KeyA', MOD); await quoteKey();
  assert.match(await quoted(), /lines="1-3">\n<selection># Top\n\nend/);
});

e2e('a selection dragged over formatted text shows no marks and moves nothing', async () => {
  await openFile('still.md', 'Some **bold words** and a [link](https://example.com) here.\n');
  const before = await shown();
  await drag('bold words');
  await waitFor(`!${V}.getElementById('selection').hidden`);
  assert.equal(await shown(), before);
  await quoteKey(); assert.match(await quoted(), /<selection>bold words<\/selection>/);
  await waitFor(`${V}.getElementById('hint').textContent.startsWith('Quote attached')`);
  assert.equal(await page.eval(`(() => { const c = el => getComputedStyle(${V}.getElementById(el)).color; return c('hint') === c('stats'); })()`), true, 'good news is not red');
});

e2e('the same shortcuts quote and comment in both modes', async () => {
  await openFile('keys.md', '# Title\n\nSome text.\n');
  await drag('Some');
  await key('¬', 'KeyL', MOD | 1);
  assert.match(await quoted(), /lines="3"[\s\S]*<selection>Some<\/selection>/);
  await click('#mode-edit'); await click('.cm-line'); await key('Home', 'Home'); await key('End', 'End', 8);
  await waitFor(`!${V}.getElementById('selection').hidden`);
  assert.match(await page.eval(`${V}.querySelector('#quote .edits-key').textContent`), /L$/);
  await key('¬', 'KeyL', MOD | 1);
  assert.match(await quoted(), /<selection># Title<\/selection>/);
  await key('ç', 'KeyC', MOD | 1);
  await waitFor(`!${V}.getElementById('composer').hidden`);
});

e2e('a comment keeps its selection when cancelled and its note when it fails', async () => {
  await openFile('note.md', '# Title\n\nSome text.\n');
  await drag('Some text'); await key('ç', 'KeyC', MOD | 1);
  await waitFor(`!${V}.getElementById('composer').hidden`);
  assert.ok(await page.eval(`${V}.querySelectorAll('.cm-selectionBackground').length`) > 0, 'the text it is about stays marked');
  await key('Escape', 'Escape');
  assert.equal(await page.eval(`${V}.getSelection().toString()`), 'Some text');
  await key('ç', 'KeyC', MOD | 1);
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
  assert.equal(caps['Open a link in the Preview'], process.platform === 'darwin' ? '⌘ Click' : 'Ctrl Click');
  assert.equal(caps['Leave a code block'], process.platform === 'darwin' ? '⌘ ⏎' : 'Ctrl Enter');
  // Keys do not reach the page behind it.
  await key('e', 'KeyE');
  assert.equal(await shown(), 'one two||three|'); assert.equal(await open(), true);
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

e2e('writing, clicking and switching views lose nothing, and undo leads back to the original', async () => {
  const text = '# Top\n\n- one\n  - two **bold**\n\n> quote\n> ```\n> let a;\n> ```\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\nend &amp; done\n';
  await openFile('odd.md', text);
  await page.eval(`(() => { const w = document.getElementById('view').contentWindow; window.__errors = []; w.addEventListener('error', e => window.__errors.push(e.message)); w.console.error = (...a) => window.__errors.push(a.join(' ')); return true; })()`);
  assert.match(await shown(), /\|let a;\|/, 'code in a quote shows no quote marks');
  assert.match(await shown(), /\|end & done\|/);
  const lines = ['.cm-line', '.edits-list', '.edits-strong', '.edits-quote', '.edits-pre', '.cm-line:last-child'];
  for (const [i, piece] of ['x', '# ', '**', '> ', '`', '- ', '|', '[a](b)', '```'].entries()) {
    await press(lines[i % lines.length]);
    await type(piece); await key('Enter', 'Enter'); await key('Tab', 'Tab'); await type('y'); await key('Backspace', 'Backspace');
    if (i % 3 === 0) { await click('#mode-edit'); await type('z'); await click('#mode-preview'); }
  }
  await waitFor(`host.disk.get(host.file.resourceUri) !== ${JSON.stringify(b64(text))}`);
  for (let i = 0; i < 90; i++) await key('z', 'KeyZ', MOD);
  await waitFor(`${V}.getElementById('undo').disabled`);
  await waitFor(`host.disk.get(host.file.resourceUri) === ${JSON.stringify(b64(text))}`);
  assert.deepEqual(await page.eval('window.__errors'), []);
});
