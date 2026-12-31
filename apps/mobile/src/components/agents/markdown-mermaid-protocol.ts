/**
 * The postMessage and render-state contract shared by the generated Mermaid
 * host page and its React Native wrapper. This module is runtime-neutral and
 * imports nothing so both the inline page script and the mobile bundle can use
 * it. Its `markdown-mermaid*` filename keeps it inside the Mermaid host CI path
 * filter without a separate policy entry.
 */
export const DIAGRAM_MESSAGE_KIND = {
  HEIGHT: 'height',
  ERROR: 'error',
} as const;

export const RENDER_STATE_KEY = {
  SOURCE: 'source',
  DARK: 'dark',
  BACKGROUND: 'background',
  THEME_VARIABLES: 'themeVariables',
} as const;
