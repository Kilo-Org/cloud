/**
 * Self-contained styled HTML pages for the UTS browser-session BFF routes in `apps/web`.
 *
 * Shares the dark Kilo card, the Kilo mark and wordmark, and HTML escaping with
 * `services/uts/src/signin/pages.ts` through `@kilocode/app-shared/auth`: inline `<style>` only
 * (no external font, script or stylesheet load) and strict per-response security headers. Every
 * interpolated value is escaped.
 */

import { KILO_BRAND, SIGNIN_BASE_CSS, escapeHtml } from '@kilocode/app-shared/auth';

export { escapeHtml };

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
  /**
   * Extra origins `form-action` must name (normalized to their origin and deduplicated):
   * a form submission's redirect target is governed by `form-action` too, so the Continue
   * page names the issuer origin its POST redirects to (`<issuer>/authorize`).
   */
  formActionOrigins?: readonly string[];
  referrerPolicy?: 'no-referrer' | 'same-origin';
  retryAfterSeconds?: number | null;
};

const CSS = `${SIGNIN_BASE_CSS}
.actions { flex-wrap: wrap; align-items: stretch; }
.actions > :is(a, form) { flex: 1 1 9rem; min-inline-size: 0; }
.actions form > button { inline-size: 100%; }
@media (max-width: 30rem) {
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
  spec?: Pick<UtsHtmlPageSpec, 'appOrigin' | 'formActionOrigins' | 'referrerPolicy'>
): Record<string, string> {
  return {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Security-Policy': utsHtmlContentSecurityPolicy(null, [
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
