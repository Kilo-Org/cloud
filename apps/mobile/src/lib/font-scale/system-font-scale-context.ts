import { createContext, useContext } from 'react';

/**
 * The live system font scale, or `null` outside the provider.
 *
 * The context lives in its own module so a component that only reads the value
 * — the shared `Text` and `Input` — does not pull the Expo runtime in with it.
 */
export const SystemFontScaleContext = createContext<number | null>(null);

export function useSystemFontScale(): number | null {
  return useContext(SystemFontScaleContext);
}

/**
 * The scale the provider resolved for layout decisions: the live value, or
 * React Native's window value where the build has no live module (iOS). The
 * provider reads both once for the whole tree, so a row decides its shape from
 * context alone. `null` outside the provider, which reads as the default scale.
 */
export const LayoutFontScaleContext = createContext<number | null>(null);

/**
 * The system font scale for anything that sizes itself from it.
 *
 * Reads the provider's resolved layout value, then the live value, and falls
 * back to the default scale outside the provider. The provider owns the single
 * window-dimensions subscription for the whole tree.
 */
export function useLiveFontScale(): number {
  const layoutScale = useContext(LayoutFontScaleContext);
  const liveScale = useSystemFontScale();
  return layoutScale ?? liveScale ?? 1;
}

/**
 * The system font scale at and above which the shell lays text out for a large
 * font instead of truncating it: a settings row stacks its tile above its text,
 * a row title and a header title may take a second line, a key/value row puts
 * its value under its label, and a header's inline cluster (the account picker)
 * takes its own row under the title. Android's two largest font sizes (1.8 and
 * 2.0) reach it.
 */
export const LARGE_FONT_SCALE = 1.8;

/** Whether the system font scale has reached {@link LARGE_FONT_SCALE}. */
export function useIsLargeFontScale(): boolean {
  return (useContext(LayoutFontScaleContext) ?? 1) >= LARGE_FONT_SCALE;
}
