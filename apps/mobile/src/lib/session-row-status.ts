import { type GlanceableStatusKind } from '@kilocode/app-shared/glanceable-agents-snapshot';
import {
  isLatestRunFailureStatus,
  type LatestRunFailureKind,
} from '@kilocode/session-ingest-contracts';

import { parseTimestamp } from '@/lib/utils';

/**
 * The stored statuses that mean the session is still active (attention or a
 * running/retrying agent). Mirrors the web workspace activity vocabulary so a
 * stored failure cannot mask an active session when the row has no status
 * timestamp.
 */
const ACTIVE_SESSION_STATUSES: ReadonlySet<string> = new Set([
  'busy',
  'retry',
  'question',
  'permission',
]);

/**
 * The row-level status precedence shared by every session-row presentation
 * surface: the visible eyebrow, the screen-reader label, and the preview
 * header.
 *
 * Precedence: needsInput > scheduled > live > failure > none.
 *
 * `scheduled` keys off the status kind rather than the live flag, so a stored
 * history row and an active scheduled session agree. Needs-input attention
 * always outranks scheduled and live, suppressing their labels, and active
 * sessions (live, scheduled, attention, retries) win over a prior run failure.
 */
export type SessionRowStatusKind = 'needsInput' | 'scheduled' | 'live' | 'failure' | 'none';

/**
 * Resolve the latest-run failure kind to surface on a stored row.
 *
 * Mirrors the web `resolveStoredSessionStatus` precedence using the mobile
 * Hermes-safe timestamp reader: a failure older than the row's latest status
 * timestamp is suppressed, and when that timestamp is absent an active status
 * wins over the stored failure while idle/absent statuses still surface it.
 */
export function resolveLatestRunFailureKind(session: {
  status?: string | null;
  status_updated_at?: string | null;
  latest_run_failure_kind?: LatestRunFailureKind | null;
  latest_run_terminal_at?: string | null;
}): LatestRunFailureKind | null {
  const failureKind = session.latest_run_failure_kind;
  if (!isLatestRunFailureStatus(failureKind)) {
    return null;
  }
  const failureAt = parseTimestamp(session.latest_run_terminal_at).getTime();
  const statusAt = parseTimestamp(session.status_updated_at).getTime();
  if (!Number.isNaN(statusAt)) {
    return failureAt >= statusAt ? failureKind : null;
  }
  return ACTIVE_SESSION_STATUSES.has(session.status ?? '') ? null : failureKind;
}

export function selectSessionRowStatusKind(input: {
  needsInput: boolean;
  statusKind?: GlanceableStatusKind | null;
  live: boolean;
  failureKind?: LatestRunFailureKind | null;
}): SessionRowStatusKind {
  if (input.needsInput) {
    return 'needsInput';
  }
  if (input.statusKind === 'scheduled') {
    return 'scheduled';
  }
  if (input.live) {
    return 'live';
  }
  if (isLatestRunFailureStatus(input.failureKind)) {
    return 'failure';
  }
  return 'none';
}
