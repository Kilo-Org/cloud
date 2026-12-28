import { type ThemeColors } from '@/lib/hooks/use-theme-colors';
import {
  compositeOver,
  type TokenScheme,
  tokenSchemeForSurface,
} from '@/lib/pr-review/diff/syntax-colors';

export type MarkdownVariant = 'assistant' | 'user';

export type MarkdownPalette = {
  textColor: string;
  mutedTextColor: string;
  codeBackground: string;
  /** The same card as `codeBackground`, composited onto what lies beneath it:
   * opaque, so a code fence can paint it and its brightness can pick token colors. */
  codeSurface: string;
  /** The opaque page a diagram paints: the app background composited onto the
   * card in both variants, so a diagram follows the app scheme instead of the
   * chat bubble it sits in, and its brightness picks the diagram theme. */
  diagramSurface: string;
  borderColor: string;
  codeTokenScheme?: TokenScheme;
};

// Derive a translucent variant of a theme token so we can tint dividers and
// inline-code backgrounds without introducing new palette entries. Theme
// tokens today are authored as `#RRGGBB` hex strings (see
// `use-theme-colors.ts`); we also keep `hsl(...)` support for forward-compat.
function withAlpha(color: string, alpha: number): string {
  const hslMatch = /^hsl\(\s*([^)]+)\)$/i.exec(color);
  if (hslMatch) {
    return `hsla(${hslMatch[1]}, ${alpha})`;
  }
  const hexMatch = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(color);
  if (hexMatch) {
    const [, rHex, gHex, bHex] = hexMatch;
    const r = Number.parseInt(rHex ?? '', 16);
    const g = Number.parseInt(gHex ?? '', 16);
    const b = Number.parseInt(bHex ?? '', 16);
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  }
  return color;
}

/**
 * The opaque page a diagram paints: the app background composited onto the
 * card. Shared by the markdown palette and the Mermaid pie theme so their
 * surfaces cannot drift apart.
 */
export function diagramSurfaceFor(colors: Pick<ThemeColors, 'background' | 'card'>): string {
  return compositeOver(colors.background, colors.card);
}

export function getPalette(variant: MarkdownVariant, colors: ThemeColors): MarkdownPalette {
  // A diagram paints the app's page color instead of whatever bubble it sits
  // in, so its theme follows the app scheme in both variants and its nodes keep
  // the contrast the theme draws them against. The page is the same one the app
  // itself paints (`background` over `card`), which is also near the page color
  // each Mermaid theme is drawn on, so node fills, edges and labels stay legible
  // in both schemes. Compositing keeps it paintable if a token ever becomes
  // translucent.
  const diagramSurface = diagramSurfaceFor(colors);
  if (variant === 'user') {
    // Agent chat user bubbles sit on accent-soft (lime); use ink-on-lime.
    const ink = colors.accentSoftForeground;
    const codeBackground = withAlpha(ink, 0.1);
    const codeSurface = compositeOver(codeBackground, colors.accentSoft);
    return {
      textColor: ink,
      mutedTextColor: withAlpha(ink, 0.7),
      codeBackground,
      codeSurface,
      diagramSurface,
      borderColor: withAlpha(ink, 0.2),
      codeTokenScheme: tokenSchemeForSurface(codeSurface),
    };
  }
  // `muted` is authored opaque (`#F0EEE6` light, `#1F1F24` dark), but a code
  // fence paints this color directly, so keep the surface opaque even if the
  // token ever becomes translucent.
  const codeSurface = compositeOver(colors.muted, colors.card);
  return {
    textColor: colors.foreground,
    mutedTextColor: colors.mutedForeground,
    codeBackground: colors.muted,
    codeSurface,
    diagramSurface,
    borderColor: colors.border,
    codeTokenScheme: tokenSchemeForSurface(codeSurface),
  };
}

export function getMarkdownHeadingStyles(palette: MarkdownPalette, compact = false) {
  const { textColor } = palette;
  const weight = compact ? ('600' as const) : ('700' as const);
  const size = (value: number) => (compact ? Math.min(value, 16) : value);
  return {
    h1: {
      color: textColor,
      fontSize: size(22),
      fontWeight: weight,
      marginTop: 8,
      marginBottom: 4,
    },
    h2: {
      color: textColor,
      fontSize: size(20),
      fontWeight: weight,
      marginTop: 8,
      marginBottom: 4,
    },
    h3: {
      color: textColor,
      fontSize: size(18),
      fontWeight: weight,
      marginTop: 6,
      marginBottom: 4,
    },
    h4: {
      color: textColor,
      fontSize: size(16),
      fontWeight: weight,
      marginTop: 6,
      marginBottom: 4,
    },
    h5: {
      color: textColor,
      fontSize: size(15),
      fontWeight: weight,
      marginTop: 4,
      marginBottom: 2,
    },
    h6: {
      color: textColor,
      fontSize: size(14),
      fontWeight: weight,
      marginTop: 4,
      marginBottom: 2,
    },
  };
}

export function getMarkdownHtmlTagStyles(palette: MarkdownPalette) {
  const { textColor, borderColor } = palette;
  // Spell the quote's start edge as the physical left edge. React Native
  // mirrors physical left/right padding, margin, and borders under RTL
  // (`doLeftAndRightSwapInRTL` defaults to true), so this rule lands on the
  // right edge of an RTL layout. Choosing the physical side from `isRTL` here
  // would double-mirror it back to the left. (`@native-html/css-processor` 2,
  // under `@native-html/render`, also accepts the logical `borderStart*` and
  // `paddingStart` properties its 1.x release dropped; the physical spelling
  // stays because it already mirrors.)
  const blockquoteStart = {
    borderLeftWidth: 3,
    borderLeftColor: borderColor,
    paddingLeft: 12,
  };
  return {
    a: { color: textColor, fontStyle: 'normal' as const, textDecorationLine: 'underline' as const },
    blockquote: {
      ...blockquoteStart,
      marginVertical: 4,
    },
    p: { marginVertical: 2, paddingVertical: 0 },
    strong: { color: textColor, fontWeight: '700' as const },
  };
}
