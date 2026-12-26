import {
  addUsage,
  isZeroUsage,
  type ModelUsage,
  parseUsage,
  subtractUsage,
  zeroUsage,
} from '@kilocode/harness-sdk';
import { z } from 'zod';

import { chatTargetKind } from './backend-target';

/**
 * What a chat has used, per model it was answered by.
 *
 * The SDK counts what one session used, in memory, from zero each time the
 * session opens — and a chat is a different session after every model switch.
 * So the app keeps the chat's own count beside the chat, and adds to it what
 * each session reports. It is kept per model because a price is per model.
 */
export type ChatUsage = Readonly<Record<string, ModelUsage>>;

/** The column holds one entry per model, and nothing else is a column this reader knows. */
const storedColumnSchema = z.record(z.string(), z.unknown());

export function parseChatUsage(stored: string | null): ChatUsage {
  if (stored === null) {
    return {};
  }
  try {
    const column = storedColumnSchema.safeParse(JSON.parse(stored));
    if (!column.success) {
      return {};
    }
    const entries: [string, ModelUsage][] = [];
    for (const [model, value] of Object.entries(column.data)) {
      const entry = parseUsage(value);
      if (entry !== undefined) {
        entries.push([model, entry]);
      }
    }
    return Object.fromEntries(entries);
  } catch {
    return {};
  }
}

/**
 * What a session used since it was last read: its total now, less the total
 * already counted. The SDK's total includes the summary calls a full window
 * makes, which no answer stream reports, so a count read this way misses none.
 */
export function usageSince(now: ModelUsage, counted: ModelUsage): ModelUsage {
  return subtractUsage(now, counted);
}

export function countUsage(usage: ChatUsage, model: string, part: ModelUsage) {
  return { ...usage, [model]: addUsage(usage[model] ?? zeroUsage, part) } satisfies ChatUsage;
}

export function countSessionUsage({
  usage,
  requested,
  totals,
  counted,
}: {
  usage: ChatUsage;
  requested: string;
  totals: ReadonlyMap<string, ModelUsage>;
  counted: ReadonlyMap<string, ModelUsage>;
}): ChatUsage {
  let next = usage;
  for (const [served, total] of totals) {
    const spent = usageSince(total, counted.get(served) ?? zeroUsage);
    if (!counted.has(served) || !isZeroUsage(spent)) {
      const kind = chatTargetKind(requested);
      let model = requested;
      if (kind === 'kilo') {
        model = served;
      } else if (kind === 'custom' && served !== requested) {
        model = requested.slice(0, requested.lastIndexOf(':') + 1) + encodeURIComponent(served);
      }
      next = countUsage(next, model, spent);
    }
  }
  return next;
}

export function totalUsage(usage: ChatUsage): ModelUsage {
  let total = zeroUsage;
  for (const used of Object.values(usage)) {
    total = addUsage(total, used);
  }
  return total;
}
