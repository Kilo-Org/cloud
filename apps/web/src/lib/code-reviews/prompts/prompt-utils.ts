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

/**
 * Neutralizes any line in untrusted text that imitates a prompt delimiter for
 * the given marker label, so it cannot forge or close the marker block early.
 */
export function neutralizeMarkerLines(text: string, label: string): string {
  const pattern = new RegExp(
    `=+\\s*(?:BEGIN|END)\\s+${escapeRegExp(label)}[^\\n\\u0085\\u2028\\u2029]*`,
    'gi'
  );
  return text.replace(pattern, '[removed marker-like line]');
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
