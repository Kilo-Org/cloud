import { describe, expect, it } from 'vitest';

import { isSessionFollowEligible } from './session-follow-eligibility';

const ALLOWED = {
  liveActivityEnabled: true,
  notificationPermissionGranted: true,
  systemAllowed: true,
};

describe('isSessionFollowEligible', () => {
  it.each(['running', 'needsInput', 'scheduled'] as const)(
    'allows %s when every gate is open',
    kind => {
      expect(isSessionFollowEligible(kind, ALLOWED)).toBe(true);
    }
  );

  it.each(['idle', 'failed'] as const)('rejects %s even when every gate is open', kind => {
    expect(isSessionFollowEligible(kind, ALLOWED)).toBe(false);
  });

  it.each([
    ['liveActivityEnabled', { ...ALLOWED, liveActivityEnabled: false }],
    ['notificationPermissionGranted', { ...ALLOWED, notificationPermissionGranted: false }],
    ['systemAllowed', { ...ALLOWED, systemAllowed: false }],
  ] as const)('rejects a live status when %s is closed', (_gate, gates) => {
    expect(isSessionFollowEligible('running', gates)).toBe(false);
  });
});
