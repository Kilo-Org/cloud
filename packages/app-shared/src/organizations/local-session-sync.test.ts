import { describe, expect, it } from 'vitest';

import {
  DEFAULT_ORGANIZATION_LOCAL_SESSION_SYNC_POLICY,
  isOrganizationLocalSessionSyncPolicy,
  ORGANIZATION_LOCAL_SESSION_SYNC_POLICIES,
  ORGANIZATION_LOCAL_SESSION_SYNC_SETTING_KEY,
  resolveOrganizationLocalSessionSyncPolicy,
} from './local-session-sync';

describe('local session sync policy contract', () => {
  it('is exactly allow and deny with allow as the absent default', () => {
    expect(ORGANIZATION_LOCAL_SESSION_SYNC_POLICIES).toEqual(['allow', 'deny']);
    expect(DEFAULT_ORGANIZATION_LOCAL_SESSION_SYNC_POLICY).toBe('allow');
    expect(ORGANIZATION_LOCAL_SESSION_SYNC_SETTING_KEY).toBe('localSessionSync');
  });
});

describe('isOrganizationLocalSessionSyncPolicy', () => {
  it('accepts only the canonical policies', () => {
    expect(isOrganizationLocalSessionSyncPolicy('allow')).toBe(true);
    expect(isOrganizationLocalSessionSyncPolicy('deny')).toBe(true);
  });

  it('rejects absent and unrecognized values', () => {
    for (const invalid of [undefined, null, '', 'off', 'unavailable', true, 0, []]) {
      expect(isOrganizationLocalSessionSyncPolicy(invalid)).toBe(false);
    }
  });
});

describe('resolveOrganizationLocalSessionSyncPolicy', () => {
  it('maps valid values to themselves and absent to the default', () => {
    expect(resolveOrganizationLocalSessionSyncPolicy(undefined)).toBe('allow');
    expect(resolveOrganizationLocalSessionSyncPolicy('allow')).toBe('allow');
    expect(resolveOrganizationLocalSessionSyncPolicy('deny')).toBe('deny');
  });

  it('returns null for unreadable stored values', () => {
    for (const invalid of [null, '', 'off', 'unavailable', true, 0, []]) {
      expect(resolveOrganizationLocalSessionSyncPolicy(invalid)).toBeNull();
    }
  });
});
