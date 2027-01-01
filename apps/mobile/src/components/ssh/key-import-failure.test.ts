import { describe, expect, it } from 'vitest';

import { failureMessageKey } from './key-import-failure';

describe('failureMessageKey', () => {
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
