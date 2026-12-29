import { describe, expect, it } from 'vitest';

import {
  type LocalSessionSyncCardValues,
  localSessionSyncCardValues,
  unreadableLocalSessionSyncMessage,
} from '@/lib/organization/local-session-sync';

describe('localSessionSyncCardValues', () => {
  it('defaults to enabled when absent or allow', () => {
    const absent: LocalSessionSyncCardValues = localSessionSyncCardValues(undefined);
    expect(absent).toEqual({ enabled: true, unreadable: false });
    expect(localSessionSyncCardValues('allow')).toEqual({ enabled: true, unreadable: false });
  });

  it('shows disabled cleanly for deny', () => {
    expect(localSessionSyncCardValues('deny')).toEqual({ enabled: false, unreadable: false });
  });

  it('flags unrecognized stored values as unreadable instead of a clean deny', () => {
    for (const invalid of ['off', '', null, true, 0, [], 'ALLOW']) {
      expect(localSessionSyncCardValues(invalid)).toEqual({ enabled: false, unreadable: true });
    }
  });
});

describe('unreadableLocalSessionSyncMessage', () => {
  it('invites editable admins to choose a policy below', () => {
    expect(
      unreadableLocalSessionSyncMessage({ readonly: false, isTrialReadOnly: false })
    ).toContain('Choose a policy below');
  });

  it('does not tell readonly members to use hidden repair controls', () => {
    const message = unreadableLocalSessionSyncMessage({ readonly: true, isTrialReadOnly: false });
    expect(message).toContain('owner or admin');
    expect(message).not.toContain('below');
  });

  it('does not tell trial-locked admins to use hidden repair controls', () => {
    const message = unreadableLocalSessionSyncMessage({ readonly: false, isTrialReadOnly: true });
    expect(message).toContain('active trial or subscription');
    expect(message).not.toContain('below');
  });
});
