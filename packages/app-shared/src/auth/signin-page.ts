/**
 * Runtime-neutral pieces shared by the UTS sign-in pages and the web UTS fallback pages:
 * the Kilo brand mark, HTML escaping, and the base dark card stylesheet.
 */

/** The canonical Kilo brand mark; its SVG path matches `apps/web/src/components/KiloLogo.tsx`. */
export const KILO_BRAND = `<div class="brand">
<svg aria-hidden="true" focusable="false" width="28" height="28" viewBox="0 0 100 100">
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
  --surface-inset: #101010;
  --background: #151515;
  --foreground: #fafafa;
  --card: #202020;
  --muted-foreground: #a3a3a3;
  --subtle-foreground: #7a7a7a;
  --secondary: #2c2c2c;
  --accent: #353535;
  --border: #ffffff1a;
  --border-subtle: #ffffff10;
  --border-strong: #ffffff2e;
  /* Standalone fields need a 3:1 boundary against the card even without focus. */
  --input: #ffffff66;
  --input-hover: #ffffff80;
  --input-background: #121212;
  --primary: #ffdd00;
  --primary-foreground: #1f1f1f;
  --primary-hover: #edcd00;
  --primary-ring: #ffdd0045;
  --link: #60a5fa;
  --link-hover: #93c5fd;
  --success: #86efac;
  --success-icon: #4ade80;
  --success-surface: #22c55e14;
  --success-border: #22c55e38;
  --warning: #fdd94a;
  --warning-icon: #fbc51c;
  --warning-surface: #f0a90014;
  --warning-border: #f0a90038;
  --destructive: #ef4444;
  --destructive-hover: #dc2626;
  --error: #fca5a5;
  --error-icon: #f87171;
  --error-surface: #ef444414;
  --error-border: #ef444438;
  --info: #93c5fd;
  --info-icon: #60a5fa;
  --info-surface: #3b82f614;
  --info-border: #3b82f638;
  --radius-sm: 6px;
  --radius-md: 8px;
  --radius-lg: 10px;
  --radius-xl: 14px;
  --control-height: 2.5rem;
  --control-size-touch: 2.75rem;
  --font-sans: Inter, -apple-system, BlinkMacSystemFont, 'Segoe UI', ui-sans-serif, system-ui, sans-serif;
  --font-mono: 'JetBrains Mono', 'Roboto Mono', ui-monospace, SFMono-Regular, Menlo, monospace;
  font-family: var(--font-sans);
  line-height: 1.5;
  background: var(--background);
  color: var(--foreground);
  -webkit-font-smoothing: antialiased;
}
*, *::before, *::after { box-sizing: border-box; }
[hidden] { display: none !important; }
.sr-only {
  position: absolute;
  inline-size: 1px;
  block-size: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}
body {
  display: grid;
  place-items: center;
  min-block-size: 100vh;
  min-block-size: 100svh;
  margin: 0;
  padding: 2rem 1rem;
  font-size: 0.875rem;
  overflow-wrap: anywhere;
  background:
    radial-gradient(640px 320px at 50% 0%, #ffffff06, transparent 70%),
    var(--background);
}
.auth-shell { inline-size: min(100%, 28rem); min-inline-size: 0; }
.brand {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 0.625rem;
  margin-block-end: 1.25rem;
  color: var(--foreground);
  font: 700 1.125rem/1 var(--font-mono);
  letter-spacing: -0.02em;
}
.card {
  display: grid;
  gap: 1.125rem;
  padding: 1.75rem;
  border: 1px solid var(--border);
  border-radius: var(--radius-xl);
  background: var(--card);
  box-shadow: 0 1px 0 0 #ffffff0a inset, 0 24px 48px -24px #00000099;
}
:is(h1, h2, p, ul, dl, dd, fieldset) { margin: 0; }
h1 { font-size: 1.375rem; font-weight: 600; line-height: 1.25; letter-spacing: -0.02em; color: var(--foreground); }
p, dt { color: var(--muted-foreground); }
strong { color: var(--foreground); font-weight: 600; }
code { font-family: var(--font-mono); font-size: 0.8125rem; color: var(--foreground); }
.card noscript { margin: 0; }
.card form { display: grid; gap: 0.75rem; }
.card-header { display: grid; gap: 0.375rem; }
.card-header-row { display: flex; align-items: center; gap: 0.75rem; }
.header-icon {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  inline-size: 2.25rem;
  block-size: 2.25rem;
  border-radius: var(--radius-lg);
  border: 1px solid var(--border);
  background: var(--surface-inset);
  color: var(--foreground);
}
.header-icon.tone-brand { border-color: #ffdd0038; background: #ffdd0014; color: var(--primary); }
.header-icon.tone-success { border-color: var(--success-border); background: var(--success-surface); color: var(--success-icon); }
.header-icon.tone-warning { border-color: var(--warning-border); background: var(--warning-surface); color: var(--warning-icon); }
.header-icon.tone-error { border-color: var(--error-border); background: var(--error-surface); color: var(--error-icon); }
.header-icon.tone-info { border-color: var(--info-border); background: var(--info-surface); color: var(--info-icon); }
.eyebrow {
  font-family: var(--font-mono);
  font-size: 0.6875rem;
  font-weight: 500;
  line-height: 1.2;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--subtle-foreground);
}
.eyebrow.tone-warning { color: var(--warning); }
.eyebrow.tone-error { color: var(--error); }
.eyebrow.tone-info { color: var(--info); }
.lead { font-size: 0.875rem; line-height: 1.5; color: var(--muted-foreground); }
.stack, .stack-sm { display: grid; gap: 0.75rem; }
.stack-sm { gap: 0.5rem; }
button, .button {
  position: relative;
  overflow: visible;
  display: inline-flex;
  justify-content: center;
  align-items: center;
  gap: 0.5rem;
  inline-size: 100%;
  min-block-size: var(--control-height);
  padding: 0.5rem 1rem;
  border: 1px solid transparent;
  border-radius: var(--radius-md);
  background: var(--primary);
  color: var(--primary-foreground);
  font: 600 0.875rem/1.3 var(--font-sans);
  letter-spacing: -0.005em;
  text-align: center;
  text-decoration: none;
  cursor: pointer;
  transition: background-color 140ms ease, border-color 140ms ease, color 140ms ease, opacity 140ms ease;
}
:is(button, .button):hover:not(:disabled) { background: var(--primary-hover); color: var(--primary-foreground); }
button:disabled { opacity: 0.48; cursor: not-allowed; }
/* A disabled primary is no longer the primary action: a secondary fill and a muted label,
   rather than the brand fill at half opacity. Outline and link controls keep the dimmed
   treatment, so a disabled Deny still reads as the outline button it was. */
button:disabled:not(.button-outline, .button-ghost, .button-danger-outline, .account button, .app-list button, .is-busy, [aria-busy='true']) {
  opacity: 1;
  border-color: var(--border);
  background: var(--secondary);
  color: var(--subtle-foreground);
}
button.is-busy, button[aria-busy='true'] {
  opacity: 1;
  cursor: progress;
  border-color: #ffdd0040;
  background: #2b291e;
  color: var(--foreground);
}
.button-outline.is-busy, .button-outline[aria-busy='true'] {
  border-color: var(--border-strong);
  background: var(--secondary);
  color: var(--foreground);
}
.spinner {
  flex: none;
  display: inline-block;
  inline-size: 1rem;
  block-size: 1rem;
  border: 2px solid #ffdd0045;
  border-top-color: var(--primary);
  border-radius: 999px;
  animation: uts-spin 0.75s linear infinite;
}
@keyframes uts-spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) {
  .spinner { animation: uts-pulse 1.4s ease-in-out infinite; }
  @keyframes uts-pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.35; } }
  *, *::before, *::after { transition-duration: 0.01ms !important; }
}
.button-outline {
  border-color: var(--border-strong);
  background: #ffffff05;
  color: var(--foreground);
  font-weight: 500;
}
.button-outline:hover:not(:disabled) { border-color: #ffffff44; background: var(--accent); color: var(--foreground); }
.button-ghost {
  border-color: transparent;
  background: transparent;
  color: var(--muted-foreground);
  font-weight: 500;
}
.button-ghost:hover:not(:disabled) { background: #ffffff0d; color: var(--foreground); }
.button-destructive { background: var(--destructive); color: #ffffff; }
.button-destructive:hover:not(:disabled) { background: var(--destructive-hover); color: #ffffff; }
.button-danger-outline {
  border-color: var(--border-strong);
  background: transparent;
  color: var(--foreground);
  font-weight: 500;
}
.button-danger-outline:hover:not(:disabled) { border-color: var(--error-border); background: var(--error-surface); color: var(--error); }
.button-compact { inline-size: auto; min-block-size: 2rem; padding: 0.25rem 0.625rem; font-size: 0.75rem; }
a { color: var(--link); text-underline-offset: 0.2em; }
a:hover { color: var(--link-hover); }
.card-footer-link { display: flex; justify-content: center; }
.back-link {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 0.375rem;
  min-inline-size: var(--control-size-touch);
  min-block-size: 2.25rem;
  padding: 0.25rem 0.625rem;
  border-radius: var(--radius-sm);
  color: var(--muted-foreground);
  font-size: 0.8125rem;
  font-weight: 500;
  text-decoration: none;
}
.back-link:hover { background: #ffffff0a; color: var(--foreground); }
:is(a, button, input, select, summary):focus-visible {
  outline: 2px solid var(--primary);
  outline-offset: 2px;
}
.notice {
  padding: 0.75rem 0.875rem;
  border: 1px solid var(--info-border);
  border-radius: var(--radius-lg);
  background: var(--info-surface);
  color: #dbeafe;
  font-size: 0.8125rem;
  line-height: 1.45;
}
.notice-warning { border-color: var(--warning-border); background: var(--warning-surface); color: #fde68a; }
.notice-error { border-color: var(--error-border); background: var(--error-surface); color: #fecaca; }
.notice-success { border-color: var(--success-border); background: var(--success-surface); color: #bbf7d0; }
/* A notice's own paragraphs keep the notice's color on the dark card; its <strong> keeps the
   foreground emphasis. The card's spacing rule skips [hidden], so a hidden notice adds none. */
.notice > p { color: inherit; }
.actions { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 0.625rem; }
.actions-stack { display: grid; gap: 0.5rem; }
@media (any-pointer: coarse) {
  :root { --control-height: var(--control-size-touch); }
  .back-link { min-block-size: var(--control-size-touch); }
}
@media (max-width: 30rem) {
  .card { padding: 1.25rem; }
}
@media (max-width: 24rem) {
  .actions { grid-template-columns: 1fr; }
}
`;
