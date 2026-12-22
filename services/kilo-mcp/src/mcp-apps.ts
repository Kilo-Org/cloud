/**
 * MCP Apps (`io.modelcontextprotocol/ui`, SEP-1865) views for Kilo MCP.
 *
 * Self-contained, sandboxed HTML views (`text/html;profile=mcp-app`) with zero
 * external network or script origins (`connectDomains: []`, `resourceDomains: []`,
 * `frameDomains: []`, `baseUriDomains: []`). Both views speak the
 * `@modelcontextprotocol/ext-apps/app-bridge` JSON-RPC 2.0 postMessage protocol
 * (`ui/initialize`, `ui/notifications/initialized`, `ui/notifications/tool-input`,
 * `ui/notifications/tool-result`, `ui/notifications/host-context-changed`,
 * `ui/notifications/size-changed`, `ui/resource-teardown`, `ping`), honor
 * standardized host CSS variables and `containerDimensions`, and construct all
 * DOM nodes via `textContent` (never `innerHTML`).
 */

export const MCP_APPS_EXTENSION_ID = 'io.modelcontextprotocol/ui';
export const MCP_APP_MIME_TYPE = 'text/html;profile=mcp-app';

export const CATALOG_EXPLORER_URI = 'ui://kilo-mcp/catalog-explorer.html';
export const CALL_RESULT_VIEWER_URI = 'ui://kilo-mcp/call-result-viewer.html';

export type McpAppResourceMeta = {
  ui: {
    csp: {
      connectDomains: readonly string[];
      resourceDomains: readonly string[];
      frameDomains: readonly string[];
      baseUriDomains: readonly string[];
    };
    permissions: Record<string, never>;
    prefersBorder: boolean;
  };
};

export type McpAppResourceEntry = {
  uri: string;
  name: string;
  title: string;
  description: string;
  mimeType: typeof MCP_APP_MIME_TYPE;
  size: number;
  _meta: McpAppResourceMeta;
};

export type McpAppResourceContent = {
  uri: string;
  mimeType: typeof MCP_APP_MIME_TYPE;
  text: string;
  _meta: McpAppResourceMeta;
};

const STRICT_APP_META: McpAppResourceMeta = {
  ui: {
    csp: {
      connectDomains: [] as readonly string[],
      resourceDomains: [] as readonly string[],
      frameDomains: [] as readonly string[],
      baseUriDomains: [] as readonly string[],
    },
    permissions: {},
    prefersBorder: true,
  },
};

const SHARED_STYLES = `
  :root { color-scheme: light dark; --bg: var(--color-background-primary, transparent); --fg: var(--color-text-primary, #111827); --muted: var(--color-text-secondary, #6b7280); --card: var(--color-background-secondary, #f9fafb); --border: var(--color-border-primary, #e5e7eb); --accent: var(--color-text-info, #2563eb); --ok: var(--color-text-success, #059669); --warn: var(--color-text-warning, #d97706); --err: var(--color-text-danger, #dc2626); --radius: var(--border-radius-md, 8px); --sans: var(--font-sans, ui-sans-serif, system-ui, -apple-system, sans-serif); --mono: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace); }
  @media (prefers-color-scheme: dark) {
    :root { --fg: var(--color-text-primary, #f3f4f6); --muted: var(--color-text-secondary, #9ca3af); --card: var(--color-background-secondary, #1f2937); --border: var(--color-border-primary, #374151); --accent: var(--color-text-info, #60a5fa); --ok: var(--color-text-success, #34d399); --warn: var(--color-text-warning, #fbbf24); --err: var(--color-text-danger, #f87171); }
  }
  :root[data-theme="dark"] { color-scheme: dark; --fg: var(--color-text-primary, #f3f4f6); --muted: var(--color-text-secondary, #9ca3af); --card: var(--color-background-secondary, #1f2937); --border: var(--color-border-primary, #374151); --accent: var(--color-text-info, #60a5fa); --ok: var(--color-text-success, #34d399); --warn: var(--color-text-warning, #fbbf24); --err: var(--color-text-danger, #f87171); }
  :root[data-theme="light"] { color-scheme: light; --fg: var(--color-text-primary, #111827); --muted: var(--color-text-secondary, #6b7280); --card: var(--color-background-secondary, #f9fafb); --border: var(--color-border-primary, #e5e7eb); --accent: var(--color-text-info, #2563eb); --ok: var(--color-text-success, #059669); --warn: var(--color-text-warning, #d97706); --err: var(--color-text-danger, #dc2626); }
  * { box-sizing: border-box; }
  body { margin: 0; padding: 12px; font-family: var(--sans); font-size: 13px; line-height: 1.45; color: var(--fg); background: var(--bg); }
  .header { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 10px; }
  .title { font-weight: 600; font-size: 14px; }
  .meta { color: var(--muted); font-size: 12px; }
  .badge { display: inline-block; padding: 1px 6px; border-radius: 999px; font-size: 11px; font-weight: 600; border: 1px solid var(--border); }
  .badge-query { color: var(--ok); border-color: var(--ok); }
  .badge-mutation { color: var(--warn); border-color: var(--warn); }
  .badge-error { color: var(--err); border-color: var(--err); }
  .card { background: var(--card); border: 1px solid var(--border); border-radius: var(--radius); padding: 10px 12px; margin-bottom: 8px; }
  .path { font-family: var(--mono); font-weight: 600; font-size: 12.5px; word-break: break-all; }
  .summary { color: var(--muted); margin-top: 4px; }
  pre { margin: 6px 0 0; padding: 8px; border-radius: 6px; border: 1px solid var(--border); overflow-x: auto; font-family: var(--mono); font-size: 12px; white-space: pre-wrap; word-break: break-word; }
  table { width: 100%; border-collapse: collapse; font-size: 12px; margin-top: 6px; }
  th, td { text-align: left; padding: 6px 8px; border-bottom: 1px solid var(--border); vertical-align: top; }
  th { color: var(--muted); font-weight: 600; }
  input[type="search"] { width: 100%; padding: 6px 10px; border-radius: 6px; border: 1px solid var(--border); background: var(--card); color: var(--fg); font-size: 12.5px; margin-bottom: 10px; }
  details { margin-top: 6px; }
  summary { cursor: pointer; }
`;

const BRIDGE_BOOTSTRAP = `
  var lastSizeKey = '';
  var resizeTimer = null;
  function post(msg) { window.parent.postMessage(msg, '*'); }
  function reportSizeNow() {
    var w = Math.max(200, Math.ceil(document.documentElement.scrollWidth));
    var h = Math.max(80, Math.ceil(document.documentElement.scrollHeight));
    var key = w + 'x' + h;
    if (key === lastSizeKey) return;
    lastSizeKey = key;
    post({ jsonrpc: '2.0', method: 'ui/notifications/size-changed', params: { width: w, height: h } });
  }
  function reportSize() {
    if (resizeTimer !== null) clearTimeout(resizeTimer);
    resizeTimer = setTimeout(function() { resizeTimer = null; reportSizeNow(); }, 16);
  }
  function applyHostContext(ctx) {
    if (!ctx || typeof ctx !== 'object') return;
    if (ctx.theme === 'dark' || ctx.theme === 'light') {
      document.documentElement.dataset.theme = ctx.theme;
    }
    var vars = ctx.styles && ctx.styles.variables;
    if (vars && typeof vars === 'object') {
      Object.keys(vars).forEach(function(k) {
        var v = vars[k];
        if (k.indexOf('--') === 0 && typeof v === 'string' && !/[;{}]/.test(v)) {
          document.documentElement.style.setProperty(k, v);
        }
      });
    }
    var dims = ctx.containerDimensions;
    if (dims && typeof dims === 'object') {
      document.documentElement.style.height = '';
      document.documentElement.style.maxHeight = '';
      document.documentElement.style.overflowY = '';
      if (typeof dims.height === 'number') {
        document.documentElement.style.height = '100vh';
      } else if (typeof dims.maxHeight === 'number') {
        document.documentElement.style.maxHeight = dims.maxHeight + 'px';
        document.documentElement.style.overflowY = 'auto';
      }
      document.documentElement.style.width = '';
      document.documentElement.style.maxWidth = '';
      if (typeof dims.width === 'number') {
        document.documentElement.style.width = '100vw';
      } else if (typeof dims.maxWidth === 'number') {
        document.documentElement.style.maxWidth = dims.maxWidth + 'px';
      }
    }
  }
  if (typeof ResizeObserver === 'function' && document.body) {
    new ResizeObserver(reportSize).observe(document.body);
  }
  window.addEventListener('message', function(ev) {
    if (ev.source !== window.parent) return;
    var msg = ev.data;
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') return;
    if (msg.id === 1 && msg.result) {
      if (msg.result.hostContext) applyHostContext(msg.result.hostContext);
      post({ jsonrpc: '2.0', method: 'ui/notifications/initialized', params: {} });
      reportSizeNow();
    } else if (msg.id !== undefined && (msg.method === 'ui/resource-teardown' || msg.method === 'ping')) {
      post({ jsonrpc: '2.0', id: msg.id, result: {} });
    } else if (msg.method === 'ui/notifications/host-context-changed') {
      applyHostContext(msg.params);
      reportSize();
    } else if (msg.method === 'ui/notifications/tool-input') {
      if (typeof renderInput === 'function') renderInput(msg.params);
      reportSize();
    } else if (msg.method === 'ui/notifications/tool-result') {
      renderResult(msg.params);
      reportSize();
    }
  });
  post({
    jsonrpc: '2.0',
    id: 1,
    method: 'ui/initialize',
    params: {
      appInfo: { name: 'kilo-mcp-view', version: '1.0.0' },
      appCapabilities: { availableDisplayModes: ['inline'] },
      protocolVersion: '2026-01-26'
    }
  });
`;

const CATALOG_EXPLORER_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Kilo API Catalog Explorer</title>
<style>${SHARED_STYLES}</style>
</head>
<body>
<div class="header">
  <span class="title">Kilo API Catalog</span>
  <span class="meta" id="count">Waiting for search results...</span>
</div>
<input type="search" id="filter" placeholder="Filter endpoints by path, summary, or kind..." aria-label="Filter endpoints">
<div id="list"></div>
<script>
(function() {
  var allItems = [];
  var filterEl = document.getElementById('filter');
  var listEl = document.getElementById('list');
  var countEl = document.getElementById('count');

  function el(tag, cls, text) {
    var node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function renderInput(params) {
    var q = params && params.arguments && params.arguments.query;
    if (typeof q === 'string' && q.trim()) {
      countEl.textContent = 'Searching for "' + q.trim() + '"...';
    }
  }

  function draw() {
    var q = (filterEl.value || '').trim().toLowerCase();
    var shown = allItems.filter(function(item) {
      if (!q) return true;
      var hay = [item.path, item.summary, item.kind].concat(item.tags || []).join(' ').toLowerCase();
      return hay.indexOf(q) !== -1;
    });
    countEl.textContent = shown.length + ' of ' + allItems.length + ' endpoints';
    listEl.replaceChildren();
    if (shown.length === 0) {
      listEl.appendChild(el('div', 'meta', 'No matching endpoints.'));
      return;
    }
    shown.forEach(function(item) {
      var card = el('div', 'card');
      var top = el('div', 'header');
      top.appendChild(el('span', 'path', String(item.path || '')));
      var kind = item.kind === 'mutation' ? 'mutation' : 'query';
      top.appendChild(el('span', 'badge badge-' + kind, kind));
      card.appendChild(top);
      if (item.summary) card.appendChild(el('div', 'summary', String(item.summary)));
      if (item.inputSchema) {
        var details = el('details');
        details.appendChild(el('summary', 'meta', 'Input schema'));
        details.appendChild(el('pre', '', JSON.stringify(item.inputSchema, null, 2)));
        details.addEventListener('toggle', reportSize);
        card.appendChild(details);
      }
      listEl.appendChild(card);
    });
  }

  function extractPayload(params) {
    if (params && params.structuredContent !== undefined) return params.structuredContent;
    var text = params && Array.isArray(params.content) && params.content[0] && params.content[0].text;
    if (typeof text !== 'string') return null;
    try { return JSON.parse(text); } catch { return null; }
  }

  function renderResult(params) {
    var parsed = extractPayload(params);
    allItems = Array.isArray(parsed && parsed.results) ? parsed.results : (Array.isArray(parsed) ? parsed : []);
    draw();
  }

  filterEl.addEventListener('input', function() { draw(); reportSize(); });
  ${BRIDGE_BOOTSTRAP}
})();
</script>
</body>
</html>`;

const CALL_RESULT_VIEWER_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Kilo API Result</title>
<style>${SHARED_STYLES}</style>
</head>
<body>
<div class="header">
  <span class="title" id="title">Kilo API Result</span>
  <span class="badge meta" id="status">Waiting for call result...</span>
</div>
<div id="root"></div>
<script>
(function() {
  var rootEl = document.getElementById('root');
  var statusEl = document.getElementById('status');
  var titleEl = document.getElementById('title');

  function el(tag, cls, text) {
    var node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function renderInput(params) {
    var path = params && params.arguments && params.arguments.path;
    if (typeof path === 'string' && path.trim()) {
      titleEl.textContent = path.trim();
      statusEl.textContent = 'Running...';
      statusEl.className = 'badge meta';
    }
  }

  function findRowArray(parsed) {
    if (Array.isArray(parsed) && parsed.length > 0 && typeof parsed[0] === 'object' && parsed[0] !== null && !Array.isArray(parsed[0])) {
      return { label: null, rows: parsed };
    }
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      var keys = Object.keys(parsed);
      for (var i = 0; i < keys.length; i += 1) {
        var val = parsed[keys[i]];
        if (Array.isArray(val) && val.length > 0 && typeof val[0] === 'object' && val[0] !== null && !Array.isArray(val[0])) {
          return { label: keys[i], rows: val };
        }
      }
    }
    return null;
  }

  function renderTable(rows) {
    var keys = [];
    rows.slice(0, 20).forEach(function(r) {
      if (r && typeof r === 'object' && !Array.isArray(r)) {
        Object.keys(r).forEach(function(k) {
          if (keys.indexOf(k) === -1 && keys.length < 8) keys.push(k);
        });
      }
    });
    if (keys.length === 0) return null;
    var table = el('table');
    var thead = el('thead');
    var hr = el('tr');
    keys.forEach(function(k) { hr.appendChild(el('th', '', k)); });
    thead.appendChild(hr);
    table.appendChild(thead);
    var tbody = el('tbody');
    rows.slice(0, 50).forEach(function(r) {
      var tr = el('tr');
      keys.forEach(function(k) {
        var val = r && typeof r === 'object' ? r[k] : undefined;
        var text = val === undefined ? '' : (typeof val === 'object' ? JSON.stringify(val) : String(val));
        tr.appendChild(el('td', '', text.length > 160 ? text.slice(0, 157) + '...' : text));
      });
      tbody.appendChild(tr);
    });
    table.appendChild(tbody);
    return table;
  }

  function renderResult(params) {
    rootEl.replaceChildren();
    var isError = Boolean(params && params.isError);
    statusEl.textContent = isError ? 'Error' : 'OK';
    statusEl.className = isError ? 'badge badge-error' : 'badge badge-query';
    var parsed = params && params.structuredContent !== undefined ? params.structuredContent : undefined;
    var text = params && Array.isArray(params.content) && params.content[0] && params.content[0].text;
    if (parsed === undefined) {
      if (typeof text !== 'string') {
        rootEl.appendChild(el('div', 'meta', 'No textual payload.'));
        return;
      }
      try {
        parsed = JSON.parse(text);
      } catch {
        rootEl.appendChild(el('pre', '', text));
        return;
      }
    }
    var found = !isError ? findRowArray(parsed) : null;
    if (found) {
      var table = renderTable(found.rows);
      if (table) {
        if (found.label) {
          rootEl.appendChild(el('div', 'meta', found.label + ' (' + found.rows.length + ')'));
        }
        rootEl.appendChild(table);
        var raw = el('details');
        raw.appendChild(el('summary', 'meta', 'Raw JSON'));
        raw.appendChild(el('pre', '', JSON.stringify(parsed, null, 2)));
        raw.addEventListener('toggle', reportSize);
        rootEl.appendChild(raw);
        return;
      }
    }
    rootEl.appendChild(el('pre', '', JSON.stringify(parsed, null, 2)));
  }

  ${BRIDGE_BOOTSTRAP}
})();
</script>
</body>
</html>`;

const ENCODER = new TextEncoder();

const APP_VIEWS: Readonly<Record<string, { entry: McpAppResourceEntry; html: string }>> = {
  [CATALOG_EXPLORER_URI]: {
    html: CATALOG_EXPLORER_HTML,
    entry: {
      uri: CATALOG_EXPLORER_URI,
      name: 'kilo-catalog-explorer',
      title: 'Kilo API Catalog Explorer',
      description: 'Interactive filterable view of Kilo API catalog search results.',
      mimeType: MCP_APP_MIME_TYPE,
      size: ENCODER.encode(CATALOG_EXPLORER_HTML).byteLength,
      _meta: STRICT_APP_META,
    },
  },
  [CALL_RESULT_VIEWER_URI]: {
    html: CALL_RESULT_VIEWER_HTML,
    entry: {
      uri: CALL_RESULT_VIEWER_URI,
      name: 'kilo-call-result-viewer',
      title: 'Kilo API Call Result Viewer',
      description: 'Structured table and JSON viewer for Kilo API call results.',
      mimeType: MCP_APP_MIME_TYPE,
      size: ENCODER.encode(CALL_RESULT_VIEWER_HTML).byteLength,
      _meta: STRICT_APP_META,
    },
  },
};

export function listAppResources(): McpAppResourceEntry[] {
  return Object.values(APP_VIEWS).map(view => view.entry);
}

export function readAppResource(uri: string): McpAppResourceContent | null {
  const view = Object.prototype.hasOwnProperty.call(APP_VIEWS, uri) ? APP_VIEWS[uri] : undefined;
  if (!view) return null;
  return {
    uri: view.entry.uri,
    mimeType: MCP_APP_MIME_TYPE,
    text: view.html,
    _meta: STRICT_APP_META,
  };
}
