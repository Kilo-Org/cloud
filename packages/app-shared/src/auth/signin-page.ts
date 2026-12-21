/**
 * Runtime-neutral pieces shared by the UTS sign-in pages and the web UTS fallback pages:
 * the Kilo brand mark, HTML escaping, and the base dark card stylesheet.
 */

/** The canonical Kilo brand mark; its SVG path matches `apps/web/src/components/KiloLogo.tsx`. */
export const KILO_BRAND = `<div class="brand">
<svg aria-hidden="true" focusable="false" width="36" height="36" viewBox="0 0 100 100">
<path fill="currentColor" d="M0,0v100h100V0H0ZM92.5925926,92.5925926H7.4074074V7.4074074h85.1851852v85.1851852ZM61.1111044,71.9096084h9.2592593v7.4074074h-11.6402116l-5.026455-5.026455v-11.6402116h7.4074074v9.2592593ZM77.7777711,71.9096084h-7.4074074v-9.2592593h-9.2592593v-7.4074074h11.6402116l5.026455,5.026455v11.6402116ZM46.2962963,61.1114207h-7.4074074v-7.4074074h7.4074074v7.4074074ZM22.2222222,53.7040133h7.4074074v16.6666667h16.6666667v7.4074074h-19.047619l-5.026455-5.026455v-19.047619ZM77.7777711,38.8888889v7.4074074h-24.0740741v-7.4074074h8.2781918v-9.2592593h-8.2781918v-7.4074074h10.6591442l5.026455,5.026455v11.6402116h8.3884749ZM29.6296296,30.5555556h9.2592593l7.4074074,7.4074074v8.3333333h-7.4074074v-8.3333333h-9.2592593v8.3333333h-7.4074074v-24.0740741h7.4074074v8.3333333ZM46.2962963,30.5555556h-7.4074074v-8.3333333h7.4074074v8.3333333Z"/>
</svg>
<span>Kilo</span>
</div>`;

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

export const SIGNIN_BASE_CSS = `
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
.card > :not(:first-child, [hidden], #status:empty), noscript p { margin-block-start: 1rem; }
.card noscript { margin: 0; }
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
/* A disabled primary is no longer the primary action: a secondary fill and a muted label,
   rather than the brand fill at half opacity. Outline and link controls keep the dimmed
   treatment, so a disabled Deny still reads as the outline button it was. */
button:disabled:not(.button-outline, .account button, .app-list button) {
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
/* A notice's own paragraphs keep the notice's color on the dark card; its <strong> keeps the
   foreground emphasis. The card's spacing rule skips [hidden], so a hidden notice adds none. */
.notice > p { color: inherit; }
.actions { display: flex; gap: 0.5rem; }
@media (any-pointer: coarse) {
  :root { --control-height: var(--control-size-touch); }
}
@media (max-width: 30rem) {
  .card { padding: 1rem; }
}
`;
