import { describe, test, expect } from '@jest/globals';
import {
  buildRepoBrowseUrl,
  detectGitPlatform,
  extractRepoFromGitUrl,
  findAllGitPlatformUrls,
} from './git-utils';

describe('buildRepoBrowseUrl', () => {
  test('GitHub HTTPS with .git', () => {
    expect(buildRepoBrowseUrl('https://github.com/owner/repo.git')).toBe(
      'https://github.com/owner/repo'
    );
  });

  test('GitHub HTTPS without .git', () => {
    expect(buildRepoBrowseUrl('https://github.com/owner/repo')).toBe(
      'https://github.com/owner/repo'
    );
  });

  test('GitHub SSH', () => {
    expect(buildRepoBrowseUrl('git@github.com:owner/repo.git')).toBe(
      'https://github.com/owner/repo'
    );
  });

  test('GitHub SSH without .git', () => {
    expect(buildRepoBrowseUrl('git@github.com:owner/repo')).toBe('https://github.com/owner/repo');
  });

  test('GitLab HTTPS', () => {
    expect(buildRepoBrowseUrl('https://gitlab.com/group/project.git')).toBe(
      'https://gitlab.com/group/project'
    );
  });

  test('GitLab nested groups', () => {
    expect(buildRepoBrowseUrl('https://gitlab.com/group/subgroup/project.git')).toBe(
      'https://gitlab.com/group/subgroup/project'
    );
  });

  test('GitLab SSH', () => {
    expect(buildRepoBrowseUrl('git@gitlab.com:group/project.git')).toBe(
      'https://gitlab.com/group/project'
    );
  });

  test('self-hosted HTTPS', () => {
    expect(buildRepoBrowseUrl('https://gitlab.mycompany.com/team/repo.git')).toBe(
      'https://gitlab.mycompany.com/team/repo'
    );
  });

  test('self-hosted SSH', () => {
    expect(buildRepoBrowseUrl('git@gitlab.mycompany.com:team/repo.git')).toBe(
      'https://gitlab.mycompany.com/team/repo'
    );
  });

  test('ssh:// URI format with .git', () => {
    expect(buildRepoBrowseUrl('ssh://git@github.com/owner/repo.git')).toBe(
      'https://github.com/owner/repo'
    );
  });

  test('ssh:// URI format without .git', () => {
    expect(buildRepoBrowseUrl('ssh://git@github.com/owner/repo')).toBe(
      'https://github.com/owner/repo'
    );
  });

  test('ssh:// URI format GitLab nested groups', () => {
    expect(buildRepoBrowseUrl('ssh://git@gitlab.com/group/subgroup/project.git')).toBe(
      'https://gitlab.com/group/subgroup/project'
    );
  });

  test('null returns undefined', () => {
    expect(buildRepoBrowseUrl(null)).toBeUndefined();
  });

  test('undefined returns undefined', () => {
    expect(buildRepoBrowseUrl(undefined)).toBeUndefined();
  });

  test('empty string returns undefined', () => {
    expect(buildRepoBrowseUrl('')).toBeUndefined();
  });
});

describe('detectGitPlatform', () => {
  test('GitHub HTTPS', () => {
    expect(detectGitPlatform('https://github.com/owner/repo.git')).toBe('github');
  });

  test('GitHub SSH', () => {
    expect(detectGitPlatform('git@github.com:owner/repo.git')).toBe('github');
  });

  test('GitLab HTTPS', () => {
    expect(detectGitPlatform('https://gitlab.com/group/project.git')).toBe('gitlab');
  });

  test('GitLab SSH', () => {
    expect(detectGitPlatform('git@gitlab.com:group/project.git')).toBe('gitlab');
  });

  test('self-hosted GitLab HTTPS returns undefined', () => {
    expect(detectGitPlatform('https://gitlab.mycompany.com/team/repo.git')).toBeUndefined();
  });

  test('self-hosted SSH returns undefined', () => {
    expect(detectGitPlatform('git@gitlab.mycompany.com:team/repo.git')).toBeUndefined();
  });

  test('GitHub ssh:// URI format', () => {
    expect(detectGitPlatform('ssh://git@github.com/owner/repo.git')).toBe('github');
  });

  test('GitLab ssh:// URI format', () => {
    expect(detectGitPlatform('ssh://git@gitlab.com/group/project.git')).toBe('gitlab');
  });

  test('Bitbucket HTTPS', () => {
    expect(detectGitPlatform('https://bitbucket.org/workspace/repo.git')).toBe('bitbucket');
  });

  test('Bitbucket SSH', () => {
    expect(detectGitPlatform('git@bitbucket.org:workspace/repo.git')).toBe('bitbucket');
  });

  test('Bitbucket browse URL', () => {
    expect(detectGitPlatform('https://bitbucket.org/workspace/repo/pull-requests/1')).toBe(
      'bitbucket'
    );
  });

  test('null returns undefined', () => {
    expect(detectGitPlatform(null)).toBeUndefined();
  });

  test('undefined returns undefined', () => {
    expect(detectGitPlatform(undefined)).toBeUndefined();
  });
});

describe('extractRepoFromGitUrl', () => {
  test('GitHub HTTPS with .git', () => {
    expect(extractRepoFromGitUrl('https://github.com/owner/repo.git')).toBe('owner/repo');
  });

  test('GitLab SSH nested groups', () => {
    expect(extractRepoFromGitUrl('git@gitlab.com:group/subgroup/project.git')).toBe(
      'group/subgroup/project'
    );
  });

  test('ssh:// URI format', () => {
    expect(extractRepoFromGitUrl('ssh://git@github.com/owner/repo.git')).toBe('owner/repo');
  });

  test('ssh:// URI format GitLab nested groups', () => {
    expect(extractRepoFromGitUrl('ssh://git@gitlab.com/group/subgroup/project.git')).toBe(
      'group/subgroup/project'
    );
  });

  test('GitHub issue URL extracts owner/repo', () => {
    expect(extractRepoFromGitUrl('https://github.com/owner/repo/issues/42')).toBe('owner/repo');
  });

  test('GitLab merge request URL extracts group/project', () => {
    expect(extractRepoFromGitUrl('https://gitlab.com/group/project/-/merge_requests/1')).toBe(
      'group/project'
    );
  });

  test('GitLab nested group merge request URL extracts full project path', () => {
    expect(
      extractRepoFromGitUrl('https://gitlab.com/group/subgroup/project/-/merge_requests/1')
    ).toBe('group/subgroup/project');
  });

  test('GitLab nested plain project URL extracts full project path', () => {
    expect(extractRepoFromGitUrl('https://gitlab.com/group/subgroup/project')).toBe(
      'group/subgroup/project'
    );
  });

  test('GitLab deeply nested group issue URL extracts full project path', () => {
    expect(extractRepoFromGitUrl('https://gitlab.com/a/b/c/project/-/issues/5')).toBe(
      'a/b/c/project'
    );
  });

  test('Bitbucket HTTPS extracts workspace/repo', () => {
    expect(extractRepoFromGitUrl('https://bitbucket.org/workspace/repo.git')).toBe(
      'workspace/repo'
    );
  });

  test('Bitbucket SSH extracts workspace/repo', () => {
    expect(extractRepoFromGitUrl('git@bitbucket.org:workspace/repo.git')).toBe('workspace/repo');
  });

  test('Bitbucket browse URL extracts workspace/repo', () => {
    expect(extractRepoFromGitUrl('https://bitbucket.org/workspace/repo/pull-requests/1')).toBe(
      'workspace/repo'
    );
  });

  test('decodes percent-encoded repository names once', () => {
    expect(extractRepoFromGitUrl('https://github.com/org/%E5%B1%B1%E7%94%B0-API.git')).toBe(
      'org/山田-API'
    );
    expect(extractRepoFromGitUrl('git@github.com:org/50%2525-off.git')).toBe('org/50%25-off');
  });

  test('strips trailing slashes and .git from SCP remotes', () => {
    expect(extractRepoFromGitUrl('git@github.com:owner/repo.git/')).toBe('owner/repo');
    expect(extractRepoFromGitUrl('git@github.com:owner/repo.git?ref=main')).toBe('owner/repo');
  });

  test('preserves nested self-hosted GitLab paths', () => {
    expect(extractRepoFromGitUrl('https://gitlab.mycompany.com/group/subgroup/project.git')).toBe(
      'group/subgroup/project'
    );
    expect(
      extractRepoFromGitUrl('https://gitlab.mycompany.com/group/subgroup/project/-/issues/5')
    ).toBe('group/subgroup/project');
  });

  test('null returns undefined', () => {
    expect(extractRepoFromGitUrl(null)).toBeUndefined();
  });
});

describe('findAllGitPlatformUrls', () => {
  test('extracts GitHub URL from plain text', () => {
    expect(findAllGitPlatformUrls('Fix https://github.com/owner/repo/issues/42 please')).toEqual([
      'https://github.com/owner/repo/issues/42',
    ]);
  });

  test('extracts GitLab URL', () => {
    expect(
      findAllGitPlatformUrls('See https://gitlab.com/group/project/-/merge_requests/1')
    ).toEqual(['https://gitlab.com/group/project/-/merge_requests/1']);
  });

  test('extracts Bitbucket URL', () => {
    expect(
      findAllGitPlatformUrls('See https://bitbucket.org/workspace/repo/pull-requests/1')
    ).toEqual(['https://bitbucket.org/workspace/repo/pull-requests/1']);
  });

  test('returns all URLs in order when multiple are present', () => {
    expect(findAllGitPlatformUrls('https://github.com/a/b and https://gitlab.com/c/d')).toEqual([
      'https://github.com/a/b',
      'https://gitlab.com/c/d',
    ]);
  });

  test('returns empty array when no platform URL is present', () => {
    expect(findAllGitPlatformUrls('Check https://example.com/foo')).toEqual([]);
  });

  test('handles URL inside markdown link', () => {
    expect(findAllGitPlatformUrls('[link](https://github.com/owner/repo)')).toEqual([
      'https://github.com/owner/repo',
    ]);
  });

  test('strips trailing period', () => {
    expect(findAllGitPlatformUrls('See https://github.com/owner/repo.')).toEqual([
      'https://github.com/owner/repo',
    ]);
  });

  test('strips trailing comma', () => {
    expect(findAllGitPlatformUrls('Check https://github.com/owner/repo, then do X')).toEqual([
      'https://github.com/owner/repo',
    ]);
  });

  test('handles empty string', () => {
    expect(findAllGitPlatformUrls('')).toEqual([]);
  });

  test('handles text with no URLs', () => {
    expect(findAllGitPlatformUrls('Just some plain text')).toEqual([]);
  });

  test('extracts multiple URLs from mixed platforms', () => {
    const text =
      'Fix https://github.com/org/frontend/issues/1, related to https://gitlab.com/org/backend/-/issues/5 and https://github.com/org/shared/pull/10';
    expect(findAllGitPlatformUrls(text)).toEqual([
      'https://github.com/org/frontend/issues/1',
      'https://gitlab.com/org/backend/-/issues/5',
      'https://github.com/org/shared/pull/10',
    ]);
  });
});

describe('mixed-case git URLs', () => {
  test('extractRepoFromGitUrl parses mixed-case hosts and .GIT suffixes', () => {
    expect(extractRepoFromGitUrl('https://GitHub.com/Org/Repo.GIT')).toBe('Org/Repo');
    expect(extractRepoFromGitUrl('git@GitHub.com:Org/Repo.GIT')).toBe('Org/Repo');
    expect(extractRepoFromGitUrl('ssh://git@GitHub.com/Org/Repo.GIT')).toBe('Org/Repo');
    expect(extractRepoFromGitUrl('https://GitLab.com/Group/Project.GIT')).toBe('Group/Project');
  });

  test('buildRepoBrowseUrl normalizes mixed-case hosts and .GIT suffixes', () => {
    expect(buildRepoBrowseUrl('https://GitHub.com/Org/Repo.GIT')).toBe(
      'https://github.com/Org/Repo'
    );
    expect(buildRepoBrowseUrl('git@GitHub.com:Org/Repo.GIT')).toBe('https://github.com/Org/Repo');
  });

  test('detectGitPlatform detects mixed-case hosts', () => {
    expect(detectGitPlatform('git@GitHub.com:Org/Repo.GIT')).toBe('github');
    expect(detectGitPlatform('https://GitHub.com/Org/Repo.GIT')).toBe('github');
    expect(detectGitPlatform('https://GitLab.com/Group/Project.GIT')).toBe('gitlab');
    expect(detectGitPlatform('https://BitBucket.org/Workspace/Repo.GIT')).toBe('bitbucket');
  });
});

describe('canonical git URL edge cases', () => {
  test('buildRepoBrowseUrl preserves raw percent-encoded path segments', () => {
    expect(buildRepoBrowseUrl('https://github.com/org/my%20repo.git')).toBe(
      'https://github.com/org/my%20repo'
    );
    expect(buildRepoBrowseUrl('https://github.com/org/a%23b%3Fc.git')).toBe(
      'https://github.com/org/a%23b%3Fc'
    );
    expect(buildRepoBrowseUrl('https://gitlab.com/group/sub/project/-/tree/main')).toBe(
      'https://gitlab.com/group/sub/project'
    );
    expect(buildRepoBrowseUrl('https://github.com/owner/repo/issues/42')).toBe(
      'https://github.com/owner/repo'
    );
    expect(buildRepoBrowseUrl('https://github.com/owner/.git')).toBeUndefined();
  });

  test('extractRepoFromGitUrl rejects malformed inputs and dangling suffixes', () => {
    expect(extractRepoFromGitUrl('https://github.com/owner/repo with space')).toBeUndefined();
    expect(extractRepoFromGitUrl('https://github.com/owner/re%2fpo.git')).toBeUndefined();
    expect(extractRepoFromGitUrl('https://github.com/owner/../repo.git')).toBeUndefined();
    expect(extractRepoFromGitUrl('https://github.com/owner/.git')).toBeUndefined();
    expect(extractRepoFromGitUrl('https://gitlab.com/group/project/.git')).toBeUndefined();
    expect(extractRepoFromGitUrl('https://github.com/org/%ZZ-repo.git')).toBe('org/%ZZ-repo');
    expect(extractRepoFromGitUrl('https://gitlab.self-hosted.test/group/sub/project.git')).toBe(
      'group/sub/project'
    );
  });

  test('detectGitPlatform recognizes www.github.com and gitlab.com subdomains', () => {
    expect(detectGitPlatform('https://www.github.com/org/repo')).toBe('github');
    expect(detectGitPlatform('https://sub.gitlab.com/group/project')).toBe('gitlab');
    expect(detectGitPlatform('https://gitlab.self-hosted.test/group/project')).toBeUndefined();
    expect(detectGitPlatform('https://github.com/owner/repo with space')).toBeUndefined();
  });
});

describe('incremental git URL matching', () => {
  test('reuses cached matches for edits and matches a full scan exactly', async () => {
    const {
      findGitPlatformUrlMatches,
      findAllGitPlatformUrls,
      GIT_PLATFORM_URL_SCAN_TTL_MS,
      updateGitPlatformUrlMatches,
    } = await import('./git-utils');
    const first = 'Open https://github.com/acme/repo and mention the team.';
    const initial = updateGitPlatformUrlMatches(null, first, 1_000);
    expect(initial.fullScan).toBe(true);
    expect(initial.matches).toEqual(findGitPlatformUrlMatches(first));

    let cache = { prompt: first, matches: initial.matches, updatedAt: 1_000 };
    const edits = [
      'Open https://github.com/acme/repo and mention the whole team.',
      'Open https://github.com/acme/repository and mention the whole team.',
      'Open https://github.com/acme/repo two and mention the whole team.',
      'Open https://gitlab.com/group/project.git and https://github.com/acme/repo.',
      'Open https://gitlab.com/group/project.git and https://github.com/acme/repo',
      'Open https://gitlab.com/group/project.git and https://github.com/acme/repo, thanks!',
      'Open https://gitlab.com/group/project.git and https://github.com/acme/repo, thanks',
      'See https://bitbucket.org/team/thing/issues/1) and https://github.com/acme/repo.',
    ];

    let now = 1_000;
    for (const next of edits) {
      now += 25;
      const result = updateGitPlatformUrlMatches(cache, next, now);
      expect(result.fullScan).toBe(false);
      expect(result.matches).toEqual(findGitPlatformUrlMatches(next));
      expect(result.matches.map(match => match.url)).toEqual(findAllGitPlatformUrls(next));
      cache = { prompt: next, matches: result.matches, updatedAt: now };
    }

    const expired = updateGitPlatformUrlMatches(
      cache,
      `${cache.prompt}!`,
      now + GIT_PLATFORM_URL_SCAN_TTL_MS + 1
    );
    expect(expired.fullScan).toBe(true);
    expect(expired.matches).toEqual(findGitPlatformUrlMatches(`${cache.prompt}!`));
  });

  test('preserves first URL precedence and strips trailing punctuation', async () => {
    const { findAllGitPlatformUrls } = await import('./git-utils');
    expect(
      findAllGitPlatformUrls(
        'See https://github.com/acme/one, then https://github.com/acme/two.) and https://gitlab.com/a/b!'
      )
    ).toEqual([
      'https://github.com/acme/one',
      'https://github.com/acme/two',
      'https://gitlab.com/a/b',
    ]);
  });
});
