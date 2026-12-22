import { createHash } from 'node:crypto';
import { SIGNIN_BASE_CSS } from '@kilocode/app-shared/auth';

// Mirrors apps/web/src/app/globals.css and the Cloud UI primitives. Cloud is dark-only;
// use local font fallbacks so the issuer does not need to allow font requests in its CSP.
const NOSCRIPT_CSS = `
.provider-views-panels { gap: 0.75rem; }
.provider-view { grid-area: auto; }
.provider-views:not(:has(.provider-views-state:checked)) .provider-view-other,
.provider-views:has(.provider-views-state:checked) .provider-view-main {
  visibility: visible;
  pointer-events: auto;
}
.provider-views-control { display: none; }
`;

const CSS = `
${SIGNIN_BASE_CSS}
:root {
  --font-mono: 'Roboto Mono', ui-monospace, monospace;
}

.providers, .app-list { display: grid; gap: 0.625rem; padding: 0; list-style: none; }
.field { display: grid; gap: 0.375rem; container-type: inline-size; }
.field label { font-size: 0.8125rem; font-weight: 500; line-height: 1.3; color: var(--foreground); }
.providers .button { inline-size: 100%; padding-inline: 2.5rem; }
.divider {
  display: flex;
  align-items: center;
  gap: 0.75rem;
  color: var(--subtle-foreground);
  font-size: 0.75rem;
  font-weight: 500;
  user-select: none;
}
.divider::before, .divider::after {
  content: '';
  flex: 1;
  block-size: 1px;
  background: var(--border);
}
.icon { flex: none; inline-size: 1.125rem; block-size: 1.125rem; }
.ui-icon { flex: none; }
/* Primary and secondary providers share one grid cell under @supports selector(:has(*)) so
   switching keeps the card's exact height and moves nothing above, below, or under the pointer.
   State lives on a native checkbox overlaying its label so both pointer and keyboard Space work
   even if the page script fails to load; older browsers without :has() show both lists stacked. */
.provider-views { display: grid; gap: 0.75rem; }
.provider-views-panels { display: grid; gap: 0.75rem; }
.provider-views-control { display: none; }
@supports selector(:has(*)) {
  .provider-views-panels { gap: 0; }
  .provider-view { grid-area: 1 / 1; min-inline-size: 0; }
  .provider-views-control { position: relative; display: block; }
  .provider-views-state {
    position: absolute;
    inset: 0;
    z-index: 1;
    inline-size: 100%;
    block-size: 100%;
    margin: 0;
    opacity: 0;
    cursor: pointer;
  }
  .provider-views-toggle { inline-size: 100%; user-select: none; }
  .provider-views-open-label,
  .provider-views-close-label {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 0.5rem;
  }
  .provider-views-open-label .icon { transform: rotate(-90deg); }
  .provider-views-close-label .icon { transform: rotate(90deg); }
  .provider-views-control:hover .provider-views-toggle {
    background: var(--accent);
    color: var(--foreground);
  }
  .provider-views-state:focus-visible { outline: none; }
  .provider-views-state:focus-visible + .provider-views-toggle {
    outline: 2px solid var(--primary);
    outline-offset: 2px;
  }
  .provider-views-state:checked + .provider-views-toggle .provider-views-open-label,
  .provider-views-state:not(:checked) + .provider-views-toggle .provider-views-close-label {
    display: none;
  }
  .provider-views:not(:has(.provider-views-state:checked)) .provider-view-other,
  .provider-views:has(.provider-views-state:checked) .provider-view-main {
    visibility: hidden;
    pointer-events: none;
  }
}
@media (scripting: none) {${NOSCRIPT_CSS}}
.hint { display: flex; align-items: flex-start; gap: 0.5rem; font-size: 0.75rem; line-height: 1.4; }
.hint .icon { inline-size: 1rem; block-size: 1rem; }
[data-page='sign-in'] .card :is(button, .button) { font-size: 0.875rem; }
/* The "Last used" badge sits inset on the tile's right edge so showing or hiding it never
   moves the tile's mark or label by a pixel and never collides with adjacent tiles. */
.badge {
  position: absolute;
  inset-block-start: 50%;
  inset-inline-end: 0.625rem;
  transform: translateY(-50%);
  padding: 0.125rem 0.4375rem;
  border: 1px solid #ffdd0038;
  border-radius: 999px;
  background: #ffdd0014;
  color: var(--primary);
  font-size: 0.625rem;
  font-weight: 600;
  letter-spacing: 0.02em;
  line-height: 1.3;
  pointer-events: none;
}
:is(button, .button):not(:disabled, .button-outline, .button-ghost, .button-danger-outline, .button-destructive) .badge {
  border-color: #1f1f1f40;
  background: #1f1f1f1a;
  color: var(--primary-foreground);
}
.legal { font-size: 0.75rem; line-height: 1.5; text-align: center; color: var(--subtle-foreground); }
.legal a { color: var(--muted-foreground); text-decoration: underline; }
.legal a:hover { color: var(--foreground); }

input:not([type='checkbox'], [type='hidden']), select {
  inline-size: 100%;
  min-inline-size: 0;
  min-block-size: var(--control-height);
  padding: 0.375rem 0.75rem;
  border: 1px solid var(--input);
  border-radius: var(--radius-md);
  background: var(--input-background);
  color: inherit;
  font: inherit;
}
input[aria-invalid='true']:not([type='checkbox'], [type='hidden']) { border-color: var(--destructive); }
input::selection { background: var(--primary); color: var(--primary-foreground); }
code, #user-code, #email-code, #device-user-code { font-family: var(--font-mono); }
#user-code, #email-code { letter-spacing: 0.1em; }
#device-user-code { font-size: 1.125rem; font-weight: 600; letter-spacing: 0.08em; }
/* The device code's eight boxes: four, a dash, four, on one row from a desktop card down to a
   320px phone. Each box keeps a touch-sized height and centers one monospace character; the
   fallback field (#user-code) is hidden as soon as the page script upgrades it. */
.code-slots {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr)) auto repeat(4, minmax(0, 1fr));
  align-items: center;
  gap: clamp(0.125rem, 0.8vw, 0.375rem);
  inline-size: 100%;
  min-inline-size: 0;
}
.code-slots .code-slot {
  inline-size: 100%;
  min-inline-size: 0;
  min-block-size: 2.75rem;
  padding: 0;
  border: 1px solid var(--input);
  border-radius: var(--radius-md);
  background: var(--input-background);
  color: var(--foreground);
  font-family: var(--font-mono);
  font-size: clamp(1rem, 4.5vw, 1.25rem);
  font-weight: 600;
  line-height: 1;
  text-align: center;
  text-transform: uppercase;
  caret-color: var(--primary);
}
.code-slots .code-slot[aria-invalid='true'] { border-color: var(--destructive); }
.code-slots .code-dash {
  color: var(--muted-foreground);
  font-family: var(--font-mono);
  font-size: 1.25rem;
  line-height: 1;
  user-select: none;
}
@media (any-pointer: coarse) {
  .code-slots .code-slot { min-block-size: var(--control-size-touch); }
}
/* With an enlarged root font size the card is narrow in ems, so the eight boxes wrap across as
   many columns as fit and the dash gives its place to them. Each box then keeps a whole character
   with no clipping, while a 320px-and-wider card at the default size keeps one row. */
@container (max-width: 15em) {
  .code-slots { grid-template-columns: repeat(auto-fit, minmax(min(100%, 1.2em), 1fr)); }
  .code-slots .code-dash { display: none; }
}

.code-slots-6 {
  grid-template-columns: repeat(3, minmax(0, 1fr)) auto repeat(3, minmax(0, 1fr));
  gap: clamp(0.25rem, 1.2vw, 0.5rem);
}

.select-wrap { position: relative; display: grid; }
.select-wrap select { appearance: none; padding-inline-end: 2.25rem; cursor: pointer; }
.select-wrap::after {
  content: '';
  position: absolute;
  inset-inline-end: 0.875rem;
  inset-block-start: 50%;
  inline-size: 0.4375rem;
  block-size: 0.4375rem;
  border-inline-end: 1.5px solid var(--muted-foreground);
  border-block-end: 1.5px solid var(--muted-foreground);
  transform: translateY(-65%) rotate(45deg);
  pointer-events: none;
}

.account {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
  padding: 0.625rem 0.75rem;
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  background: var(--surface-inset);
}
.account p { min-inline-size: 0; font-size: 0.8125rem; }
.account form { display: contents; }
.account button {
  flex: none;
  inline-size: auto;
  min-block-size: 1.875rem;
  padding: 0.25rem 0.625rem;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--muted-foreground);
  font-size: 0.75rem;
  font-weight: 500;
}
.account button:hover:not(:disabled) {
  border-color: var(--border-strong);
  background: var(--accent);
  color: var(--foreground);
}

#status:empty { display: none; }
#status:not(:empty) {
  padding: 0.75rem 0.875rem;
  border: 1px solid var(--info-border);
  border-radius: var(--radius-lg);
  background: var(--info-surface);
  color: #dbeafe;
  font-size: 0.8125rem;
  line-height: 1.45;
}
#status[data-tone='error'] {
  border-color: var(--error-border);
  background: var(--error-surface);
  color: #fecaca;
}
#status[data-tone='warning'] {
  border-color: var(--warning-border);
  background: var(--warning-surface);
  color: #fde68a;
}
#status[data-tone='success'] {
  border-color: var(--success-border);
  background: var(--success-surface);
  color: #bbf7d0;
}

.details-panel {
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  background: var(--surface-inset);
  overflow: hidden;
}
.code-hero {
  display: grid;
  gap: 0.25rem;
  justify-items: center;
  padding: 1rem 1rem 0.875rem;
  border-block-end: 1px solid var(--border);
  background: #ffffff04;
}
.code-hero-label {
  font-size: 0.6875rem;
  font-weight: 500;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  color: var(--subtle-foreground);
}
.code-hero-value {
  font-family: var(--font-mono);
  font-size: 1.5rem;
  font-weight: 700;
  letter-spacing: 0.14em;
  color: var(--foreground);
}
.secret-hero {
  display: grid;
  gap: 0.625rem;
  padding: 0.875rem 1rem;
  border-block-end: 1px solid var(--border);
  background: #ffffff04;
}
.pill-row { display: flex; flex-wrap: wrap; align-items: center; gap: 0.375rem; }
.pill {
  display: inline-flex;
  align-items: center;
  padding: 0.1875rem 0.5rem;
  border: 1px solid var(--border);
  border-radius: 999px;
  background: var(--card);
  color: var(--foreground);
  font-family: var(--font-mono);
  font-size: 0.6875rem;
  font-weight: 600;
  letter-spacing: 0.03em;
  line-height: 1.3;
}
.pill-success { border-color: var(--success-border); background: var(--success-surface); color: var(--success); }
.pill-error { border-color: var(--error-border); background: var(--error-surface); color: var(--error); }
.pill-warning { border-color: var(--warning-border); background: var(--warning-surface); color: var(--warning); }
.pill-info { border-color: var(--info-border); background: var(--info-surface); color: var(--info); }
.secret-target { display: grid; gap: 0.125rem; font-family: var(--font-mono); overflow-wrap: anywhere; }
.secret-folder { font-size: 0.75rem; color: var(--muted-foreground); }
.secret-key { font-size: 0.9375rem; font-weight: 600; color: var(--foreground); }

.details {
  display: grid;
  grid-template-columns: max-content minmax(0, 1fr);
  align-items: baseline;
  gap: 0.5rem 1rem;
  padding: 0.875rem;
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  background: var(--surface-inset);
  font-size: 0.8125rem;
}
.details-panel .details, details.disclosure .details {
  border: 0;
  border-radius: 0;
  background: transparent;
}
details.disclosure .details {
  border-block-start: 1px solid var(--border-subtle);
}
.details dt { font-size: 0.75rem; font-weight: 500; color: var(--subtle-foreground); }
.details dd { color: var(--foreground); min-inline-size: 0; }
.details ul { display: grid; gap: 0.25rem; padding-inline-start: 1rem; }
.card > ul:not(.providers, .app-list) { padding-inline-start: 1.25rem; }

details.disclosure, .card > details {
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  background: var(--surface-inset);
  overflow: hidden;
}
details.disclosure summary, .card > details summary {
  padding: 0.625rem 0.875rem;
  font-size: 0.8125rem;
  color: var(--muted-foreground);
  cursor: pointer;
}
details.disclosure summary:hover, .card > details summary:hover {
  background: #ffffff05;
  color: var(--foreground);
}
details.disclosure > :not(summary), .card > details > :not(summary) {
  padding: 0.625rem 0.875rem 0.75rem;
  border-block-start: 1px solid var(--border-subtle);
  font-size: 0.75rem;
}

.consent-option {
  display: flex;
  align-items: flex-start;
  gap: 0.625rem;
  min-block-size: var(--control-height);
  padding: 0.625rem 0.75rem;
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: var(--surface-inset);
  font-size: 0.8125rem;
  line-height: 1.4;
  color: var(--foreground);
  cursor: pointer;
}
.consent-option:hover { border-color: var(--border-strong); background: #171717; }
.consent-option:has(input:checked) { border-color: #ffdd0045; background: #ffdd000a; }
.consent-option input { flex: none; inline-size: 1rem; block-size: 1rem; margin: 0.15rem 0 0; accent-color: var(--primary); }
.consent-permissions {
  display: grid;
  gap: 0.5rem;
  min-inline-size: 0;
  margin: 0;
  padding: 0;
  border: 0;
}
.consent-permissions legend { padding: 0; font-size: 0.8125rem; font-weight: 500; line-height: 1.4; color: var(--foreground); }

.picker {
  display: grid;
  gap: 0.625rem;
  min-inline-size: 0;
  padding: 0.875rem;
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  background: var(--surface-inset);
}
.picker legend {
  float: left;
  inline-size: 100%;
  padding: 0;
  margin-block-end: 0.25rem;
  font-size: 0.75rem;
  font-weight: 600;
  color: var(--foreground);
}

.app-list { display: grid; gap: 0.75rem; }
.app-list > li {
  display: grid;
  gap: 0.625rem;
  padding: 0.875rem;
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  background: var(--surface-inset);
}
.app-list ul { display: grid; gap: 0.25rem; padding-inline-start: 1rem; font-size: 0.8125rem; color: var(--muted-foreground); }
.app-list button {
  justify-self: start;
  inline-size: auto;
  min-block-size: 2rem;
  padding: 0.25rem 0.625rem;
  font-size: 0.75rem;
  border-color: var(--border-strong);
  background: transparent;
  color: var(--foreground);
}
.app-list button:hover:not(:disabled) {
  border-color: var(--error-border);
  background: var(--error-surface);
  color: var(--error);
}
@media (max-width: 24rem) {
  .providers .button { justify-content: flex-start; padding-inline: 0.875rem; }
  :is(button, .button):has(.badge) { justify-content: flex-start; padding-inline: 0.875rem 4.75rem; }
}

@media (max-width: 30rem) {
  input:not([type='checkbox'], [type='hidden']), select { font-size: 1rem; }
}
/* Mouse screens get 40px sign-in tiles; any touch pointer keeps the 44px touch target. */
@media (pointer: fine) {
  [data-page='sign-in'] .card { --control-height: 2.5rem; }
}
@media (any-pointer: coarse) {
  :root, [data-page='sign-in'] .card { --control-height: var(--control-size-touch); }
  .account button, .app-list button { min-block-size: var(--control-size-touch); }
}
`;

export const SIGNIN_STYLE_PATH = '/signin/assets/signin.css';
const VERSION = createHash('sha256').update(CSS, 'utf8').digest('base64url').slice(0, 16);
const NOSCRIPT_VERSION = createHash('sha256')
  .update(NOSCRIPT_CSS, 'utf8')
  .digest('base64url')
  .slice(0, 16);
export const SIGNIN_STYLE_URL = `${SIGNIN_STYLE_PATH}?v=${VERSION}`;
export const SIGNIN_NOSCRIPT_STYLE_URL = `${SIGNIN_STYLE_PATH}?noscript=1&v=${NOSCRIPT_VERSION}`;

export function signInStyle(request: Request): Response {
  const params = new URL(request.url).searchParams;
  const noscript = params.get('noscript') === '1';
  const body = noscript ? NOSCRIPT_CSS : CSS;
  const current = params.get('v') === (noscript ? NOSCRIPT_VERSION : VERSION);
  return new Response(body, {
    headers: {
      'Content-Type': 'text/css; charset=utf-8',
      'Cache-Control': current ? 'public, max-age=31536000, immutable' : 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}
