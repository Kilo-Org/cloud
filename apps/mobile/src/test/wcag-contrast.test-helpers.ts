import { relativeLuminance } from '@/lib/pr-review/diff/syntax-colors';

/** WCAG 2.x relative luminance of a parseable hex color, throwing when it cannot be parsed. */
export function requiredLuminance(hex: string): number {
  const value = relativeLuminance(hex);
  if (value === null) {
    throw new Error(`requiredLuminance needs a parseable hex color: ${hex}`);
  }
  return value;
}

/** WCAG 2.x contrast ratio of two parseable hex colors. */
export function contrastRatio(foreground: string, background: string): number {
  const foregroundLuminance = relativeLuminance(foreground);
  const backgroundLuminance = relativeLuminance(background);
  if (foregroundLuminance === null || backgroundLuminance === null) {
    throw new Error(`contrastRatio needs two parseable hex colors: ${foreground}, ${background}`);
  }
  const lighter = Math.max(foregroundLuminance, backgroundLuminance);
  const darker = Math.min(foregroundLuminance, backgroundLuminance);
  return (lighter + 0.05) / (darker + 0.05);
}
