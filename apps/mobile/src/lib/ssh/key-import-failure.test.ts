import { describe, expect, it } from 'vitest';

import { failureMessageKey } from './key-import-failure';

describe('failureMessageKey', () => {
  it('keeps the passphrase prompt instead of a status message for a wrong passphrase', () => {
    expect(failureMessageKey({ kind: 'wrongPassphrase' })).toBeNull();
  });

  it('has no status message without a failure', () => {
    expect(failureMessageKey(null)).toBeNull();
  });

  it('maps every unreadable failure to its translation key', () => {
    expect(failureMessageKey({ kind: 'unreadable', messageKey: 'ssh.keys.unsupported' })).toBe(
      'ssh.keys.unsupported'
    );
    expect(failureMessageKey({ kind: 'unreadable', messageKey: 'ssh.keys.unreadable' })).toBe(
      'ssh.keys.unreadable'
    );
    expect(failureMessageKey({ kind: 'unreadable', messageKey: 'ssh.import.unreadableFile' })).toBe(
      'ssh.import.unreadableFile'
    );
  });
});
