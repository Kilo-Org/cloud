import { CODE_REVIEW_PLATFORMS } from '@kilocode/app-shared/code-review';
import { describe, expect, it } from 'vitest';

import {
  DEFAULT_REPOSITORY_PLATFORM,
  findRepositoryBySelectionKey,
  isRepositoryPlatform,
  parseRepositorySelectionKey,
  toRepositoryLookupKey,
  toRepositorySelectionKey,
} from './repo-key';

describe('repository selection keys', () => {
  it('formats and parses the persisted platform:fullName shape without recasing the name', () => {
    expect(toRepositorySelectionKey({ platform: 'github', fullName: 'Kilo-Org/Cloud' })).toBe(
      'github:Kilo-Org/Cloud'
    );
    expect(parseRepositorySelectionKey('github:Kilo-Org/Cloud')).toEqual({
      platform: 'github',
      fullName: 'Kilo-Org/Cloud',
    });
  });

  it.each([...CODE_REVIEW_PLATFORMS])('accepts canonical provider %s', platform => {
    expect(parseRepositorySelectionKey(`${platform}:owner/repo`)).toEqual({
      platform,
      fullName: 'owner/repo',
    });
  });

  it.each([
    { value: '', desc: 'empty key' },
    { value: 'owner/repo', desc: 'unqualified key' },
    { value: ':owner/repo', desc: 'empty provider prefix' },
    { value: 'github:', desc: 'empty repository name' },
    { value: 'gitea:owner/repo', desc: 'unknown provider' },
    { value: 'GitHub:owner/repo', desc: 'non-canonical provider casing' },
  ])('rejects $desc', ({ value }) => {
    expect(parseRepositorySelectionKey(value)).toBeNull();
  });

  it('derives accepted providers from CODE_REVIEW_PLATFORMS', () => {
    for (const platform of CODE_REVIEW_PLATFORMS) {
      expect(isRepositoryPlatform(platform), platform).toBe(true);
    }
    for (const platform of ['gitea', 'GitHub', '']) {
      expect(isRepositoryPlatform(platform), platform).toBe(false);
    }
    expect(isRepositoryPlatform(null)).toBe(false);
    expect(isRepositoryPlatform(undefined)).toBe(false);
  });

  it('finds a row only when canonical platform and fullName both match', () => {
    const rows = [
      { platform: 'gitlab', fullName: 'owner/repo' },
      { platform: 'github', fullName: 'Kilo-Org/Cloud' },
    ];
    expect(findRepositoryBySelectionKey(rows, 'github:Kilo-Org/Cloud')).toBe(rows[1]);
    expect(findRepositoryBySelectionKey(rows, 'gitlab:Kilo-Org/Cloud')).toBeUndefined();
    expect(findRepositoryBySelectionKey(rows, 'gitea:Kilo-Org/Cloud')).toBeUndefined();
    expect(findRepositoryBySelectionKey(rows, 'Kilo-Org/Cloud')).toBeUndefined();
  });
});

describe('repository lookup keys', () => {
  it('normalizes fullName case while preserving the provider', () => {
    expect(toRepositoryLookupKey({ platform: 'gitlab', fullName: 'Kilo-Org/Cloud' })).toBe(
      'gitlab/kilo-org/cloud'
    );
  });

  it('defaults legacy rows without a platform to GitHub', () => {
    expect(toRepositoryLookupKey({ fullName: 'Kilo-Org/Cloud' })).toBe(
      `${DEFAULT_REPOSITORY_PLATFORM}/kilo-org/cloud`
    );
  });

  it('produces the same key for provider rows and recent entries of one repository', () => {
    expect(toRepositoryLookupKey({ platform: 'github', fullName: 'Owner/Repo' })).toBe(
      toRepositoryLookupKey({ platform: 'github', fullName: 'owner/repo' })
    );
  });
});
