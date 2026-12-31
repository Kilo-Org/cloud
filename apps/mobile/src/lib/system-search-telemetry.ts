import { z } from 'zod';

import { SYSTEM_SEARCH_CONTRACT } from '../../modules/kilo-system-search/src/system-search-contract';
import { addTelemetryBreadcrumb, captureTelemetry } from '@/lib/telemetry/error-sink';

/**
 * The code both native modules reject with when the platform index does not
 * answer a call within its bound: CoreSpotlight on iOS, AppSearch on Android.
 * The index is unreachable for a while, mostly while the app is in the
 * background, so the call fails without any app defect.
 */
const SYSTEM_SEARCH_TIMEOUT_CODE = SYSTEM_SEARCH_CONTRACT.errors.timeout.code;

const SystemSearchTimeoutSchema = z.looseObject({ code: z.literal(SYSTEM_SEARCH_TIMEOUT_CODE) });

/**
 * The code the Android module rejects a consumed tap with when it could not
 * read the index to resolve the picked identifier. The tap is still in the
 * module's slot, so the same consume is what retries it.
 */
const SYSTEM_SEARCH_UNRESOLVED_CODE = SYSTEM_SEARCH_CONTRACT.errors.unresolved.code;

const SystemSearchUnresolvedSchema = z.looseObject({
  code: z.literal(SYSTEM_SEARCH_UNRESOLVED_CODE),
});

/**
 * Whether a rejected slot read reports a picked result that could not be
 * resolved yet, rather than a call that failed for another reason.
 */
export function isSystemSearchUnresolvedFailure(error: unknown): boolean {
  return SystemSearchUnresolvedSchema.safeParse(error).success;
}

type SystemSearchOperation = 'sync' | 'clear';

const CORE_SPOTLIGHT_UNAVAILABLE_PATTERN = /\bCSIndexErrorDomain\b[\s\S]*?-1000\b/;

const StringSchema = z.string();

/**
 * Whether a rejection is iOS CoreSpotlight refusing a background/transient
 * index call. The native layer rejects with the raw localized `NSError`, so
 * the domain and `-1000` are the only stable markers across OS languages;
 * the surrounding copy varies with the device locale. Walks `error` and its
 * `cause` chain to depth 4, matching the wrapped-rejection shape the timeout
 * path already handles.
 */
function isCoreSpotlightUnavailableError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 4; depth += 1) {
    const parsed = StringSchema.safeParse(current);
    if (parsed.success) {
      return CORE_SPOTLIGHT_UNAVAILABLE_PATTERN.test(parsed.data);
    }
    if (!(current instanceof Error)) {
      return false;
    }
    if (CORE_SPOTLIGHT_UNAVAILABLE_PATTERN.test(current.message)) {
      return true;
    }
    current = current.cause;
  }
  return false;
}

/**
 * One report per failed index call, tagged so the subsystem is filterable.
 *
 * A timeout is not reported: the native ledger advances only on success, so the
 * next sync re-plans the same delta and the next signed-out launch repeats the
 * clear. A CoreSpotlight `-1000` rejection gets the same recovery contract:
 * the ledger did not advance, so the next sync retries automatically, and
 * only a breadcrumb records it. Every other rejection is reported as-is,
 * under a stable fingerprint so a localized native message can never split
 * one failure into one issue per OS locale. Never log a document id or a
 * title.
 */
export function reportSystemSearchFailure(operation: SystemSearchOperation, error: unknown): void {
  if (SystemSearchTimeoutSchema.safeParse(error).success) {
    return;
  }
  if (isCoreSpotlightUnavailableError(error)) {
    addTelemetryBreadcrumb({
      category: 'system-search',
      level: 'warning',
      message: 'CoreSpotlight index unavailable',
      data: { operation },
    });
    return;
  }
  captureTelemetry({
    error,
    level: 'warning',
    tags: { 'error.subsystem': 'system-search', 'error.operation': operation },
    fingerprint: ['system-search', operation],
  });
}
