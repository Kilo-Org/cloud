import { describe, expect, test } from '@jest/globals';
import { localSessionSyncCardValues } from './OrganizationLocalSessionSyncCard';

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
