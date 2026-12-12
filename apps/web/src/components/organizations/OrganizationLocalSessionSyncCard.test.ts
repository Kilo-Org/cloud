import { describe, expect, test } from '@jest/globals';
import {
  localSessionSyncCardValues,
  unreadableLocalSessionSyncMessage,
} from './OrganizationLocalSessionSyncCard';

describe('localSessionSyncCardValues', () => {
  test('defaults to enabled when absent or allow', () => {
    expect(localSessionSyncCardValues(undefined)).toEqual({
      enabled: true,
      unreadable: false,
    });
    expect(localSessionSyncCardValues('allow')).toEqual({
      enabled: true,
      unreadable: false,
    });
  });

  test('shows disabled cleanly for deny', () => {
    expect(localSessionSyncCardValues('deny')).toEqual({
      enabled: false,
      unreadable: false,
    });
  });

  test('flags unrecognized stored values as unreadable instead of a clean deny', () => {
    for (const invalid of ['off', '', null, true, 0, []]) {
      expect(localSessionSyncCardValues(invalid)).toEqual({
        enabled: false,
        unreadable: true,
      });
    }
  });
});

describe('unreadableLocalSessionSyncMessage', () => {
  test('invites editable admins to choose a policy below', () => {
    expect(
      unreadableLocalSessionSyncMessage({ readonly: false, isTrialReadOnly: false })
    ).toContain('Choose a policy below to repair it.');
  });

  test('does not tell readonly members to use hidden repair controls', () => {
    const message = unreadableLocalSessionSyncMessage({ readonly: true, isTrialReadOnly: false });
    expect(message).toContain('owner or admin');
    expect(message).not.toContain('below');
  });

  test('does not tell trial-locked admins to use hidden repair controls', () => {
    const message = unreadableLocalSessionSyncMessage({ readonly: false, isTrialReadOnly: true });
    expect(message).toContain('active trial or subscription');
    expect(message).not.toContain('below');
  });
});
