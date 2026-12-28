import { describe, expect, it } from 'vitest';
import { buildGitHubRepositoryApiUrl, resolveGitHubApiBaseUrl } from './github-api-url.js';

describe('resolveGitHubApiBaseUrl', () => {
  it('defaults to the public GitHub API when unset, empty, or whitespace-only', () => {
    expect(resolveGitHubApiBaseUrl()).toBe('https://api.github.com');
    expect(resolveGitHubApiBaseUrl('')).toBe('https://api.github.com');
    expect(resolveGitHubApiBaseUrl('   ')).toBe('https://api.github.com');
    expect(resolveGitHubApiBaseUrl('///')).toBe('https://api.github.com');
  });

  it('trims and strips trailing slashes from a configured base URL', () => {
    expect(resolveGitHubApiBaseUrl(' https://api.github.example.test/// ')).toBe(
      'https://api.github.example.test'
    );
  });
});

describe('buildGitHubRepositoryApiUrl', () => {
  it('uses the default base URL when no override is configured', () => {
    expect(buildGitHubRepositoryApiUrl('acme', 'repo')).toBe(
      'https://api.github.com/repos/acme/repo'
    );
  });

  it('honors a configured base URL and encodes path segments', () => {
    expect(buildGitHubRepositoryApiUrl('acme', 'repo', 'https://api.github.example.test/')).toBe(
      'https://api.github.example.test/repos/acme/repo'
    );
    expect(
      buildGitHubRepositoryApiUrl('acme/team', 'repo', 'https://api.github.example.test')
    ).toBe('https://api.github.example.test/repos/acme%2Fteam/repo');
  });
});
