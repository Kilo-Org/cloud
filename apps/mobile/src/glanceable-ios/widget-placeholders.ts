/**
 * Canonical placeholder tokens for the stringified `'widget'` layouts.
 *
 * The widget transform stringifies each layout and re-evaluates its source in
 * a separate process, so layouts must repeat these tokens as inline literals
 * rather than importing them. The app-side replacement helpers read the tokens
 * from here, and `layout-copy.test.ts` / `widget-logo.test.ts` verify every
 * layout listed in `GLANCEABLE_LAYOUTS` carries its required literals.
 */
export const COPY_PLACEHOLDER = '__KILO_GLANCEABLE_COPY__';
export const LOGO_PLACEHOLDER = '__KILO_WIDGET_LOGO_URI__';
export const GLYPH_PLACEHOLDER = '__KILO_WIDGET_GLYPH_URI__';

export type GlanceablePlaceholderToken = 'copy' | 'logo' | 'glyph';

export const GLANCEABLE_PLACEHOLDER_TOKENS = {
  copy: COPY_PLACEHOLDER,
  logo: LOGO_PLACEHOLDER,
  glyph: GLYPH_PLACEHOLDER,
} as const satisfies Record<GlanceablePlaceholderToken, string>;

export const GLANCEABLE_LAYOUTS: readonly {
  file: string;
  tokens: readonly GlanceablePlaceholderToken[];
}[] = [
  { file: 'active-agents-live-activity.tsx', tokens: ['copy', 'logo'] },
  { file: 'active-agents-widget.tsx', tokens: ['copy', 'logo', 'glyph'] },
  { file: 'session-live-activity.tsx', tokens: ['copy', 'logo'] },
];
