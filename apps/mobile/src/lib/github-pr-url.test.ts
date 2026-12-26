import { describe, expect, it } from 'vitest';

import { parseGitHubPrUrl } from './github-pr-url';

describe('parseGitHubPrUrl', () => {
  it('parses a canonical PR URL', () => {
    expect(parseGitHubPrUrl('https://github.com/octocat/hello-world/pull/42')).toEqual({
      owner: 'octocat',
      repo: 'hello-world',
      number: 42,
    });
  });

  it('parses a PR URL with the /files subpath', () => {
    expect(parseGitHubPrUrl('https://github.com/octocat/hello-world/pull/42/files')).toEqual({
      owner: 'octocat',
      repo: 'hello-world',
      number: 42,
    });
  });

  it('parses a PR URL with a query string', () => {
    expect(parseGitHubPrUrl('https://github.com/octocat/hello-world/pull/42?diff=split')).toEqual({
      owner: 'octocat',
      repo: 'hello-world',
      number: 42,
    });
  });

  it('parses a PR URL with a trailing slash', () => {
    expect(parseGitHubPrUrl('https://github.com/octocat/hello-world/pull/42/')).toEqual({
      owner: 'octocat',
      repo: 'hello-world',
      number: 42,
    });
  });

  it('parses http URLs', () => {
    expect(parseGitHubPrUrl('http://github.com/octocat/hello-world/pull/1')).toEqual({
      owner: 'octocat',
      repo: 'hello-world',
      number: 1,
    });
  });

  it('parses a PR URL with an uppercase host', () => {
    // Hosts are case-insensitive, so a pasted `https://GitHub.com/...` link
    // must parse like the canonical lowercase form.
    expect(parseGitHubPrUrl('https://GitHub.com/octocat/hello-world/pull/42')).toEqual({
      owner: 'octocat',
      repo: 'hello-world',
      number: 42,
    });
  });

  it('parses www.github.com host', () => {
    expect(parseGitHubPrUrl('https://www.github.com/octocat/hello-world/pull/7')).toEqual({
      owner: 'octocat',
      repo: 'hello-world',
      number: 7,
    });
  });

  it('parses a PR URL with a hash fragment', () => {
    expect(
      parseGitHubPrUrl('https://github.com/octocat/hello-world/pull/42#discussion_r1')
    ).toEqual({
      owner: 'octocat',
      repo: 'hello-world',
      number: 42,
    });
  });

  it('returns null for an issue URL', () => {
    expect(parseGitHubPrUrl('https://github.com/octocat/hello-world/issues/42')).toBeNull();
  });

  it('returns null for a tree URL', () => {
    expect(parseGitHubPrUrl('https://github.com/octocat/hello-world/tree/main')).toBeNull();
  });

  it('returns null for a plain repo URL', () => {
    expect(parseGitHubPrUrl('https://github.com/octocat/hello-world')).toBeNull();
  });

  it('returns null for a non-GitHub host', () => {
    expect(parseGitHubPrUrl('https://gitlab.com/octocat/hello-world/pull/42')).toBeNull();
  });

  it('returns null for a malformed URL', () => {
    expect(parseGitHubPrUrl('not a url at all')).toBeNull();
  });

  it('returns null for a PR URL with a non-numeric number', () => {
    expect(parseGitHubPrUrl('https://github.com/octocat/hello-world/pull/abc')).toBeNull();
  });

  it('returns null for an empty string', () => {
    expect(parseGitHubPrUrl('')).toBeNull();
  });

  it('rejects owner or repo composed solely of dots', () => {
    expect(parseGitHubPrUrl('https://github.com/./repo/pull/5')).toBeNull();
    expect(parseGitHubPrUrl('https://github.com/owner/./pull/5')).toBeNull();
    expect(parseGitHubPrUrl('https://github.com/../repo/pull/5')).toBeNull();
    expect(parseGitHubPrUrl('https://github.com/owner/../pull/5')).toBeNull();
  });

  it('parses owner hyphens and repo dots, dashes and underscores', () => {
    expect(parseGitHubPrUrl('https://github.com/my-org/a-b_c.d/pull/1')).toEqual({
      owner: 'my-org',
      repo: 'a-b_c.d',
      number: 1,
    });
  });

  it('rejects owner names containing dots or underscores', () => {
    expect(parseGitHubPrUrl('https://github.com/my.repo/a-b_c/pull/1')).toBeNull();
    expect(parseGitHubPrUrl('https://github.com/my_org/a-b_c/pull/1')).toBeNull();
  });

  it('parses SSH PR URLs', () => {
    expect(parseGitHubPrUrl('git@github.com:octocat/hello-world/pull/42')).toEqual({
      owner: 'octocat',
      repo: 'hello-world',
      number: 42,
    });
    expect(parseGitHubPrUrl('ssh://git@github.com/octocat/hello-world/pull/42')).toEqual({
      owner: 'octocat',
      repo: 'hello-world',
      number: 42,
    });
    expect(parseGitHubPrUrl('ssh://git@github.com:22/octocat/hello-world/pull/42/files')).toEqual({
      owner: 'octocat',
      repo: 'hello-world',
      number: 42,
    });
  });

  it('parses wrapped SSH PR URLs', () => {
    expect(parseGitHubPrUrl('(ssh://git@github.com/octocat/hello-world/pull/42)')).toEqual({
      owner: 'octocat',
      repo: 'hello-world',
      number: 42,
    });
    expect(parseGitHubPrUrl('<git@github.com:octocat/hello-world/pull/42>')).toEqual({
      owner: 'octocat',
      repo: 'hello-world',
      number: 42,
    });
    expect(
      parseGitHubPrUrl('see [PR 42](ssh://git@github.com/octocat/hello-world/pull/42)')
    ).toEqual({
      owner: 'octocat',
      repo: 'hello-world',
      number: 42,
    });
    expect(parseGitHubPrUrl('see [PR 42](git@github.com:octocat/hello-world/pull/42)')).toEqual({
      owner: 'octocat',
      repo: 'hello-world',
      number: 42,
    });
  });

  it('rejects dot segments in SSH PR URLs', () => {
    expect(parseGitHubPrUrl('git@github.com:owner/../pull/5')).toBeNull();
    expect(parseGitHubPrUrl('git@github.com:owner/./pull/5')).toBeNull();
  });

  it('rejects non-decimal PR numbers', () => {
    expect(parseGitHubPrUrl('https://github.com/octocat/hello-world/pull/42e1')).toBeNull();
    expect(parseGitHubPrUrl('https://github.com/octocat/hello-world/pull/0x10')).toBeNull();
    expect(parseGitHubPrUrl('https://github.com/octocat/hello-world/pull/+42')).toBeNull();
    expect(parseGitHubPrUrl('https://github.com/octocat/hello-world/pull/0')).toBeNull();
  });

  it('parses a PR URL with a trailing sentence period', () => {
    expect(parseGitHubPrUrl('https://github.com/octocat/hello-world/pull/42.')).toEqual({
      owner: 'octocat',
      repo: 'hello-world',
      number: 42,
    });
  });

  it('parses a PR URL with a trailing comma', () => {
    expect(parseGitHubPrUrl('https://github.com/octocat/hello-world/pull/42,')).toEqual({
      owner: 'octocat',
      repo: 'hello-world',
      number: 42,
    });
  });

  it('parses an angle-wrapped PR URL', () => {
    expect(parseGitHubPrUrl('<https://github.com/octocat/hello-world/pull/42>')).toEqual({
      owner: 'octocat',
      repo: 'hello-world',
      number: 42,
    });
  });

  it('parses a markdown-link PR URL, dropping the title', () => {
    expect(parseGitHubPrUrl('[PR 42](https://github.com/octocat/hello-world/pull/42)')).toEqual({
      owner: 'octocat',
      repo: 'hello-world',
      number: 42,
    });
  });

  it('parses a paren-wrapped angle-wrapped PR URL', () => {
    expect(parseGitHubPrUrl('(<https://github.com/octocat/hello-world/pull/42>)')).toEqual({
      owner: 'octocat',
      repo: 'hello-world',
      number: 42,
    });
  });

  it('parses a paren-wrapped PR URL', () => {
    expect(parseGitHubPrUrl('(https://github.com/octocat/hello-world/pull/42)')).toEqual({
      owner: 'octocat',
      repo: 'hello-world',
      number: 42,
    });
  });

  it('parses a single-quoted PR URL', () => {
    expect(parseGitHubPrUrl("'https://github.com/octocat/hello-world/pull/42'")).toEqual({
      owner: 'octocat',
      repo: 'hello-world',
      number: 42,
    });
  });

  it('keeps rejecting a wrapped non-PR GitHub URL', () => {
    // Tidying may not promote a URL the checker would refuse unwrapped.
    expect(
      parseGitHubPrUrl('[diff](https://github.com/octocat/hello-world/blob/main/a.md)')
    ).toBeNull();
  });

  it('returns null for a paren nest deeper than the peel bound', () => {
    const url = 'https://github.com/octocat/hello-world/pull/42';
    expect(parseGitHubPrUrl('('.repeat(20_000) + url + ')'.repeat(20_000))).toBeNull();
  });

  it('returns null for an angle nest deeper than the peel bound', () => {
    const url = 'https://github.com/octocat/hello-world/pull/42';
    expect(parseGitHubPrUrl('<'.repeat(20_000) + url + '>'.repeat(20_000))).toBeNull();
  });

  it('returns null for a long run of opening brackets', () => {
    expect(parseGitHubPrUrl('['.repeat(200_000))).toBeNull();
  });

  it('returns null for a long run of empty markdown link heads', () => {
    // Every `](` here opens a target that never closes, so one scan reaches
    // the end of the text and no later candidate can match.
    expect(parseGitHubPrUrl(`${'[]('.repeat(30_000)}x`)).toBeNull();
  });

  it('finds a real link after a run of unclosed markdown targets', () => {
    const unclosed = '[]('.repeat(2_000);
    expect(
      parseGitHubPrUrl(`${unclosed} https://github.com/octocat/hello-world/pull/42`)
    ).toBeNull();
    expect(
      parseGitHubPrUrl(`${unclosed} [PR](https://github.com/octocat/hello-world/pull/42)`)
    ).toEqual({
      owner: 'octocat',
      repo: 'hello-world',
      number: 42,
    });
  });

  it('parses a paren nest that stays inside the peel bound', () => {
    const url = 'https://github.com/octocat/hello-world/pull/42';
    expect(parseGitHubPrUrl('('.repeat(6) + url + ')'.repeat(6))).toEqual({
      owner: 'octocat',
      repo: 'hello-world',
      number: 42,
    });
  });
});
