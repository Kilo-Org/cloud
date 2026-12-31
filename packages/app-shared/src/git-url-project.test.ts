import { describe, expect, it } from 'vitest';

import {
  buildRepoBrowseUrl,
  detectGitPlatform,
  extractRepoFromGitUrl,
  formatGitUrlProject,
  parseGitRemoteUrl,
  repositoryIdentityKey,
  repositoryNameFromGitUrl,
} from './git-url-project';

describe('repositoryIdentityKey', () => {
  it('keeps the platform as part of the key', () => {
    expect(repositoryIdentityKey({ platform: 'github', fullName: 'acme/widgets' })).not.toBe(
      repositoryIdentityKey({ platform: 'gitlab', fullName: 'acme/widgets' })
    );
  });

  it('trims and lowercases GitHub and GitLab names', () => {
    expect(repositoryIdentityKey({ platform: 'github', fullName: '  Acme/Widgets  ' })).toBe(
      repositoryIdentityKey({ platform: 'github', fullName: 'acme/widgets' })
    );
    expect(repositoryIdentityKey({ platform: 'gitlab', fullName: '  Group/Project  ' })).toBe(
      repositoryIdentityKey({ platform: 'gitlab', fullName: 'group/project' })
    );
  });

  it('uses the trimmed and lowercased Bitbucket UUID pair independent of the name', () => {
    const workspaceUuid = 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA';
    const repositoryUuid = 'BBBBBBBB-BBBB-4BBB-8BBB-BBBBBBBBBBBB';
    expect(
      repositoryIdentityKey({
        platform: 'bitbucket',
        workspaceUuid: `  ${workspaceUuid}  `,
        repositoryUuid: `  ${repositoryUuid}  `,
      })
    ).toBe(
      repositoryIdentityKey({
        platform: 'bitbucket',
        workspaceUuid: workspaceUuid.toLowerCase(),
        repositoryUuid: repositoryUuid.toLowerCase(),
      })
    );
  });
});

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

describe('parseGitRemoteUrl', () => {
  it('parses protocol and SCP remotes into raw and decoded segments', () => {
    const parsed = parseGitRemoteUrl('https://github.com/org/my%20repo.git/?tab=readme#top');
    expect(parsed).toMatchObject({
      protocol: 'https:',
      host: 'github.com',
      origin: 'https://github.com',
      rawSegments: ['org', 'my%20repo.git'],
      decodedSegments: ['org', 'my repo.git'],
      projectSegments: ['org', 'my repo.git'],
    });
    expect(parseGitRemoteUrl('git@github.com:Org/Repo.GIT/')).toMatchObject({
      protocol: 'scp',
      host: 'github.com',
      rawSegments: ['Org', 'Repo.GIT'],
    });
  });

  it('rejects malformed authority, scheme, whitespace, backslash, dot, and encoded separator inputs', () => {
    expect(parseGitRemoteUrl('')).toBeNull();
    expect(parseGitRemoteUrl('ftp://github.com/org/repo')).toBeNull();
    expect(parseGitRemoteUrl('https:///org/repo')).toBeNull();
    expect(parseGitRemoteUrl('https://github.com:bad/org/repo')).toBeNull();
    expect(parseGitRemoteUrl('https://github.com/org/repo with space')).toBeNull();
    expect(parseGitRemoteUrl('https://github.com\\org\\repo')).toBeNull();
    expect(parseGitRemoteUrl('https://github.com/org/../repo')).toBeNull();
    expect(parseGitRemoteUrl('https://github.com/org/%2e%2e/repo')).toBeNull();
    expect(parseGitRemoteUrl('https://github.com/org/re%2fpo')).toBeNull();
    expect(parseGitRemoteUrl('https://github.com/org/re%5cpo')).toBeNull();
  });
});

describe('extractRepoFromGitUrl', () => {
  it('preserves case, decodes once, and strips one suffix from the final segment', () => {
    expect(extractRepoFromGitUrl('https://github.com/Org/Repo.GIT/')).toBe('Org/Repo');
    expect(extractRepoFromGitUrl('git@github.com:Org/Repo.git?ref=main')).toBe('Org/Repo');
    expect(extractRepoFromGitUrl('https://github.com/org/50%2525-off.git')).toBe('org/50%25-off');
    expect(extractRepoFromGitUrl('https://github.com/org/%ZZ-repo.git')).toBe('org/%ZZ-repo');
  });

  it('returns undefined for non-URLs, short paths, malformed inputs, and dangling .git segments', () => {
    expect(extractRepoFromGitUrl('org/repo')).toBeUndefined();
    expect(extractRepoFromGitUrl('https://github.com/onlyone')).toBeUndefined();
    expect(extractRepoFromGitUrl('https://github.com/owner/.git')).toBeUndefined();
    expect(extractRepoFromGitUrl('https://gitlab.com/group/project/.git')).toBeUndefined();
    expect(extractRepoFromGitUrl('https://github.com/owner/re%2fpo.git')).toBeUndefined();
    expect(extractRepoFromGitUrl('https://github.com/owner/repo with space')).toBeUndefined();
  });

  it('keeps nested GitLab groups and stops before a resource suffix', () => {
    expect(extractRepoFromGitUrl('https://gitlab.com/group/sub/project.git')).toBe(
      'group/sub/project'
    );
    expect(extractRepoFromGitUrl('https://gitlab.com/group/sub/project/-/issues/5')).toBe(
      'group/sub/project'
    );
    expect(extractRepoFromGitUrl('https://gitlab.self-hosted.test/group/sub/project.git')).toBe(
      'group/sub/project'
    );
  });

  it('truncates GitHub and Bitbucket browse paths to two segments', () => {
    expect(extractRepoFromGitUrl('https://github.com/owner/repo/issues/42')).toBe('owner/repo');
    expect(extractRepoFromGitUrl('https://bitbucket.org/ws/repo/pull-requests/1')).toBe('ws/repo');
  });
});

describe('buildRepoBrowseUrl', () => {
  it('preserves percent-encoded segments instead of decoding them into the URL', () => {
    expect(buildRepoBrowseUrl('https://github.com/org/my%20repo.git')).toBe(
      'https://github.com/org/my%20repo'
    );
    expect(buildRepoBrowseUrl('https://github.com/org/a%23b.git')).toBe(
      'https://github.com/org/a%23b'
    );
    expect(buildRepoBrowseUrl('https://github.com/org/a%3Fb.git')).toBe(
      'https://github.com/org/a%3Fb'
    );
    expect(buildRepoBrowseUrl('https://github.com/org/50%2525-off.git')).toBe(
      'https://github.com/org/50%2525-off'
    );
  });

  it('derives provider-specific browse paths and rejects dangling suffixes', () => {
    expect(buildRepoBrowseUrl('git@GitHub.com:Org/Repo.GIT/')).toBe('https://github.com/Org/Repo');
    expect(buildRepoBrowseUrl('https://github.com/owner/repo/issues/42')).toBe(
      'https://github.com/owner/repo'
    );
    expect(buildRepoBrowseUrl('https://bitbucket.org/ws/repo/pull-requests/1')).toBe(
      'https://bitbucket.org/ws/repo'
    );
    expect(buildRepoBrowseUrl('https://gitlab.com/group/sub/project/-/merge_requests/1')).toBe(
      'https://gitlab.com/group/sub/project'
    );
    expect(buildRepoBrowseUrl('https://gitlab.self-hosted.test/group/sub/project.git')).toBe(
      'https://gitlab.self-hosted.test/group/sub/project'
    );
    expect(buildRepoBrowseUrl('https://github.com/owner/repo.git?tab=readme#top')).toBe(
      'https://github.com/owner/repo'
    );
    expect(buildRepoBrowseUrl('https://github.com/owner/.git')).toBeUndefined();
    expect(buildRepoBrowseUrl('https://gitlab.com/group/project/.git')).toBeUndefined();
    expect(buildRepoBrowseUrl('not a url')).toBeUndefined();
  });
});

describe('detectGitPlatform', () => {
  it('classifies known hosts and configured or self-hosted GitLab hosts', () => {
    expect(detectGitPlatform('https://www.github.com/org/repo')).toBe('github');
    expect(detectGitPlatform('https://bitbucket.org/ws/repo')).toBe('bitbucket');
    expect(detectGitPlatform('https://sub.gitlab.com/group/project')).toBe('gitlab');
    expect(detectGitPlatform('https://gitlab.example.test/group/project')).toBeUndefined();
    expect(
      detectGitPlatform('https://gitlab.example.test/group/project', {
        gitlabInstanceUrl: 'https://gitlab.example.test',
      })
    ).toBe('gitlab');
    expect(
      detectGitPlatform('https://code.example.test/group/project', {
        gitlabInstanceUrl: 'https://gitlab.example.test',
      })
    ).toBeUndefined();
    expect(
      detectGitPlatform('https://my-gitlab.test/group/project', {
        includeSelfHostedGitLab: true,
      })
    ).toBe('gitlab');
    expect(detectGitPlatform('https://my-gitlab.test/group/project')).toBeUndefined();
  });

  it('returns undefined for missing or malformed URLs', () => {
    expect(detectGitPlatform('')).toBeUndefined();
    expect(detectGitPlatform('org/repo')).toBeUndefined();
    expect(detectGitPlatform('https://github.com/owner/repo with space')).toBeUndefined();
  });
});

describe('repositoryNameFromGitUrl (dangling suffix)', () => {
  it('returns the input unchanged when the final segment is only .git', () => {
    expect(repositoryNameFromGitUrl('https://github.com/owner/.git')).toBe(
      'https://github.com/owner/.git'
    );
    expect(repositoryNameFromGitUrl('https://gitlab.com/group/.git')).toBe(
      'https://gitlab.com/group/.git'
    );
  });

  it('decodes an encoded separator in the final segment for display', () => {
    const url = 'https://github.com/org/a%2Fb.git';
    expect(repositoryNameFromGitUrl(url)).toBe('a/b');
    expect(parseGitRemoteUrl(url)).toBeNull();
  });
});
