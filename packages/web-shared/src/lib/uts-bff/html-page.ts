/**
 * Self-contained styled HTML pages for the UTS browser-session BFF routes in `apps/web`.
 *
 * Mirrors `services/uts/src/signin/style.ts` and `pages.ts`: the dark Kilo card, the Kilo mark
 * and wordmark, inline `<style>` only (no external font, script or stylesheet load), and strict
 * per-response security headers. Every interpolated value is escaped.
 */

const ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, character => ESCAPES[character] ?? character);
}

/**
 * The only URLs a rendered page may name: a single-leading-slash relative path (never
 * protocol-relative, never a backslash escape, never control characters) or an explicit
 * `http:`/`https:` URL. Anything else (`javascript:`, `data:`, `//evil.example`, …) throws,
 * so a caller-supplied href or form action can never become a script or off-origin sink
 * beyond the http(s) destinations this BFF itself builds.
 */
function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export function assertSafeHtmlUrl(value: string): string {
  if (hasControlChar(value)) throw new Error(`Unsafe HTML URL: ${JSON.stringify(value)}`);
  if (/^\/(?![/\\])/.test(value)) return value;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`Unsafe HTML URL: ${JSON.stringify(value)}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`Unsafe HTML URL: ${JSON.stringify(value)}`);
  }
  return value;
}
export type UtsHtmlPageAction =
  | { kind: 'link'; label: string; href: string }
  | { kind: 'post'; label: string; action: string };

export type UtsHtmlPageSpec = {
  title: string;
  message: string;
  tone?: 'info' | 'warning' | 'error';
  detail?: string;
  primaryAction?: UtsHtmlPageAction;
  secondaryAction?: { label: string; href: string };
  /** Origin named beside `'self'` in `form-action` (the POST form's target after redirects). */
  appOrigin?: string | null;
  formActionOrigin?: string | null;
  /**
   * Extra origins `form-action` must name (normalized to their origin and deduplicated):
   * a form submission's redirect target is governed by `form-action` too, so the Continue
   * page names the issuer origin its POST redirects to (`<issuer>/authorize`).
   */
  formActionOrigins?: readonly string[];
  referrerPolicy?: 'no-referrer' | 'same-origin';
  retryAfterSeconds?: number | null;
};

// The static mark from services/uts/src/signin/pages.ts (KILO_BRAND).
const KILO_BRAND = `<div class="brand">
<svg aria-hidden="true" focusable="false" width="36" height="36" viewBox="0 0 100 100"><path fill="currentColor" d="M0,0v100h100V0H0ZM92.5925926,92.5925926H7.4074074V7.4074074h85.1851852v85.1851852ZM61.1111044,71.9096084h9.2592593v7.4074074h-11.6402116l-5.026455-5.026455v-11.6402116h7.4074074v9.2592593ZM77.7777711,71.9096084h-7.4074074v-9.2592593h9.2592593v-7.4074074h11.6402116l5.026455,5.026455v11.6402116ZM46.2962963,61.1114207h-7.4074074v-7.4074074h7.4074074v7.4074074ZM22.2222222,53.7040133h7.4074074v16.6666667h16.6666667v7.4074074h-19.047619l-5.026455-5.026455v-19.047619ZM77.7777711,38.8888889v7.4074074h-24.0740741v-7.4074074h8.2781918v-9.2592593h-8.2781918v-7.4074074h10.6591442l5.026455,5.026455v11.6402116h8.3884749ZM29.6296296,30.5555556h9.2592593l7.4074074,7.4074074v8.3333333h-7.4074074v-8.3333333h-9.2592593v8.3333333h-7.4074074v-24.0740741h7.4074074v8.3333333ZM46.2962963,30.5555556h-7.4074074v-8.3333333h7.4074074v8.3333333Z"/></svg>
<span>Kilo</span>
</div>`;

const CSS = `
:root {
  color-scheme: dark;
  --background: #151515;
  --foreground: #fafafa;
  --card: #202020;
  --muted-foreground: #a3a3a3;
  --secondary: #333333;
  --accent: #3a3a3a;
  --border: #ffffff1a;
  --input: #ffffff66;
  --input-background: #ffffff0a;
  --primary: #ffdd00;
  --primary-foreground: #1f1f1f;
  --primary-hover: #edcd00;
  --link: #60a5fa;
  --link-hover: #93c5fd;
  --warning: #fdd94a;
  --warning-surface: #f0a9001a;
  --warning-border: #f0a90033;
  --destructive: #ef4444;
  --error: #fca5a5;
  --error-surface: #ef44441a;
  --error-border: #ef444433;
  --radius-md: 8px;
  --radius-xl: 14px;
  --control-height: 2.25rem;
  --control-size-touch: 2.75rem;
  --font-mono: 'JetBrains Mono', ui-monospace, monospace;
  font-family: Inter, ui-sans-serif, system-ui, sans-serif;
  line-height: 1.5;
  background: var(--background);
  color: var(--foreground);
}
*, *::before, *::after { box-sizing: border-box; }
[hidden] { display: none !important; }
body {
  display: grid;
  place-items: center;
  min-block-size: 100vh;
  min-block-size: 100svh;
  margin: 0;
  padding: 2rem 1rem;
  font-size: 0.875rem;
  overflow-wrap: anywhere;
  background: var(--background);
}
.auth-shell { inline-size: min(100%, 28rem); min-inline-size: 0; }
.brand {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 0.75rem;
  margin-block-end: 1.5rem;
  font: 700 1.5rem/1 'JetBrains Mono', ui-monospace, monospace;
}
.card {
  padding: 1.5rem;
  border: 1px solid var(--border);
  border-radius: var(--radius-xl);
  background: var(--card);
}
:is(h1, p, ul, dl, dd) { margin: 0; }
h1 { font-size: 1.5rem; font-weight: 600; line-height: 1.2; letter-spacing: -0.015em; }
p, dt { color: var(--muted-foreground); }
strong { color: var(--foreground); font-weight: 600; }
.card > :not(:first-child, [hidden]) { margin-block-start: 1rem; }
.card form { display: grid; gap: 0.75rem; }
button, .button {
  position: relative;
  overflow: visible;
  display: inline-flex;
  justify-content: center;
  align-items: center;
  gap: 0.5rem;
  min-block-size: var(--control-height);
  padding: 0.5rem 0.875rem;
  border: 1px solid transparent;
  border-radius: var(--radius-md);
  background: var(--primary);
  color: var(--primary-foreground);
  font: 500 0.75rem/1.4 Inter, ui-sans-serif, system-ui, sans-serif;
  text-align: center;
  text-decoration: none;
  cursor: pointer;
}
:is(button, .button):hover:not(:disabled) { background: var(--primary-hover); color: var(--primary-foreground); }
button:disabled { opacity: 0.5; cursor: not-allowed; }
button:disabled:not(.button-outline) {
  opacity: 1;
  background: var(--secondary);
  color: var(--muted-foreground);
}
.button-outline {
  border-color: var(--border);
  background: transparent;
  color: var(--foreground);
}
.button-outline:hover:not(:disabled) { background: var(--accent); color: var(--foreground); }
a { color: var(--link); text-underline-offset: 0.2em; }
a:hover { color: var(--link-hover); }
.back-link {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-inline-size: var(--control-size-touch);
  min-block-size: var(--control-size-touch);
}
:is(a, button, input, select, summary):focus-visible {
  outline: 2px solid var(--primary);
  outline-offset: 2px;
}
.notice {
  padding: 0.75rem;
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: var(--secondary);
  color: var(--foreground);
}
.notice-warning { border-color: var(--warning-border); background: var(--warning-surface); color: var(--warning); }
.notice-error { border-color: var(--error-border); background: var(--error-surface); color: var(--error); }
.notice > p { color: inherit; }
.actions { display: flex; flex-wrap: wrap; gap: 0.5rem; align-items: stretch; }
.actions > :is(a, form) { flex: 1 1 0; min-inline-size: 0; }
.actions form > button { inline-size: 100%; }
@media (any-pointer: coarse) {
  :root { --control-height: var(--control-size-touch); }
}
@media (max-width: 30rem) {
  .card { padding: 1rem; }
  input:not([type='checkbox'], [type='hidden']), select { font-size: 1rem; }
}
`;

function normalizeFormActionOrigin(value: string): string | null {
  try {
    const origin = new URL(value).origin;
    return origin === 'null' ? null : origin;
  } catch {
    return null;
  }
}

export function utsHtmlContentSecurityPolicy(
  appOrigin?: string | null,
  formActionOrigins?: readonly string[]
): string {
  const origins: string[] = [];
  for (const value of [appOrigin, ...(formActionOrigins ?? [])]) {
    if (value === null || value === undefined) continue;
    const origin = normalizeFormActionOrigin(value);
    if (origin !== null && !origins.includes(origin)) origins.push(origin);
  }
  const suffix = origins.length === 0 ? '' : ` ${origins.join(' ')}`;
  return `default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; form-action 'self'${suffix}; base-uri 'none'; frame-ancestors 'none'`;
}

export function utsHtmlSecurityHeaders(
  spec?: Pick<
    UtsHtmlPageSpec,
    'appOrigin' | 'formActionOrigin' | 'formActionOrigins' | 'referrerPolicy'
  >
): Record<string, string> {
  return {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Security-Policy': utsHtmlContentSecurityPolicy(null, [
      spec?.formActionOrigin ?? '',
      spec?.appOrigin ?? '',
      ...(spec?.formActionOrigins ?? []),
    ]),
    'X-Frame-Options': 'DENY',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': spec?.referrerPolicy ?? 'no-referrer',
  };
}

function retryDetail(retryAfterSeconds: number | null | undefined): string | null {
  if (retryAfterSeconds === null || retryAfterSeconds === undefined) return null;
  return retryAfterSeconds === 1
    ? 'Wait 1 second, then try again.'
    : `Wait ${retryAfterSeconds} seconds, then try again.`;
}

export function renderUtsHtmlPage(options: UtsHtmlPageSpec): string {
  const toneClass =
    options.tone === 'warning'
      ? 'notice notice-warning'
      : options.tone === 'error'
        ? 'notice notice-error'
        : options.tone === 'info'
          ? 'notice'
          : null;
  const role = options.tone === 'info' ? 'status' : 'alert';
  const messageHtml =
    toneClass === null
      ? `<p>${escapeHtml(options.message)}</p>`
      : `<p class="${toneClass}" role="${role}">${escapeHtml(options.message)}</p>`;
  const detail = options.detail ?? retryDetail(options.retryAfterSeconds);
  const detailHtml =
    detail === undefined || detail === null ? '' : `<p>${escapeHtml(detail)}</p>\n`;

  let primaryHtml = '';
  if (options.primaryAction?.kind === 'post') {
    primaryHtml = `<form method="post" action="${escapeHtml(assertSafeHtmlUrl(options.primaryAction.action))}"><button type="submit">${escapeHtml(options.primaryAction.label)}</button></form>`;
  } else if (options.primaryAction?.kind === 'link') {
    primaryHtml = `<a class="button" href="${escapeHtml(assertSafeHtmlUrl(options.primaryAction.href))}">${escapeHtml(options.primaryAction.label)}</a>`;
  }
  const secondaryHtml =
    options.secondaryAction === undefined
      ? ''
      : `<a class="button button-outline" href="${escapeHtml(assertSafeHtmlUrl(options.secondaryAction.href))}">${escapeHtml(options.secondaryAction.label)}</a>`;
  const actionsHtml =
    primaryHtml === '' && secondaryHtml === ''
      ? ''
      : `<div class="actions">${primaryHtml}${secondaryHtml}</div>\n`;

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark">
<meta name="robots" content="noindex">
<title>${escapeHtml(options.title)}</title>
<link rel="icon" href="/favicon/favicon.svg" type="image/svg+xml">
<style>${CSS}</style>
</head>
<body>
<main class="auth-shell">
${KILO_BRAND}
<section class="card" aria-labelledby="page-title">
<h1 id="page-title">${escapeHtml(options.title)}</h1>
${messageHtml}
${detailHtml}${actionsHtml}</section>
</main>
</body>
</html>
`;
}

export type UtsHandoffPageSpec = {
  title: string;
  destination: string;
  message?: string;
  appOrigin?: string | null;
};

export function utsHandoffContentSecurityPolicy(): string {
  return `default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'`;
}

export function utsHandoffSecurityHeaders(): Record<string, string> {
  return {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Security-Policy': utsHandoffContentSecurityPolicy(),
    'X-Frame-Options': 'DENY',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  };
}

/**
 * The page that ends a POST navigation: the browser follows the meta refresh as a fresh GET
 * (or taps Continue), instead of the POST's 303 chain being governed by the posting page's
 * `form-action` CSP all the way down. No form, no script.
 */
export function renderUtsHandoffPage(options: UtsHandoffPageSpec): string {
  const destination = escapeHtml(assertSafeHtmlUrl(options.destination));
  const message = options.message ?? 'Continue to Kilo.';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark">
<meta name="robots" content="noindex">
<meta http-equiv="refresh" content="0;url=${destination}">
<title>${escapeHtml(options.title)}</title>
<link rel="icon" href="/favicon/favicon.svg" type="image/svg+xml">
<style>${CSS}</style>
</head>
<body>
<main class="auth-shell">
${KILO_BRAND}
<section class="card" aria-labelledby="page-title">
<h1 id="page-title">${escapeHtml(options.title)}</h1>
<p>${escapeHtml(message)}</p>
<div class="actions"><a class="button" href="${destination}">Continue</a></div>
</section>
</main>
</body>
</html>
`;
}
