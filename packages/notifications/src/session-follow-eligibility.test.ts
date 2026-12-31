import { describe, expect, it } from 'vitest';

import type { SessionLiveFailureKind } from '@kilocode/session-ingest-contracts/session-live-summary';

import {
  canFollowSession,
  type SessionFollowGate,
  type SessionLiveActivityRow,
} from './session-live-activity';

const allowed: SessionFollowGate = {
  liveActivityEnabled: true,
  notificationPermissionGranted: true,
  systemAllowed: true,
};

const row = (status: string, failure?: SessionLiveFailureKind | null): SessionLiveActivityRow => ({
  id: 'session-1',
  status,
  ...(failure === undefined ? {} : { failure }),
});

describe('canFollowSession', () => {
  it('allows live statuses and rejects finished and failed statuses', () => {
    expect(canFollowSession(row('running'), allowed)).toBe(true);
    expect(canFollowSession(row('permission'), allowed)).toBe(true);
    expect(canFollowSession(row('scheduled'), allowed)).toBe(true);
    expect(canFollowSession(row('idle'), allowed)).toBe(false);
    expect(canFollowSession(row('idle', 'provider'), allowed)).toBe(false);
    expect(canFollowSession(row('idle', null), allowed)).toBe(false);
  });

  it('requires every gate independently', () => {
    expect(canFollowSession(row('running'), { ...allowed, liveActivityEnabled: false })).toBe(
      false
    );
    expect(
      canFollowSession(row('running'), { ...allowed, notificationPermissionGranted: false })
    ).toBe(false);
    expect(canFollowSession(row('running'), { ...allowed, systemAllowed: false })).toBe(false);
  });
});
