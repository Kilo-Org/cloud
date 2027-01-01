import { expect, it } from 'vitest';

import { failureMessageKey, type ImportFailure } from './key-import-failure';

it('hides the status message until an unreadable failure is recorded', () => {
  expect(failureMessageKey(null)).toBeNull();
  expect(failureMessageKey({ kind: 'wrongPassphrase' })).toBeNull();
});

it.each<[ImportFailure, string]>([
  [{ kind: 'unreadable', messageKey: 'ssh.keys.unsupported' }, 'ssh.keys.unsupported'],
  [{ kind: 'unreadable', messageKey: 'ssh.keys.unreadable' }, 'ssh.keys.unreadable'],
  [{ kind: 'unreadable', messageKey: 'ssh.import.unreadableFile' }, 'ssh.import.unreadableFile'],
])('maps %s to a status message', (failure, expected) => {
  expect(failureMessageKey(failure)).toBe(expected);
});
