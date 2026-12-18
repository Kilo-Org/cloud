import { createHash } from 'node:crypto';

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
:root {
  color-scheme: dark;
  --background: #151515;
  --foreground: #fafafa;
  --card: #202020;
  --muted-foreground: #a3a3a3;
  --secondary: #333333;
  --accent: #3a3a3a;
  --border: #ffffff1a;
  /* Standalone fields need a 3:1 boundary against the card even without focus. */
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
  --font-mono: 'Roboto Mono', ui-monospace, monospace;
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
.card > :not(:first-child, [hidden], #status:empty), noscript p { margin-block-start: 1rem; }
.card noscript { margin: 0; }

.stack, .card form, .providers, .app-list > li {
  display: grid;
  gap: 0.75rem;
}
.field { display: grid; gap: 0.5rem; container-type: inline-size; }
.field label, dt { font-size: 0.75rem; font-weight: 500; line-height: 1.4; }
.providers, .app-list { padding: 0; list-style: none; }
.providers { gap: 0.75rem; }
.providers .button { inline-size: 100%; }
[data-page='sign-in'] .card > :is(form, [data-passkey]), .app-list > li {
  padding-block-start: 1rem;
  border-block-start: 1px solid var(--border);
}
.icon { flex: none; inline-size: 1.25rem; block-size: 1.25rem; }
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
/* The "Last used" badge hangs off its tile's top-right corner rather than sitting in its row:
   showing or hiding it never moves the tile's mark or label by a pixel. */
.badge {
  position: absolute;
  inset-block-start: -0.5625rem;
  inset-inline-end: 0.625rem;
  padding: 0.0625rem 0.375rem;
  border: 1px solid var(--border);
  border-radius: 999px;
  background: var(--card);
  color: var(--muted-foreground);
  font-size: 0.6875rem;
  font-weight: 500;
  line-height: 1.4;
  pointer-events: none;
}
.legal { font-size: 0.75rem; line-height: 1.5; }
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
/* A disabled primary is no longer the primary action: a secondary fill and a muted label,
   rather than the brand fill at half opacity. Outline and link controls keep the dimmed
   treatment, so a disabled Deny still reads as the outline button it was. */
button:disabled:not(.button-outline, .account button, .app-list button) {
  opacity: 1;
  background: var(--secondary);
  color: var(--muted-foreground);
}
.button-outline, .app-list button {
  border-color: var(--border);
  background: transparent;
  color: var(--foreground);
}
:is(.button-outline, .app-list button):hover:not(:disabled) { background: var(--accent); color: var(--foreground); }

.account button {
  justify-self: start;
  padding-inline: 0;
  background: transparent;
  color: var(--link);
  font: inherit;
  text-align: start;
  text-decoration: underline;
  text-underline-offset: 0.2em;
}
.account button:hover:not(:disabled) { background: transparent; color: var(--link-hover); }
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

.notice, #status:not(:empty), .account {
  padding: 0.75rem;
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: var(--secondary);
  color: var(--foreground);
}
.notice-warning { border-color: var(--warning-border); background: var(--warning-surface); color: var(--warning); }
.notice-error { border-color: var(--error-border); background: var(--error-surface); color: var(--error); }
/* A notice's own paragraphs keep the notice's color on the dark card; its <strong> keeps the
   foreground emphasis. The card's spacing rule skips [hidden], so a hidden notice adds none. */
.notice > p { color: inherit; }
.account { padding-block-end: 0; }

.details {
  display: grid;
  grid-template-columns: max-content minmax(0, 1fr);
  align-items: baseline;
  gap: 0.5rem 1rem;
  padding: 1rem 0;
  border-block: 1px solid var(--border);
}
.details ul { padding-inline-start: 1rem; }
.card > ul:not(.providers, .app-list) { padding-inline-start: 1.25rem; }
.actions { display: flex; gap: 0.5rem; }
.actions > button { flex: 1 1 0; min-inline-size: 0; }
.consent-option {
  display: flex;
  align-items: center;
  gap: 0.75rem;
  min-block-size: var(--control-height);
  padding: 0.5rem 0.75rem;
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  cursor: pointer;
}
.consent-option:hover { background: var(--accent); }
.consent-option input { flex: none; inline-size: 1rem; block-size: 1rem; margin: 0; accent-color: var(--primary); }
.consent-permissions {
  display: grid;
  gap: 0.75rem;
  min-inline-size: 0;
  margin: 0;
  padding: 0;
  border: 0;
}
.consent-permissions legend { padding: 0; font-size: 0.75rem; font-weight: 500; line-height: 1.4; }
.app-list { display: grid; gap: 1rem; }
.app-list ul { padding-inline-start: 1rem; }
.app-list button { justify-self: start; }

@media (max-width: 30rem) {
  .card { padding: 1rem; }
  input:not([type='checkbox'], [type='hidden']), select { font-size: 1rem; }
}
/* Mouse screens get 40px sign-in tiles; any touch pointer keeps the 44px touch target. */
@media (pointer: fine) {
  [data-page='sign-in'] .card { --control-height: 2.5rem; }
}
@media (any-pointer: coarse) {
  :root, [data-page='sign-in'] .card { --control-height: var(--control-size-touch); }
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
