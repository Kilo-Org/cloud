import { describe, it, expect } from 'vitest';
import {
  isValidGitUrl,
  sanitizeGitUrl,
  parseGitUrl,
  parseGitHubOwnerRepo,
  repoFullNameFromGitUrl,
  canonicalGitLabCloneUrl,
} from './git-url.js';

describe('isValidGitUrl', () => {
  it('accepts HTTPS URLs', () => {
    expect(isValidGitUrl('https://github.com/org/repo')).toBe(true);
  });

  it('accepts HTTP URLs', () => {
    expect(isValidGitUrl('http://github.com/org/repo')).toBe(true);
  });

  it('accepts SSH URLs', () => {
    expect(isValidGitUrl('git@github.com:org/repo.git')).toBe(true);
  });

  it('rejects malformed strings', () => {
    expect(isValidGitUrl('not-a-valid-url')).toBe(false);
  });

  it('rejects non-http protocols', () => {
    expect(isValidGitUrl('ftp://github.com/repo')).toBe(false);
  });
});

describe('sanitizeGitUrl', () => {
  it('strips credentials from HTTPS URLs', () => {
    expect(sanitizeGitUrl('https://user:pass@github.com/org/repo')).toBe(
      'https://github.com/org/repo'
    );
  });

  it('strips query params and fragments from HTTPS URLs', () => {
    expect(sanitizeGitUrl('https://github.com/org/repo?token=abc#readme')).toBe(
      'https://github.com/org/repo'
    );
  });

  it('strips credentials, query, and fragments together', () => {
    expect(sanitizeGitUrl('https://user:pass@github.com/org/repo.git?ref=main#L10')).toBe(
      'https://github.com/org/repo.git'
    );
  });

  it('preserves SSH URLs without query params', () => {
    expect(sanitizeGitUrl('git@github.com:org/repo.git')).toBe('git@github.com:org/repo.git');
  });

  it('strips query params from SSH URLs', () => {
    expect(sanitizeGitUrl('git@github.com:org/repo.git?ref=main')).toBe(
      'git@github.com:org/repo.git'
    );
  });

  it('handles GitLab subgroups in SSH URLs', () => {
    expect(sanitizeGitUrl('git@gitlab.com:group/subgroup/repo.git')).toBe(
      'git@gitlab.com:group/subgroup/repo.git'
    );
  });

  it('returns input unchanged for unparseable URLs', () => {
    expect(sanitizeGitUrl('some-random-string')).toBe('some-random-string');
  });

  it('preserves HTTP URLs', () => {
    expect(sanitizeGitUrl('http://github.com/org/repo')).toBe('http://github.com/org/repo');
  });
});

describe('parseGitUrl', () => {
  it('parses GitHub HTTPS URLs', () => {
    expect(parseGitUrl('https://github.com/org/repo.git')).toEqual({
      platform: 'github',
      owner: 'org',
      repo: 'repo',
    });
  });

  it('parses GitHub HTTPS URLs without .git suffix', () => {
    expect(parseGitUrl('https://github.com/org/repo')).toEqual({
      platform: 'github',
      owner: 'org',
      repo: 'repo',
    });
  });

  it('parses GitHub SSH URLs', () => {
    expect(parseGitUrl('git@github.com:org/repo.git')).toEqual({
      platform: 'github',
      owner: 'org',
      repo: 'repo',
    });
  });

  it('parses gitlab.com HTTPS URLs', () => {
    expect(parseGitUrl('https://gitlab.com/group/project.git')).toEqual({
      platform: 'gitlab',
      owner: 'group',
      repo: 'project',
    });
  });

  it('parses self-hosted GitLab HTTPS URLs when instance URL is provided', () => {
    expect(
      parseGitUrl('https://gitlab.example.com/team/repo.git', 'https://gitlab.example.com')
    ).toEqual({
      platform: 'gitlab',
      owner: 'team',
      repo: 'repo',
    });
  });

  it('parses gitlab.com SSH URLs', () => {
    expect(parseGitUrl('git@gitlab.com:team/repo.git')).toEqual({
      platform: 'gitlab',
      owner: 'team',
      repo: 'repo',
    });
  });

  it('parses self-hosted GitLab SSH URLs when instance URL is provided', () => {
    expect(
      parseGitUrl('git@gitlab.example.com:team/repo.git', 'https://gitlab.example.com')
    ).toEqual({
      platform: 'gitlab',
      owner: 'team',
      repo: 'repo',
    });
  });

  it('returns null for SSH URLs from unknown non-GitHub hosts', () => {
    expect(parseGitUrl('git@bitbucket.org:team/repo.git')).toBeNull();
  });

  it('returns null for unrecognizable HTTPS URLs without instance URL', () => {
    expect(parseGitUrl('https://example.com/team/repo.git')).toBeNull();
  });

  it('rejects ambiguous backslash authorities and dot path segments', () => {
    expect(parseGitUrl('https://evil.example\\@github.com/org/repo.git')).toBeNull();
    expect(parseGitUrl('https://github.com/owner/../repo.git')).toBeNull();
  });

  it('handles GitLab subgroups in HTTPS URLs', () => {
    expect(parseGitUrl('https://gitlab.com/group/subgroup/project.git')).toEqual({
      platform: 'gitlab',
      owner: 'group/subgroup',
      repo: 'project',
    });
  });

  it('handles deep GitLab subgroups in SSH URLs', () => {
    expect(parseGitUrl('git@gitlab.com:group/subgroup/deep/project.git')).toEqual({
      platform: 'gitlab',
      owner: 'group/subgroup/deep',
      repo: 'project',
    });
  });

  it('strips embedded credentials from GitHub HTTPS URLs', () => {
    expect(parseGitUrl('https://x-access-token:ghp_abc123@github.com/org/repo.git')).toEqual({
      platform: 'github',
      owner: 'org',
      repo: 'repo',
    });
  });

  it('strips embedded credentials from GitLab HTTPS URLs', () => {
    expect(parseGitUrl('https://oauth2:token@gitlab.com/group/project.git')).toEqual({
      platform: 'gitlab',
      owner: 'group',
      repo: 'project',
    });
  });

  it('does not false-positive on substring hostname match', () => {
    expect(
      parseGitUrl('https://example.com/team/repo.git', 'https://gitlab.example.com')
    ).toBeNull();
  });

  it('handles trailing .git in all formats', () => {
    expect(parseGitUrl('https://github.com/a/b.git')?.repo).toBe('b');
    expect(parseGitUrl('https://github.com/a/b')?.repo).toBe('b');
    expect(parseGitUrl('git@github.com:a/b.git')?.repo).toBe('b');
  });

  it('strips query strings, fragments, trailing slashes, and one .git suffix', () => {
    expect(parseGitUrl('https://github.com/org/repo.git/?tab=readme#install')).toEqual({
      platform: 'github',
      owner: 'org',
      repo: 'repo',
    });
    expect(parseGitUrl('git@gitlab.com:group/subgroup/project.git#readme')).toEqual({
      platform: 'gitlab',
      owner: 'group/subgroup',
      repo: 'project',
    });
  });

  it('percent-decodes project segments once', () => {
    expect(parseGitUrl('https://github.com/org/%72epo.git')).toEqual({
      platform: 'github',
      owner: 'org',
      repo: 'repo',
    });
    expect(parseGitUrl('https://gitlab.com/group/50%2525-off.git')).toEqual({
      platform: 'gitlab',
      owner: 'group',
      repo: '50%25-off',
    });
  });

  it('stops GitLab project paths at a dash resource marker', () => {
    expect(parseGitUrl('https://gitlab.com/group/subgroup/project/-/merge_requests/1')).toEqual({
      platform: 'gitlab',
      owner: 'group/subgroup',
      repo: 'project',
    });
  });

  it('accepts ssh:// URLs', () => {
    expect(parseGitUrl('ssh://git@github.com/org/repo.git')).toEqual({
      platform: 'github',
      owner: 'org',
      repo: 'repo',
    });
  });

  it('handles mixed-case hosts and .git suffixes', () => {
    expect(parseGitUrl('git@GitHub.com:Org/Repo.GIT')).toEqual({
      platform: 'github',
      owner: 'Org',
      repo: 'Repo',
    });
    expect(parseGitUrl('https://GitHub.com/Org/Repo.GIT')).toEqual({
      platform: 'github',
      owner: 'Org',
      repo: 'Repo',
    });
    expect(parseGitUrl('https://GitLab.com/Group/Project.GIT')).toEqual({
      platform: 'gitlab',
      owner: 'Group',
      repo: 'Project',
    });
    expect(
      parseGitUrl('git@GitLab.Example.com:Team/Repo.GIT', 'https://gitlab.example.com')
    ).toEqual({
      platform: 'gitlab',
      owner: 'Team',
      repo: 'Repo',
    });
  });
});

describe('repoFullNameFromGitUrl', () => {
  it('returns owner/repo for GitHub', () => {
    expect(repoFullNameFromGitUrl('https://github.com/org/repo.git')).toBe('org/repo');
  });

  it('returns full subgroup path for GitLab', () => {
    expect(repoFullNameFromGitUrl('https://gitlab.com/group/subgroup/project.git')).toBe(
      'group/subgroup/project'
    );
  });

  it('returns undefined for unrecognized URLs', () => {
    expect(repoFullNameFromGitUrl('https://example.com/team/repo.git')).toBeUndefined();
  });
});

describe('canonicalGitLabCloneUrl', () => {
  it('appends .git to a project path', () => {
    expect(canonicalGitLabCloneUrl('https://gitlab.com/group/project')).toBe(
      'https://gitlab.com/group/project.git'
    );
  });

  it('does not append .git twice', () => {
    expect(canonicalGitLabCloneUrl('https://gitlab.com/group/project.git')).toBe(
      'https://gitlab.com/group/project.git'
    );
    expect(canonicalGitLabCloneUrl('https://gitlab.com/group/project.GIT')).toBe(
      'https://gitlab.com/group/project.git'
    );
  });

  it('strips a default port', () => {
    expect(canonicalGitLabCloneUrl('https://git.example:443/group/project')).toBe(
      'https://git.example/group/project.git'
    );
  });

  it('keeps a non-default port', () => {
    expect(canonicalGitLabCloneUrl('https://git.example:8443/gitlab/group/project')).toBe(
      'https://git.example:8443/gitlab/group/project.git'
    );
  });

  it('keeps a base path', () => {
    expect(canonicalGitLabCloneUrl('https://git.example/gitlab/group/project')).toBe(
      'https://git.example/gitlab/group/project.git'
    );
  });

  it('strips trailing slashes', () => {
    expect(canonicalGitLabCloneUrl('https://gitlab.com/group/project///')).toBe(
      'https://gitlab.com/group/project.git'
    );
  });

  it('strips userinfo, query, and hash', () => {
    expect(
      canonicalGitLabCloneUrl('https://oauth2:token@gitlab.com/group/project.git?ref=main#readme')
    ).toBe('https://gitlab.com/group/project.git');
  });

  it('lowercases the host', () => {
    expect(canonicalGitLabCloneUrl('https://GIT.EXAMPLE/group/project')).toBe(
      'https://git.example/group/project.git'
    );
  });

  it('keeps http URLs', () => {
    expect(canonicalGitLabCloneUrl('http://git.example/group/project')).toBe(
      'http://git.example/group/project.git'
    );
  });

  it('rejects non-http(s) URLs', () => {
    expect(canonicalGitLabCloneUrl('git@git.example:group/project.git')).toBeNull();
    expect(canonicalGitLabCloneUrl('ftp://git.example/group/project')).toBeNull();
  });

  it('rejects an empty path', () => {
    expect(canonicalGitLabCloneUrl('https://git.example')).toBeNull();
    expect(canonicalGitLabCloneUrl('https://git.example/')).toBeNull();
  });

  it('rejects dot path segments', () => {
    expect(canonicalGitLabCloneUrl('https://git.example/group/%2e%2e/project')).toBeNull();
    expect(canonicalGitLabCloneUrl('https://git.example/group/%2e/project')).toBeNull();
  });

  it.each([
    'https://git.example/group/..\\project',
    'https://git.example/group\\..\\project',
    'https://git.example\\group\\%2e%2e\\project',
  ])('rejects dot segments with backslash separators: %s', url => {
    expect(canonicalGitLabCloneUrl(url)).toBeNull();
  });

  it('rejects an unparseable URL', () => {
    expect(canonicalGitLabCloneUrl('not-a-url')).toBeNull();
  });
});

describe('parseGitHubOwnerRepo', () => {
  it.each([
    ['https://github.com/Kilo/repo', { owner: 'Kilo', repo: 'repo' }],
    ['http://github.com/Kilo/repo', { owner: 'Kilo', repo: 'repo' }],
    ['https://www.github.com/Kilo/repo', { owner: 'Kilo', repo: 'repo' }],
    ['https://github.com/Kilo/repo.git', { owner: 'Kilo', repo: 'repo' }],
    ['https://github.com/Kilo/repo.git/', { owner: 'Kilo', repo: 'repo' }],
    ['https://github.com/Kilo/repo/', { owner: 'Kilo', repo: 'repo' }],
    ['git@github.com:Kilo/repo.git/', { owner: 'Kilo', repo: 'repo' }],
    ['ssh://git@github.com/Kilo/repo.git', { owner: 'Kilo', repo: 'repo' }],
    ['https://GitHub.com/Kilo/repo.GIT', { owner: 'Kilo', repo: 'repo' }],
    ['git@GitHub.com:Kilo/repo.GIT', { owner: 'Kilo', repo: 'repo' }],
  ])('parses %s', (url, expected) => {
    expect(parseGitHubOwnerRepo(url)).toEqual(expected);
  });

  it.each([
    'https://gitlab.com/Kilo/repo',
    'git@gitlab.com:Kilo/repo.git',
    'https://github.com/Kilo',
    'https://github.com/Kilo/repo/tree/main',
    'https://github.com/Kilo/repo/.git',
    'https://github.com/Kilo/..',
    'https://github.com/Kilo/.',
    'https://github.com/Kilo//repo',
    'https://github.com/Kilo/.git',
    'git@github.com:Kilo/..',
    'not-a-url',
    'https://github.com/acme.corp/repo',
    'https://github.com/Kilo/repo[1]',
    'git@github.com:acme corp/repo.git',
    'ssh://git@github.com/Kilo/repo;1.git',
  ])('rejects %s', url => {
    expect(parseGitHubOwnerRepo(url)).toBeNull();
  });
});
