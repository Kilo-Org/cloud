import { type PendingLinkOffer } from '@/lib/auth/native-auth-contract';

/**
 * The pending link a sign-in is resolving.
 *
 * It lives here rather than in the login screen because that screen unmounts on an activity
 * restart while the browser sign-in is open and right after the device approved one. A remount
 * reads the offer back, so the same link keeps its screen instead of falling back to the plain
 * landing.
 *
 * The token is a secret, so this is process memory only: nothing here reaches the disk, and a
 * fresh process starts with no offer.
 */
let offer: PendingLinkOffer | null = null;

export function readPendingLinkOffer(): PendingLinkOffer | null {
  return offer;
}

/** A new link supersedes the one it replaces. */
export function setPendingLinkOffer(next: PendingLinkOffer | null): void {
  offer = next;
}
