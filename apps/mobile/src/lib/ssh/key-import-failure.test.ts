import { describe, expect, expectTypeOf, it } from 'vitest';

import { failureMessageKey, IMPORT_MESSAGE_KEYS } from './key-import-failure';

type FailureMessageKey =
  | 'ssh.keys.unsupported'
  | 'ssh.keys.unreadable'
  | 'ssh.import.unreadableFile';

describe('failureMessageKey', () => {
  it('keeps the message key union as its return type', () => {
    expectTypeOf<ReturnType<typeof failureMessageKey>>().toEqualTypeOf<FailureMessageKey | null>();
  });

  it('exposes every supported failure message key', () => {
    expect(IMPORT_MESSAGE_KEYS).toEqual([
      'ssh.keys.unsupported',
      'ssh.keys.unreadable',
      'ssh.import.unreadableFile',
    ]);
  });

  it('shows no status for an absent failure or a wrong passphrase', () => {
    expect(failureMessageKey(null)).toBeNull();
    expect(failureMessageKey({ kind: 'wrongPassphrase' })).toBeNull();
  });

  it.each(['ssh.keys.unsupported', 'ssh.keys.unreadable', 'ssh.import.unreadableFile'] as const)(
    'surfaces the status for an unreadable failure (%s)',
    messageKey => {
      expect(failureMessageKey({ kind: 'unreadable', messageKey })).toBe(messageKey);
    }
  );
});
