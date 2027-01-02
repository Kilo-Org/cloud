export const MERMAID_VERSION = '11.12.0';
export const SCRIPT_FILE_NAME = `mermaid-${MERMAID_VERSION}.js`;
export const PAGE_FILE_NAME = `diagram-${MERMAID_VERSION}.html`;

/** The message kinds the host page posts to the app. */
export const DIAGRAM_MESSAGE_KINDS = {
  height: 'height',
  error: 'error',
} as const;

/** The keys of the render state the app injects into the host page. */
export const RENDER_STATE_KEYS = {
  source: 'source',
  dark: 'dark',
  background: 'background',
  themeVariables: 'themeVariables',
} as const;

/**
 * The static page every diagram loads. It renders nothing until the app
 * calls `window.kiloRenderDiagram` with the diagram source and colors.
 *
 * One page serves its diagram for as long as the view is mounted: a colors
 * change re-renders into the same page instead of reloading it, so the vendored
 * script is read once per diagram. The page keeps one `ResizeObserver` on the
 * diagram host and coalesces render requests — a request arriving while a
 * `mermaid.render` runs becomes the one follow-up render — so two renders never
 * run against the same element id at once.
 *
 * Every message names the source it belongs to, so a report or a failure from a
 * diagram the app has already replaced is recognizable and ignored.
 */
export const HOST_PAGE = `<!doctype html><html><head>
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'">
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1">
<style>html,body{margin:0;padding:0;}#d{display:flex;justify-content:center;}</style>
<script src="${SCRIPT_FILE_NAME}"></script></head><body><div id="d"></div><script>
const post = m => window.ReactNativeWebView.postMessage(JSON.stringify(m));
const host = document.getElementById('d');
let observing = false;
// The state the page should be painting: null when the page is up to date.
let wanted = null;
let running = false;
// The source whose SVG is in the host, so a measurement is attributable.
let painted = null;
window.kiloRenderDiagram = state => {
  wanted = state;
  paint();
};
function report() {
  post({ kind: '${DIAGRAM_MESSAGE_KINDS.height}', height: Math.ceil(host.getBoundingClientRect().height), ${RENDER_STATE_KEYS.source}: painted });
}
function paint() {
  if (running || wanted === null) return;
  const { ${RENDER_STATE_KEYS.source}, ${RENDER_STATE_KEYS.dark}, ${RENDER_STATE_KEYS.background}, ${RENDER_STATE_KEYS.themeVariables} } = wanted;
  wanted = null;
  running = true;
  document.documentElement.style.background = background;
  document.body.style.background = background;
  // The theme alone picks mermaid's own colors; a theme that needs its own
  // measured values (both themes' pie fills) sends them alongside, and mermaid
  // re-applies them over the ones the theme derives.
  const overrides =
    themeVariables !== null && typeof themeVariables === 'object' ? themeVariables : null;
  let rendered;
  try {
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: 'strict',
      theme: dark ? 'dark' : 'default',
      ...(overrides === null ? {} : { themeVariables: overrides }),
    });
    rendered = mermaid.render('g', source);
  } catch (e) {
    painted = null;
    running = false;
    post({ kind: '${DIAGRAM_MESSAGE_KINDS.error}', ${RENDER_STATE_KEYS.source} });
    return;
  }
  rendered.then(({ svg }) => {
    host.innerHTML = svg;
    painted = source;
    // The SVG scales to the page width, which can still be settling when it
    // first lays out; report the height again whenever the host resizes.
    if (!observing) {
      observing = true;
      new ResizeObserver(report).observe(host);
    }
    requestAnimationFrame(report);
  }).catch(() => {
    painted = null;
    post({ kind: '${DIAGRAM_MESSAGE_KINDS.error}', ${RENDER_STATE_KEYS.source} });
  }).then(() => {
    running = false;
    paint();
  });
}
</script></body></html>`;
