/**
 * Strips the "Provider: " prefix from a human-readable model display name.
 *
 * - `"Anthropic: Claude Opus 4.6"` → `"Claude Opus 4.6"`
 * - `"OpenRouter: Auto Router"` → unchanged, since the router names are too generic without it
 * - `"GPT-4o"` (no colon) → `"GPT-4o"`
 */
export function formatShortModelDisplayName(name: string): string {
  if (name.startsWith('OpenRouter: ')) {
    return name;
  }
  const colonIndex = name.indexOf(': ');
  return colonIndex === -1 ? name : name.slice(colonIndex + 2);
}
