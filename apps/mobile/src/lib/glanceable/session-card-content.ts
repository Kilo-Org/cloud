import {
  SESSION_LIVE_ACTIVITY_CONTENT_STATE_FIELDS,
  type SessionLiveActivityContentState,
} from '@kilocode/notifications/schemas';

import { areStructuredValuesEqual } from '@/lib/structural-equality';

/**
 * The content fields the card draws: everything in the shared schema except
 * the local update stamp, which moves on every rebuild even when nothing drawn
 * changed.
 */
const DRAWN_CONTENT_FIELDS = SESSION_LIVE_ACTIVITY_CONTENT_STATE_FIELDS.filter(
  field => field !== 'updatedAt'
);

/** True when the content the card draws is unchanged; only the update stamp moved. */
export function drawsSameSessionCardContent(
  current: Partial<SessionLiveActivityContentState> | null,
  next: SessionLiveActivityContentState
): boolean {
  if (current === null) {
    return false;
  }
  return DRAWN_CONTENT_FIELDS.every(field =>
    areStructuredValuesEqual(current[field] ?? null, next[field] ?? null)
  );
}
