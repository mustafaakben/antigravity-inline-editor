// A small MCP Apps client: JSON-RPC 2.0 with the host over postMessage. It speaks the same wire
// protocol as @modelcontextprotocol/ext-apps, without the 600 KB of schemas that came with it.
// Antigravity fetches and compiles this page every time a file opens, so its size matters.
const PROTOCOL_VERSION = '2026-01-26';
const REQUEST_TIMEOUT = 60_000;

export function createHost({ name, version }) {
  const pending = new Map();
  // Random start, so a late answer meant for an earlier view in this frame matches nothing.
  let nextId = Math.floor(Math.random() * 1e9);
  const send = message => window.parent.postMessage({ jsonrpc: '2.0', ...message }, '*');
  const host = {
    context: {}, capabilities: {}, info: null,
    // Set these before connect(); the host may send them right after the handshake.
    ontoolinput: null, ontoolresult: null, oncontext: null, onother: null,
    notify(method, params) { send({ method, params }); },
    request(method, params, timeout = REQUEST_TIMEOUT) {
      return new Promise((resolve, reject) => {
        const id = nextId++;
        const timer = setTimeout(() => {
          pending.delete(id);
          send({ method: 'notifications/cancelled', params: { requestId: id, reason: 'Request timed out' } });
          reject(new Error('Antigravity did not answer in time.'));
        }, timeout);
        pending.set(id, { resolve, reject, timer });
        send({ id, method, params });
      });
    },
    async connect() {
      const result = await host.request('ui/initialize', { appInfo: { name, version }, appCapabilities: {}, protocolVersion: PROTOCOL_VERSION });
      host.capabilities = result?.hostCapabilities ?? {};
      host.info = result?.hostInfo ?? null;
      host.context = { ...result?.hostContext, ...host.context };
      host.oncontext?.(host.context);
      host.notify('ui/notifications/initialized');
    },
    readResource: uri => host.request('resources/read', { uri }),
    callTool: (tool, args) => host.request('tools/call', { name: tool, arguments: args }),
  };

  window.addEventListener('message', ({ source, data }) => {
    if (source !== window.parent || data?.jsonrpc !== '2.0') return;
    const { id, method, params } = data;
    if (method === undefined) {
      const call = pending.get(id);
      if (!call) return;
      pending.delete(id); clearTimeout(call.timer);
      if (data.error) call.reject(Object.assign(new Error(data.error.message || 'Antigravity reported an error.'), { code: data.error.code, data: data.error.data }));
      else call.resolve(data.result);
    } else if (id !== undefined) {
      if (method === 'ping') send({ id, result: {} });
      else send({ id, error: { code: -32601, message: 'Method not found' } });
    } else if (method === 'ui/notifications/tool-input') host.ontoolinput?.(params);
    else if (method === 'ui/notifications/tool-result') host.ontoolresult?.(params);
    else if (method === 'ui/notifications/host-context-changed') {
      host.context = { ...host.context, ...params };
      host.oncontext?.(params);
    } else host.onother?.(data);
  });
  return host;
}

export function applyTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme);
  document.documentElement.style.colorScheme = theme;
}
export function applyStyleVariables(variables) {
  for (const [key, value] of Object.entries(variables)) if (value !== undefined) document.documentElement.style.setProperty(key, value);
}
export function applyFontCss(css) {
  if (document.getElementById('__mcp-host-fonts')) return;
  document.head.append(Object.assign(document.createElement('style'), { id: '__mcp-host-fonts', textContent: css }));
}
