import { AsyncLocalStorage } from 'node:async_hooks';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';

/**
 * Logs that the gateway silently changed a request, response or route to work around a provider,
 * model or client quirk. Inside `withCompatHackScope`, which wraps each gateway request handler,
 * each hack logs at most one line per request, even when a failover reruns it. Callers report once
 * per invocation, so outside a scope each hack logs once per call.
 *
 * Details must be identifiers only (model ids, provider names, field names, counts), never request
 * or response content.
 */

const MAX_STRING_LENGTH = 200;
const MAX_LIST_LENGTH = 20;

type CompatHackDetailValue = string | number | boolean | null | undefined | readonly string[];
export type CompatHackDetails = Readonly<Record<string, CompatHackDetailValue>>;

type CompatHackReporterOptions = {
  log?: (message: string, details: Record<string, unknown>) => void;
};

function boundString(value: string): string {
  return value.length > MAX_STRING_LENGTH ? `${value.slice(0, MAX_STRING_LENGTH)}…` : value;
}

// Details can carry upstream or client values whose runtime type does not match their declared
// type, so anything other than a string, finite number, boolean or null is logged as its type.
function boundScalar(value: unknown): string | number | boolean | null {
  if (typeof value === 'string') return boundString(value);
  if (typeof value === 'number') return Number.isFinite(value) ? value : String(value);
  if (typeof value === 'boolean' || value === null) return value;
  return `<${typeof value}>`;
}

function boundDetails(details: CompatHackDetails): Record<string, unknown> {
  const bounded: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(details)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      const list: readonly unknown[] = value;
      bounded[key] = list.slice(0, MAX_LIST_LENGTH).map(boundScalar);
      if (list.length > MAX_LIST_LENGTH) bounded[`${key}Total`] = list.length;
    } else {
      bounded[key] = boundScalar(value);
    }
  }
  return bounded;
}

export function createCompatHackReporter(options: CompatHackReporterOptions = {}) {
  const log = options.log ?? logExceptInTest;
  const reportedInRequest = new AsyncLocalStorage<Set<string>>();

  function withCompatHackScope<T>(run: () => T): T {
    // A handler that delegates to another (benchmark inference to the LLM proxy) keeps one scope.
    if (reportedInRequest.getStore()) return run();
    return reportedInRequest.run(new Set(), run);
  }

  function reportCompatHack(hack: string, details: CompatHackDetails = {}): void {
    const reported = reportedInRequest.getStore();
    if (reported) {
      if (reported.has(hack)) return;
      reported.add(hack);
    }
    log(`[compat-hack] ${hack}`, { hack, ...boundDetails(details) });
  }

  return { reportCompatHack, withCompatHackScope };
}

export const { reportCompatHack, withCompatHackScope } = createCompatHackReporter();
