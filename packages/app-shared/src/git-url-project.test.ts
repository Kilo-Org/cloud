import { describe, expect, it } from 'vitest';

import { formatGitUrlProject, gitUrlRepoName } from './git-url-project';

describe('formatGitUrlProject (percent-decoded segments)', () => {
  it('decodes an encoded CJK repository name in an https URL', () => {
    expect(formatGitUrlProject('https://github.com/org/%E5%B1%B1%E7%94%B0-API.git')).toBe(
      'org/山田-API'
    );
    expect(formatGitUrlProject('https://github.com/org/%E5%B1%B1%E7%94%B0-API')).toBe(
      'org/山田-API'
    );
  });

  it('decodes an encoded CJK repository name in an ssh URL', () => {
    expect(formatGitUrlProject('git@github.com:org/%E5%B1%B1%E7%94%B0-API.git')).toBe(
      'org/山田-API'
    );
    expect(formatGitUrlProject('git@github.com:org/%E5%B1%B1%E7%94%B0-API')).toBe('org/山田-API');
  });

  it('decodes every path segment, not only the repository name', () => {
    expect(
      formatGitUrlProject(
        'https://gitlab.com/%E7%A7%BB%E5%8A%A8%E7%AB%AF/%D0%BC%D0%B5%D1%82%D0%B0%D0%B4%D0%B0%D0%BD%D0%BD%D1%8B%D0%B5.git'
      )
    ).toBe('移动端/метаданные');
  });

  it('keeps the GitLab dash-separated project form while decoding', () => {
    expect(
      formatGitUrlProject('https://gitlab.com/group/%E7%A7%BB%E5%8A%A8%E7%AB%AF/-/tree/main')
    ).toBe('group/移动端');
  });

  it('keeps a malformed escape raw instead of throwing', () => {
    expect(formatGitUrlProject('https://github.com/org/%E5%B1%B1%ZZ-repo.git')).toBe(
      'org/%E5%B1%B1%ZZ-repo'
    );
    expect(formatGitUrlProject('https://github.com/org/100%-repo.git')).toBe('org/100%-repo');
    expect(formatGitUrlProject('git@github.com:org/100%-repo.git')).toBe('org/100%-repo');
  });

  it('decodes %25 to a single % and never decodes the value twice', () => {
    expect(formatGitUrlProject('https://github.com/org/50%2525-off.git')).toBe('org/50%25-off');
    expect(formatGitUrlProject('https://github.com/org/50%25-off.git')).toBe('org/50%-off');
  });

  it('leaves an already-decoded URL unchanged', () => {
    expect(formatGitUrlProject('https://github.com/org/山田-API.git')).toBe('org/山田-API');
    expect(formatGitUrlProject('git@github.com:org/метаданные.git')).toBe('org/метаданные');
  });

  it('ends the path at a query string or a fragment', () => {
    expect(formatGitUrlProject('https://github.com/org/repo.git?tab=readme#install')).toBe(
      'org/repo'
    );
    expect(formatGitUrlProject('https://github.com/org/repo#install')).toBe('org/repo');
  });

  it('returns a value that is not a URL unchanged', () => {
    expect(formatGitUrlProject('org/repo')).toBe('org/repo');
    expect(formatGitUrlProject('repo')).toBe('repo');
    expect(formatGitUrlProject('')).toBe('');
  });
});

describe('formatGitUrlProject (one project-path pipeline)', () => {
  it('strips one `.git` from a doubled suffix in an https URL', () => {
    expect(formatGitUrlProject('https://github.com/owner/repo.git.git')).toBe('owner/repo.git');
  });

  it('strips one `.git` from a doubled suffix in an ssh URL', () => {
    expect(formatGitUrlProject('git@github.com:owner/repo.git.git')).toBe('owner/repo.git');
  });

  it('drops a trailing slash in an https URL', () => {
    expect(formatGitUrlProject('https://github.com/owner/repo/')).toBe('owner/repo');
  });

  it('drops a trailing slash in an ssh URL', () => {
    expect(formatGitUrlProject('git@github.com:owner/repo/')).toBe('owner/repo');
  });

  it('ends the project path at a `/-/` suffix in an https URL', () => {
    expect(formatGitUrlProject('https://github.com/owner/repo/-/tree/main')).toBe('owner/repo');
  });

  it('ends the project path at a `/-/` suffix in an ssh URL', () => {
    expect(formatGitUrlProject('git@github.com:owner/repo/-/tree/main')).toBe('owner/repo');
  });

  it('returns a path with fewer than two parts unchanged in both spellings', () => {
    expect(formatGitUrlProject('git@github.com:repo.git')).toBe('git@github.com:repo.git');
    expect(formatGitUrlProject('git@github.com:/')).toBe('git@github.com:/');
    expect(formatGitUrlProject('https://github.com/repo.git')).toBe('https://github.com/repo.git');
  });

  it('formats the https and ssh spelling of a repository identically', () => {
    for (const path of ['owner/repo.git.git', 'owner/repo/', 'owner/repo/-/tree/main']) {
      expect(formatGitUrlProject(`https://github.com/${path}`)).toBe(
        formatGitUrlProject(`git@github.com:${path}`)
      );
    }
  });
});

describe('gitUrlRepoName', () => {
  it('extracts the repository name from https and ssh URLs', () => {
    expect(gitUrlRepoName('https://github.com/org/repo.git')).toBe('repo');
    expect(gitUrlRepoName('https://github.com/org/repo')).toBe('repo');
    expect(gitUrlRepoName('git@github.com:org/repo.git')).toBe('repo');
  });

  it('supports ssh:// URLs with and without a port', () => {
    expect(gitUrlRepoName('ssh://git@github.com/org/repo.git')).toBe('repo');
    expect(gitUrlRepoName('ssh://git@github.com:2222/org/repo.git')).toBe('repo');
  });

  it('uses the last segment of nested paths', () => {
    expect(gitUrlRepoName('https://gitlab.com/group/subgroup/project.git')).toBe('project');
    expect(gitUrlRepoName('git@gitlab.com:group/subgroup/project.git')).toBe('project');
  });

  it('decodes a percent-encoded repository name once', () => {
    expect(gitUrlRepoName('https://github.com/org/%E5%B1%B1%E7%94%B0-API.git')).toBe('山田-API');
    expect(gitUrlRepoName('https://github.com/org/50%2525-off.git')).toBe('50%25-off');
  });

  it('keeps a raw encoded segment that would decode to a control character', () => {
    expect(gitUrlRepoName('https://github.com/org/%00')).toBe('%00');
    expect(gitUrlRepoName('https://github.com/org/%0A')).toBe('%0A');
    expect(gitUrlRepoName('https://github.com/org/%00.git')).toBe('%00');
  });

  it('ignores trailing slashes and GitLab /-/ routes', () => {
    expect(gitUrlRepoName('https://github.com/org/repo/')).toBe('repo');
    expect(gitUrlRepoName('https://gitlab.com/group/project/-/tree/main')).toBe('project');
  });

  it('supports single-segment paths and strips .git in any case', () => {
    expect(gitUrlRepoName('https://example.com/path')).toBe('path');
    expect(gitUrlRepoName('https://github.com/org/repo.GIT')).toBe('repo');
  });

  it('returns null for non-URLs and empty names', () => {
    expect(gitUrlRepoName('owner/repo')).toBeNull();
    expect(gitUrlRepoName('')).toBeNull();
    expect(gitUrlRepoName('https://github.com/org/.git')).toBeNull();
  });
});
