import { describe, expect, it } from 'vitest';

import {
  detectGitUrlPlatform,
  formatGitUrlProject,
  parseGitUrlLocation,
  parseGitUrlProject,
  repositoryNameFromGitUrl,
} from './git-url-project';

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

  it('strips a case-insensitive `.git` suffix', () => {
    expect(formatGitUrlProject('https://github.com/owner/repo.GIT')).toBe('owner/repo');
    expect(formatGitUrlProject('git@github.com:owner/repo.Git')).toBe('owner/repo');
  });
});

describe('parseGitUrlProject', () => {
  it('parses scp and protocol URLs through one pipeline', () => {
    expect(parseGitUrlProject('https://github.com/Owner/Repo.GIT/')).toBe('Owner/Repo');
    expect(parseGitUrlProject('git@github.com:Owner/Repo.GIT/')).toBe('Owner/Repo');
    expect(parseGitUrlProject('ssh://git@github.com/Owner/Repo.git?ref=main#top')).toBe(
      'Owner/Repo'
    );
  });

  it('decodes each segment once and strips only one .git suffix', () => {
    expect(parseGitUrlProject('https://github.com/org/%E5%B1%B1%E7%94%B0-API.git.git')).toBe(
      'org/山田-API.git'
    );
    expect(parseGitUrlProject('https://github.com/org/50%2525-off.git')).toBe('org/50%25-off');
  });

  it('slices GitHub and Bitbucket browse paths to the first two project segments', () => {
    expect(parseGitUrlProject('https://github.com/owner/repo/issues/42')).toBe('owner/repo');
    expect(parseGitUrlProject('https://www.github.com/owner/repo/pull/1')).toBe('owner/repo');
    expect(parseGitUrlProject('https://bitbucket.org/workspace/repo/pull-requests/1')).toBe(
      'workspace/repo'
    );
  });

  it('keeps nested paths for GitLab and self-hosted hosts until a dash marker', () => {
    expect(parseGitUrlProject('https://gitlab.com/group/subgroup/project/-/issues/5')).toBe(
      'group/subgroup/project'
    );
    expect(parseGitUrlProject('https://gitlab.example.com/team/subteam/project.git')).toBe(
      'team/subteam/project'
    );
  });

  it('returns null for non-URLs and paths with fewer than two segments', () => {
    expect(parseGitUrlProject('owner/repo')).toBeNull();
    expect(parseGitUrlProject('https://github.com/owner')).toBeNull();
    expect(parseGitUrlProject('git@github.com:/')).toBeNull();
  });

  it('applies path limits after percent-decoding so separators cannot leak through', () => {
    expect(parseGitUrlProject('https://github.com/owner/repo%2Fissues')).toBe('owner/repo');
    expect(parseGitUrlProject('https://github.com/%2F/repo')).toBeNull();
    expect(repositoryNameFromGitUrl('https://gitlab.com/group/project%2F-%2Fissues')).toBe(
      'project'
    );
  });

  it('rejects dot segments in raw and percent-encoded paths', () => {
    expect(parseGitUrlProject('https://github.com/owner/../repo')).toBeNull();
    expect(parseGitUrlProject('https://github.com/owner/%2e%2e/repo')).toBeNull();
    expect(formatGitUrlProject('https://github.com/owner/../repo')).toBe(
      'https://github.com/owner/../repo'
    );
  });
});

describe('parseGitUrlLocation', () => {
  it('extracts normalized host, port, protocol, and raw path', () => {
    expect(parseGitUrlLocation('https://GitHub.com:8443/Owner/Repo.git?tab=readme#top')).toEqual({
      protocol: 'https',
      host: 'github.com',
      port: '8443',
      path: 'Owner/Repo.git',
    });
    expect(parseGitUrlLocation('git@GitLab.com:Group/Sub/Project.git')).toEqual({
      protocol: null,
      host: 'gitlab.com',
      port: null,
      path: 'Group/Sub/Project.git',
    });
  });

  it('returns null for non-URL values', () => {
    expect(parseGitUrlLocation('owner/repo')).toBeNull();
    expect(parseGitUrlLocation('')).toBeNull();
  });

  it('rejects backslashes, whitespace, and malformed authorities', () => {
    expect(parseGitUrlLocation('https://evil.example\\@github.com/owner/repo')).toBeNull();
    expect(parseGitUrlLocation('https://evil.example @github.com/owner/repo')).toBeNull();
    expect(parseGitUrlLocation('https://github.com:abc/owner/repo')).toBeNull();
    expect(detectGitUrlPlatform('https://evil.example\\@github.com/owner/repo')).toBeUndefined();
  });
});

describe('detectGitUrlPlatform', () => {
  it('maps only public hosts and leaves self-hosted hosts undefined', () => {
    expect(detectGitUrlPlatform('git@GitHub.com:Owner/Repo.GIT')).toBe('github');
    expect(detectGitUrlPlatform('https://www.github.com/Owner/Repo')).toBe('github');
    expect(detectGitUrlPlatform('https://GitLab.com/Group/Project')).toBe('gitlab');
    expect(detectGitUrlPlatform('https://bitbucket.org/workspace/repo')).toBe('bitbucket');
    expect(detectGitUrlPlatform('https://gitlab.example.com/group/project')).toBeUndefined();
    expect(detectGitUrlPlatform('not-a-url')).toBeUndefined();
    expect(detectGitUrlPlatform(null)).toBeUndefined();
  });
});

describe('repositoryNameFromGitUrl', () => {
  it('extracts the final repository segment from protocol and scp-style URLs', () => {
    expect(repositoryNameFromGitUrl('https://github.com/owner/repo.git')).toBe('repo');
    expect(repositoryNameFromGitUrl('git@github.com:owner/repo.git')).toBe('repo');
    expect(repositoryNameFromGitUrl('ssh://git@github.com/owner/repo.git')).toBe('repo');
  });

  it('ends the path at a GitLab dash resource segment', () => {
    expect(repositoryNameFromGitUrl('https://gitlab.com/group/team/project/-/tree/main')).toBe(
      'project'
    );
    expect(repositoryNameFromGitUrl('git@gitlab.com:group/project/-/issues')).toBe('project');
  });

  it('keeps the full repository path before choosing the final segment', () => {
    expect(repositoryNameFromGitUrl('https://github.com/org/team/subteam/project.git')).toBe(
      'project'
    );
    expect(repositoryNameFromGitUrl('git@github.com:22/user/repo.git')).toBe('repo');
  });

  it('decodes segments once and keeps malformed escapes raw', () => {
    expect(repositoryNameFromGitUrl('https://github.com/org/%E5%B1%B1%E7%94%B0-API.git')).toBe(
      '山田-API'
    );
    expect(repositoryNameFromGitUrl('https://github.com/org/50%2525-off.git')).toBe('50%25-off');
    expect(repositoryNameFromGitUrl('https://github.com/org/%ZZ-repo.git')).toBe('%ZZ-repo');
  });

  it('strips one case-insensitive `.git` suffix', () => {
    expect(repositoryNameFromGitUrl('https://github.com/owner/repo.GIT')).toBe('repo');
    expect(repositoryNameFromGitUrl('https://github.com/owner/repo.git.git')).toBe('repo.git');
  });

  it('ends the path at query strings and fragments', () => {
    expect(repositoryNameFromGitUrl('https://github.com/owner/repo.git?ref=main')).toBe('repo');
    expect(repositoryNameFromGitUrl('https://github.com/owner/repo#install')).toBe('repo');
  });

  it('returns non-URL values and malformed whitespace values unchanged', () => {
    expect(repositoryNameFromGitUrl('owner/repo')).toBe('owner/repo');
    expect(repositoryNameFromGitUrl('repo')).toBe('repo');
    expect(repositoryNameFromGitUrl('https://github.com/owner/repo ')).toBe(
      'https://github.com/owner/repo '
    );
    expect(repositoryNameFromGitUrl('git@github.com:owner/repo ')).toBe(
      'git@github.com:owner/repo '
    );
  });
});
