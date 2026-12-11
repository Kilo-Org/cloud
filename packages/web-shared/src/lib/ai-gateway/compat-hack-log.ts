import { warnExceptInTest } from '@kilocode/web-shared/lib/utils.server';

/**
 * Logs that the gateway silently changed a request, response or route to work around a provider,
 * model or client quirk. These run on every LLM request, so each hack logs at most
 * `MAX_LOGS_PER_WINDOW` lines per `WINDOW_MS` and process; the next line after a full window reports
 * how many were suppressed.
 *
 * Details must be identifiers only (model ids, provider names, field names, counts), never request
 * or response content.
 */

const WINDOW_MS = 60_000;
const MAX_LOGS_PER_WINDOW = 5;
const MAX_STRING_LENGTH = 200;
const MAX_LIST_LENGTH = 20;

type CompatHackDetailValue = string | number | boolean | null | undefined | readonly string[];
export type CompatHackDetails = Readonly<Record<string, CompatHackDetailValue>>;

type HackWindow = { startedAt: number; logged: number; suppressed: number };

type CompatHackReporterOptions = {
  now?: () => number;
  log?: (message: string, details: Record<string, unknown>) => void;
  windowMs?: number;
  maxLogsPerWindow?: number;
};

function boundString(value: string): string {
  return value.length > MAX_STRING_LENGTH ? `${value.slice(0, MAX_STRING_LENGTH)}…` : value;
}

function boundDetails(details: CompatHackDetails): Record<string, unknown> {
  const bounded: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(details)) {
    if (value === undefined) continue;
    if (typeof value === 'string') {
      bounded[key] = boundString(value);
    } else if (Array.isArray(value)) {
      const list = value as readonly string[];
      bounded[key] = list.slice(0, MAX_LIST_LENGTH).map(boundString);
      if (list.length > MAX_LIST_LENGTH) bounded[`${key}Total`] = list.length;
    } else {
      bounded[key] = value;
    }
  }
  return bounded;
}

export function createCompatHackReporter(options: CompatHackReporterOptions = {}) {
  const now = options.now ?? Date.now;
  const log = options.log ?? warnExceptInTest;
  const windowMs = options.windowMs ?? WINDOW_MS;
  const maxLogsPerWindow = options.maxLogsPerWindow ?? MAX_LOGS_PER_WINDOW;
  // Keyed by hack name, which is always a code constant, so the map stays bounded.
  const windows = new Map<string, HackWindow>();

  return function reportCompatHack(hack: string, details: CompatHackDetails = {}): void {
    const at = now();
    let window = windows.get(hack);
    let suppressedBefore = 0;
    if (!window || at - window.startedAt >= windowMs) {
      suppressedBefore = window?.suppressed ?? 0;
      window = { startedAt: at, logged: 0, suppressed: 0 };
      windows.set(hack, window);
    }
    if (window.logged >= maxLogsPerWindow) {
      window.suppressed += 1;
      return;
    }
    window.logged += 1;
    log(`[compat-hack] ${hack}`, {
      hack,
      ...boundDetails(details),
      ...(suppressedBefore > 0 ? { suppressedInPreviousWindow: suppressedBefore } : {}),
    });
  };
}

export const reportCompatHack = createCompatHackReporter();
