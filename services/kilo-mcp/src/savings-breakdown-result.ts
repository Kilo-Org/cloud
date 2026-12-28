import { z } from 'zod';
import { JsonRpcFailure } from './types';

export const SAVINGS_BREAKDOWN_PATH = 'autoRoutingAnalytics.getSavingsBreakdown';

const standardModes = new Set([
  'code',
  'plan',
  'debug',
  'orchestrator',
  'ask',
  'build',
  'architect',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Mark member-supplied mode text before measuring either result. IDs follow this response's ranking. */
export function labelSavingsModes(input: unknown, data: unknown): unknown {
  if (
    !isRecord(input) ||
    input.splitBy !== 'mode' ||
    !isRecord(data) ||
    !Array.isArray(data.groups)
  ) {
    return data;
  }

  let nextId = 1;
  const groups = data.groups.map((group: unknown) => {
    if (!isRecord(group) || typeof group.label !== 'string') return group;
    if (group.label === 'unknown' || standardModes.has(group.label)) return group;
    return { ...group, label: `custom-${nextId++}`, untrustedModeLabel: group.label };
  });
  return { ...data, groups };
}

// Only the series are replaced. Preserve the other fields supplied by the web router.
const series = z.looseObject({
  cells: z.array(z.object({ savingsMicrodollars: z.number().nullable() })),
});
const breakdown = z.looseObject({
  days: z.array(z.unknown()),
  groups: z.array(series),
  totals: series,
});

function windowSummary({ cells, ...figures }: z.infer<typeof series>) {
  let windowSavingsMicrodollars: number | null = null;
  for (const { savingsMicrodollars } of cells) {
    if (savingsMicrodollars !== null) {
      windowSavingsMicrodollars = (windowSavingsMicrodollars ?? 0) + savingsMicrodollars;
    }
  }
  return { ...figures, windowSavingsMicrodollars };
}

/** Replace an oversized breakdown with complete JSON. Unrelated response shapes use the usual cap. */
export function summarizeSavingsBreakdown(data: unknown, maxBytes: number) {
  const parsed = breakdown.safeParse(data);
  if (!parsed.success) return null;

  const { days: _, groups, totals, ...rest } = parsed.data;
  const text = JSON.stringify({
    ...rest,
    groups: groups.map(windowSummary),
    totals: windowSummary(totals),
    shorterWindowHint: `The daily series (days, totals.cells and groups[].cells) was left out to keep this result within the ${maxBytes}-byte MCP tool-result limit. Request a shorter window (fewer days between startDate and endDate) to receive it.`,
  });
  if (new TextEncoder().encode(text).byteLength <= maxBytes) return { text, truncated: false };

  throw new JsonRpcFailure(
    -32000,
    'The savings breakdown is too large for one MCP result even without the daily series. Lower "limit" or narrow the filters.',
    { path: SAVINGS_BREAKDOWN_PATH, maxResultBytes: maxBytes }
  );
}
