import { describe, expect, it } from 'vitest';
import { getGitHubTaskArchive } from './github-task-archive.js';

const archive = { owner: 'acme', repository: 'repo', format: 'tar' as const };
describe('GitHub task archive URLs', () => {
  it.each(['tarball', 'zipball'])('recognizes the authenticated %s endpoint', format => {
    expect(
      getGitHubTaskArchive(
        new URL(`https://api.github.com/repos/Acme/Repo/${format}/refs/heads/main`)
      )
    ).toEqual({ ...archive, format: format === 'tarball' ? 'tar' : 'zip' });
  });
  it.each([
    'http://api.github.com/repos/acme/repo/tarball/main',
    'https://api.github.com.evil.example/repos/acme/repo/tarball/main',
    'https://user:password@api.github.com/repos/acme/repo/tarball/main',
    'https://api.github.com/repos/acme/repo/tarball/main?token=synthetic',
    'https://api.github.com/repos/acme/repo/tarball/main#fragment',
    'https://api.github.com/repos/acme/repo/contents/file',
  ])('rejects an unsupported archive endpoint %s', value => {
    expect(getGitHubTaskArchive(new URL(value))).toBeUndefined();
  });
});
