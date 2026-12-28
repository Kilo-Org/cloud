import { useEffect, useRef } from 'react';
import { Platform } from 'react-native';

import { announceForA11y } from './announce';

// Shared async-status announcement contract (P2-C-15a). One channel per
// platform prevents double announcements:
//   - Android: `AccessibleStatus` renders a polite live region, so the OS
//     announces the text natively when it changes.
//   - iOS: there is no live-region concept, so `useStatusAnnouncement`
//     announces imperatively through `announceForA11y`.

/**
 * Return the announcement to speak for the status transition `prev -> next`.
 *
 * Returns `next` (trimmed) only when it is non-empty and differs from `prev`;
 * otherwise `null`. "Repeat" (same message again) and "clear" (back to `null`
 * or empty) are silent, so a stray re-render cannot re-announce a status.
 */
export function nextAnnouncement(prev: string | null, next: string | null): string | null {
  const trimmed = next?.trim();
  if (trimmed == null || trimmed === '') {
    return null;
  }
  if (trimmed === prev?.trim()) {
    return null;
  }
  return trimmed;
}

/**
 * Announce `message` once per real change, but only on iOS. Android receives
 * the same status through the `AccessibleStatus` live region, so announcing
 * here too would double the announcement.
 *
 * The announcement is best-effort: `announce.ts` documents that an
 * accessibility outage (or a missing native bridge) must never break the UI,
 * so a failed call is swallowed and the visible status text remains the source
 * of truth.
 */
export function useStatusAnnouncement(message: string | null): void {
  const prevRef = useRef<string | null>(null);

  useEffect(() => {
    const next = nextAnnouncement(prevRef.current, message);
    prevRef.current = message;
    if (Platform.OS === 'ios' && next != null) {
      announceForA11y(next);
    }
  }, [message]);
}

type TransitionAnnouncementOptions = {
  /** Whether this status source is live. A historical mount stays silent. */
  active: boolean;
  /** Identity of the source; a change re-seeds silently for a recycled row. */
  resetKey: string;
};

/**
 * Announce title transitions of a live event source on both platforms without
 * mounting a polite live region. The first message for an identity, and every
 * message for a source that mounted inactive, is silent; only a real change
 * after a live mount speaks. Once a source has been live it stays live for its
 * identity, so the transition that ends it (running -> completed/failed) is
 * announced too.
 */
export function useTransitionAnnouncement(
  message: string | null,
  { active, resetKey }: TransitionAnnouncementOptions
): void {
  const previousRef = useRef<{ key: string; active: boolean; message: string | null } | null>(null);

  useEffect(() => {
    const previous = previousRef.current;
    if (previous === null || previous.key !== resetKey) {
      previousRef.current = { key: resetKey, active, message };
      return;
    }
    previousRef.current = { key: resetKey, active: previous.active || active, message };
    if (!previous.active) {
      return;
    }
    const next = nextAnnouncement(previous.message, message);
    if (next !== null) {
      announceForA11y(next);
    }
  }, [active, message, resetKey]);
}
