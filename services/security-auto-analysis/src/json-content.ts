export function extractJsonContent(content: string | null | undefined): string | null {
  const trimmed = content?.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) return trimmed;

  const fencedJson = trimmed.match(/^```(?:json)?\s*\n?([\s\S]*?)\n?```$/i);
  return fencedJson?.[1]?.trim() || null;
}
