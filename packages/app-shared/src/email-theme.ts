/**
 * The code part of Kilo's transactional email design, shared by Web's templates
 * (`packages/web-shared/src/emails`, rendered by `renderTemplate`) and the UTS
 * Worker's emails. The light palette sits inline on each element (the design
 * table in `packages/web-shared/src/emails/AGENTS.md`); each inline color
 * carries a `kc-*` class that the dark palette below overrides.
 */

export function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

// Transactional emails carry a light-mode design system with inline colors, so
// clients that transform colors for dark mode would end up with unreadable
// text. Declaring both schemes here plus a matching dark palette lets clients
// that honor prefers-color-scheme render our own dark theme instead.
export const EMAIL_DARK_MODE_STYLES = `<meta name="color-scheme" content="light dark" />
<meta name="supported-color-schemes" content="light dark" />
<style>
  :root { color-scheme: light dark; supported-color-schemes: light dark; }
  @media (prefers-color-scheme: dark) {
    .kc-page { background-color: #121212 !important; }
    .kc-strong { color: #f2f2f2 !important; }
    .kc-text { color: #e0e0e0 !important; }
    .kc-muted { color: #b3b3b3 !important; }
    .kc-faint { color: #7a7a7a !important; }
    .kc-box { background-color: #1e1e1e !important; border-color: #333333 !important; }
    .kc-divider { border-top-color: #333333 !important; }
    .kc-btn { background-color: #f2f2f2 !important; color: #121212 !important; }
  }
</style>
`;
