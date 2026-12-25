import { afterEach, describe, expect, it, jest } from '@jest/globals';
import type * as GitHubPrReviewClient from './client';

const originalApiBaseUrl = process.env.GITHUB_API_BASE_URL;

afterEach(() => {
  if (originalApiBaseUrl === undefined) {
    delete process.env.GITHUB_API_BASE_URL;
  } else {
    process.env.GITHUB_API_BASE_URL = originalApiBaseUrl;
  }
  jest.resetModules();
});

async function loadClient(): Promise<typeof GitHubPrReviewClient> {
  let client: typeof GitHubPrReviewClient | undefined;
  await jest.isolateModulesAsync(async () => {
    client = await import('./client');
  });
  if (client === undefined) throw new Error('module did not load');
  return client;
}

describe('GitHub PR review client API base URL', () => {
  it.each([
    ['unset', undefined],
    ['empty', ''],
    ['whitespace-only', '   '],
    ['slash-only', '///'],
  ])('falls back to api.github.com when GITHUB_API_BASE_URL is %s', async (_label, value) => {
    if (value === undefined) {
      delete process.env.GITHUB_API_BASE_URL;
    } else {
      process.env.GITHUB_API_BASE_URL = value;
    }

    const client = await loadClient();

    expect(client.GITHUB_API_BASE_URL).toBe('https://api.github.com');
    const octokit = client.createGitHubPrReviewOctokit('synthetic-token');
    expect(octokit.request.endpoint.DEFAULTS.baseUrl).toBe('https://api.github.com');
  });

  it('trims whitespace and strips trailing slashes from a configured base URL', async () => {
    process.env.GITHUB_API_BASE_URL = '  https://github.example.test///  ';

    const client = await loadClient();

    expect(client.GITHUB_API_BASE_URL).toBe('https://github.example.test');
    const octokit = client.createGitHubPrReviewOctokit('synthetic-token');
    expect(octokit.request.endpoint.DEFAULTS.baseUrl).toBe('https://github.example.test');
  });
});
