// Performance benchmark of the Edits view in headless Chrome, using the e2e mock host.
// Run: npm run bench [-- --view=<editor.html> --server=<server.mjs> --json=<out>]
// Compare two builds by running it once for each, one after the other (never in parallel).
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { readFile, writeFile, mkdtemp, rm, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';

const root = fileURLToPath(new URL('../../', import.meta.url));
const option = (name, fallback) => process.argv.find(arg => arg.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
const viewPath = option('view', join(root, 'plugin/editor.html')), serverPath = option('server', join(root, 'plugin/server.mjs'));
const OPENS = 7, KEYS = 30, IDLE = 5000, DRAGS = 60;

let chromePath;
for (const path of [process.env.CHROME_PATH, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome', '/usr/bin/chromium', 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'].filter(Boolean)) {
  try { await access(path); chromePath = path; break; } catch { /* next */ }
}
if (!chromePath) throw new Error('Chrome not found. Set CHROME_PATH.');

const section = i => `## Section ${i}\n\nSome **bold** text with a [link](https://example.com/${i}) and \`code\` in paragraph ${i}.\n\n- [x] done ${i}\n- [ ] todo ${i}\n\n` +
  `\`\`\`ts\nexport function f${i}(a: number, b = "x${i}"): string {\n  // comment ${i}\n  return [a, b].map(v => String(v)).join(",") + \`${i}\`;\n}\n\`\`\`\n\n| a | b |\n|---|---|\n| ${i} | cell |\n\n`;
const fill = (make, bytes) => { let out = ''; for (let i = 0; out.length < bytes; i++) out += make(i); return out; };
const code = i => `export function handler${i}(request: Request, limit = ${i}): string {\n  const value = request.url + "path/${i}"; // note ${i}\n  return value.slice(0, limit);\n}\n\n`;
const FILES = {
  'small.md': fill(section, 4e3), 'long.md': fill(section, 300e3),
  'small.ts': fill(code, 4e3), 'big.ts': fill(code, 2e6),
};

const data = await mkdtemp(join(tmpdir(), 'edits-bench-data-')), profile = await mkdtemp(join(tmpdir(), 'edits-bench-chrome-'));
const mcp = spawn(process.execPath, [serverPath], { env: { ...process.env, PLUGIN_DATA: data, INLINE_EDITOR_HTML: viewPath }, stdio: ['pipe', 'pipe', 'inherit'] });
const waiting = new Map(); let next = 0;
createInterface({ input: mcp.stdout }).on('line', line => { const m = JSON.parse(line); waiting.get(m.id)?.(line); waiting.delete(m.id); });
const callServer = message => new Promise(resolve => { const id = ++next; waiting.set(id, resolve); mcp.stdin.write(JSON.stringify({ ...message, id }) + '\n'); });
const harness = (await readFile(join(root, 'test/e2e/harness.html'), 'utf8')).replace('src="/editor.html"', 'src="about:blank"');
const http = createServer(async (req, res) => {
  if (req.method === 'POST') { let body = ''; for await (const chunk of req) body += chunk; return res.end(await callServer(JSON.parse(body))); }
  res.setHeader('content-type', 'text/html'); res.end(harness);
});
await new Promise(resolve => http.listen(0, '127.0.0.1', resolve));
const port = 9900 + Math.floor(Math.random() * 90);
const chrome = spawn(chromePath, ['--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, '--no-first-run',
  '--no-default-browser-check', '--window-size=900,700', `http://127.0.0.1:${http.address().port}/`], { stdio: 'ignore' });

const results = {};
try {
  let target;
  for (let i = 0; i < 50 && !target; i++) { try { target = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find(t => t.type === 'page'); } catch { /* starting */ } if (!target) await delay(200); }
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  let id = 0; const pending = new Map();
  ws.onmessage = ({ data }) => { const m = JSON.parse(data); if (m.id) { pending.get(m.id)?.(m); pending.delete(m.id); } };
  const call = (method, params = {}) => new Promise((resolve, reject) => { const n = ++id; pending.set(n, m => m.error ? reject(new Error(m.error.message)) : resolve(m.result)); ws.send(JSON.stringify({ id: n, method, params })); });
  const run = async expression => { const r = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text); return r.result.value; };
  const metrics = async () => Object.fromEntries((await call('Performance.getMetrics')).metrics.map(m => [m.name, m.value]));
  // The page's own work; the rest of TaskDuration is mostly painting and the test driver.
  const work = (from, to) => ['ScriptDuration', 'LayoutDuration', 'RecalcStyleDuration'].reduce((sum, key) => sum + to[key] - from[key], 0) * 1000;
  await call('Performance.enable');
  await delay(500);

  // Counts what the view and the host exchange, and opens a file the way Antigravity does: fetch
  // the view from the plugin server, then load it into a fresh frame.
  await run(`(() => {
    host.bytes = 0; host.calls = {};
    const size = value => typeof value === 'string' ? value.length : value && typeof value === 'object' ? Object.values(value).reduce((n, v) => n + size(v), 0) : 8;
    const get = host.disk.get.bind(host.disk);
    host.disk.get = uri => { const v = get(uri); host.bytes += v.length; return v; };
    addEventListener('message', ({ data }) => { if (!data?.method) return; const k = data.params?.name || data.method;
      host.calls[k] = (host.calls[k] || 0) + 1; host.bytes += size(data.params); });
    host.open = async (name, uri) => {
      host.file = { name, resourceUri: uri };
      const start = performance.now();
      const r = await fetch('/mcp', { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', method: 'resources/read', params: { uri: 'ui://inline-editor/editor.html' } }) }).then(r => r.json());
      frame.contentDocument.documentElement.dataset.old = '1';
      frame.srcdoc = r.result.contents[0].text;
      const selector = /\\.md$/.test(name) ? '#preview h2' : '.cm-line';
      for (;;) {
        await new Promise(requestAnimationFrame);
        const doc = frame.contentDocument;
        if (doc?.documentElement && !doc.documentElement.dataset.old && doc.querySelector(selector)?.textContent) break;
      }
      await new Promise(resolve => { const c = new MessageChannel(); requestAnimationFrame(() => { c.port1.onmessage = resolve; c.port2.postMessage(0); }); });
      return performance.now() - start;
    };
  })()`);
  const median = list => list.toSorted((a, b) => a - b)[list.length >> 1];
  results['page size (KB)'] = (await readFile(viewPath)).length / 1024;
  for (const [name, text] of Object.entries(FILES)) {
    const uri = `antigravity-file://bench/${name}`;
    await run(`host.disk.set(${JSON.stringify(uri)}, ${JSON.stringify(Buffer.from(text).toString('base64'))}); true`);
    const times = [], cpu = [];
    for (let i = 0; i < OPENS; i++) {
      const before = await metrics();
      times.push(await run(`host.open(${JSON.stringify(name)}, ${JSON.stringify(uri)})`));
      cpu.push((await metrics()).TaskDuration - before.TaskDuration);
      await delay(150);
    }
    results[`open ${name}: click to content (ms)`] = median(times);
    results[`open ${name}: main thread (ms)`] = median(cpu) * 1000;

    if (name.startsWith('small.md')) continue;
    await delay(1200);
    await run(`host.bytes = 0; host.calls = {}; true`);
    let before = await metrics();
    await delay(IDLE);
    results[`idle ${name}: script + layout (ms/s)`] = work(before, await metrics()) * 1000 / IDLE;
    results[`idle ${name}: traffic (KB/s)`] = await run('host.bytes') / 1.024 / IDLE;

    if (name.endsWith('.md')) {
      // An agent edits the file while it is on screen, as the view picks it up.
      const edited = text.replace('in paragraph 5.', 'in paragraph five.');
      await run(`(async () => { host.disk.set(${JSON.stringify(uri)}, ${JSON.stringify(Buffer.from(edited).toString('base64'))}); return true; })()`);
      before = await metrics();
      await run(`(async () => { while (!frame.contentDocument.getElementById('preview').textContent.includes('in paragraph five.')) await new Promise(r => setTimeout(r, 20)); })()`);
      await delay(300);
      results[`outside edit ${name}: script + layout (ms)`] = work(before, await metrics());
    }

    // Selecting: drag the mouse down over the text, as a person does, then let go.
    const drag = async mode => {
      const mouse = (type, x, y) => call('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: 1, clickCount: 1 });
      await run(`(async () => { frame.contentDocument.querySelector(${JSON.stringify(mode === 'preview' ? '#preview' : '.cm-scroller')}).scrollTop = 0; await new Promise(r => setTimeout(r, 200)); return true; })()`);
      const from = await metrics();
      await mouse('mousePressed', 200, 90);
      for (let i = 0; i < DRAGS; i++) { await mouse('mouseMoved', 200 + (i % 20) * 12, 90 + i * 9); await delay(16); }
      await mouse('mouseReleased', 200 + ((DRAGS - 1) % 20) * 12, 90 + (DRAGS - 1) * 9);
      await delay(250);
      results[`select in ${mode} ${name}: script + layout per move (ms)`] = work(from, await metrics()) / DRAGS;
      await mouse('mousePressed', 200, 90); await mouse('mouseReleased', 200, 90);
    };
    if (name.endsWith('.md')) await drag('preview');
    if (name.endsWith('.md')) {
      // The same with a selection that reaches far down the document, one step per frame.
      await run(`(() => { const doc = frame.contentDocument, el = doc.querySelector('#preview p'); el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, buttons: 1 })); return true; })()`);
      const from = await metrics();
      await run(`(async () => { const doc = frame.contentDocument, all = [...doc.querySelectorAll('#preview p')], first = all[0].firstChild;
        for (let i = 0; i < ${DRAGS}; i++) { const last = all[Math.floor((i + 1) * (all.length - 1) / ${DRAGS})]; doc.getSelection().setBaseAndExtent(first, 0, last, 1); await new Promise(requestAnimationFrame); } return true; })()`);
      results[`select far in preview ${name}: script + layout per move (ms)`] = work(from, await metrics()) / DRAGS;
      await run(`(() => { const w = frame.contentWindow; w.dispatchEvent(new PointerEvent('pointerup', { bubbles: true })); w.document.getSelection().removeAllRanges(); return true; })()`);
    }

    // Typing: the main-thread cost of each key, then the traffic until the edit is saved.
    await run(`(() => { const d = frame.contentDocument; if (${name.endsWith('.md')}) d.getElementById('mode-edit').click(); return true; })()`);
    await delay(700);
    await run(`(() => { frame.contentWindow.focus(); frame.contentDocument.querySelector('.cm-content').focus(); host.bytes = 0; host.calls = {}; return true; })()`);
    await drag('editor');
    await run(`(() => { frame.contentWindow.focus(); frame.contentDocument.querySelector('.cm-content').focus(); host.bytes = 0; host.calls = {}; return true; })()`);
    before = await metrics();
    for (let i = 0; i < KEYS; i++) { await call('Input.insertText', { text: 'x' }); await delay(30); }
    results[`type ${name}: script + layout per key (ms)`] = work(before, await metrics()) / KEYS;
    before = await metrics();
    await delay(1900);
    results[`save ${name}: script + layout (ms)`] = work(before, await metrics());
    results[`save ${name}: traffic (KB)`] = await run('host.bytes') / 1024;
    if (!Buffer.from(await run(`host.disk.get(${JSON.stringify(uri)})`), 'base64').toString().includes('x'.repeat(KEYS))) throw new Error(`${name} was not saved.`);
  }
  ws.close();
} finally {
  chrome.kill(); mcp.kill(); http.close();
  await delay(300);
  for (const dir of [profile, data]) await rm(dir, { recursive: true, force: true }).catch(() => {});
}
for (const [name, value] of Object.entries(results)) console.log(`${name.padEnd(48)} ${value.toFixed(value < 10 ? 2 : 0).padStart(9)}`);
const out = option('json'); if (out) await writeFile(out, JSON.stringify(results, null, 2));
