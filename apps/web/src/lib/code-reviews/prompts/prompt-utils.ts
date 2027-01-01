/**
 * Prompt utilities for code review agent
 */

/**
 * Sanitizes user input by escaping special characters
 * Prevents injection attacks in prompts
 */
export function sanitizeUserInput(input: string): string {
  return input
    .replace(/[`${}]/g, '') // Remove template literal characters
    .replace(/[\r\n]+/g, ' ') // Replace newlines with spaces
    .trim();
}

const MARKER_SEPARATOR_CHARS = '[\\s\\p{Cc}\\p{Cf}]';

/**
 * Builds a pattern matching prompt delimiter lines for `label`. Internal
 * whitespace, control, and format separators in the label match any run of
 * separator characters, so a forged delimiter cannot evade the check by using
 * a different separator or repeated separators.
 */
export function buildMarkerPattern(
  label: string,
  options: { toEndOfLine?: boolean } = {}
): RegExp | null {
  const tokens = label
    .split(/[\s\p{Cc}\p{Cf}]+/u)
    .filter(Boolean)
    .map(escapeRegExp);
  if (tokens.length === 0) return null;

  const labelPattern = tokens.join(`${MARKER_SEPARATOR_CHARS}+`);
  const tail = options.toEndOfLine ? '[^\\n\\r\\u0085\\u2028\\u2029]*' : '';
  return new RegExp(
    `=+${MARKER_SEPARATOR_CHARS}*(?:BEGIN|END)${MARKER_SEPARATOR_CHARS}+${labelPattern}${tail}`,
    'giu'
  );
}

/**
 * Neutralizes any line in untrusted text that imitates a prompt delimiter for
 * the given marker label, so it cannot forge or close the marker block early.
 */
export function neutralizeMarkerLines(text: string, label: string): string {
  const pattern = buildMarkerPattern(label, { toEndOfLine: true });
  if (!pattern) return text;
  return text.replace(pattern, '[removed marker-like line]');
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
