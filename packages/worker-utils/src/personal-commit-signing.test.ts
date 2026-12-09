import { describe, expect, it } from 'vitest';
import { isGitHubPersonalCommitSigningEnabledForUser } from './personal-commit-signing';

describe('isGitHubPersonalCommitSigningEnabledForUser', () => {
  it('disables everyone for an empty, unset, or blank list', () => {
    for (const value of [undefined, '', '   ', ' , ', ',,']) {
      expect(isGitHubPersonalCommitSigningEnabledForUser(value, 'user-1')).toBe(false);
    }
  });

  it('matches one exact id in a trimmed comma-separated list', () => {
    expect(isGitHubPersonalCommitSigningEnabledForUser(' user-1, user-2 ', 'user-1')).toBe(true);
    expect(isGitHubPersonalCommitSigningEnabledForUser('user-10', 'user-1')).toBe(false);
    expect(isGitHubPersonalCommitSigningEnabledForUser('prefix-user-1', 'user-1')).toBe(false);
  });

  it('enables every user only for the exact wildcard', () => {
    expect(isGitHubPersonalCommitSigningEnabledForUser('*', 'user-1')).toBe(true);
    expect(isGitHubPersonalCommitSigningEnabledForUser('user-0,*', 'user-1')).toBe(true);
    expect(isGitHubPersonalCommitSigningEnabledForUser('**', 'user-1')).toBe(false);
  });
});
