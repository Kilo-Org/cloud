import { type SessionCardStatusKind } from '@kilocode/notifications/schemas';

export type SessionFollowEligibilityGates = {
  liveActivityEnabled: boolean;
  notificationPermissionGranted: boolean;
  systemAllowed: boolean;
};

/**
 * The one rule for whether a session may be followed: a live status kind while
 * the in-app switch, notification permission, and platform system switch all
 * allow the surface. The Follow button and both platform controllers share it.
 */
export function isSessionFollowEligible(
  statusKind: SessionCardStatusKind,
  gates: SessionFollowEligibilityGates
): boolean {
  return (
    (statusKind === 'running' || statusKind === 'needsInput' || statusKind === 'scheduled') &&
    gates.liveActivityEnabled &&
    gates.notificationPermissionGranted &&
    gates.systemAllowed
  );
}
