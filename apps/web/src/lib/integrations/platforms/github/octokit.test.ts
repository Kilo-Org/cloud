const mockOctokitConstructor = jest.fn();

jest.mock('@octokit/rest', () => ({
  Octokit: jest.fn().mockImplementation((options: unknown) => {
    mockOctokitConstructor(options);
    return {};
  }),
}));

import type { GitHubEgressFetch } from '@kilocode/github-egress-client';
import { createGitHubOctokit } from './octokit';

const egress: GitHubEgressFetch = async () => Response.json({});

describe('createGitHubOctokit', () => {
  beforeEach(() => {
    mockOctokitConstructor.mockClear();
  });

  it('keeps the direct path when no egress is given', () => {
    createGitHubOctokit({ auth: 'installation-token' });

    expect(mockOctokitConstructor).toHaveBeenCalledWith({
      auth: 'installation-token',
      log: expect.any(Object),
    });
  });

  it('adds the egress fetch to the request defaults', () => {
    createGitHubOctokit({ auth: 'installation-token', egress });

    expect(mockOctokitConstructor).toHaveBeenCalledWith({
      auth: 'installation-token',
      request: { fetch: egress },
      log: expect.any(Object),
    });
  });

  it('keeps the caller deadline beside the egress fetch', () => {
    const signal = new AbortController().signal;
    createGitHubOctokit({ auth: 'installation-token', egress, signal });

    expect(mockOctokitConstructor).toHaveBeenCalledWith({
      auth: 'installation-token',
      request: { fetch: egress, signal },
      log: expect.any(Object),
    });
  });

  it('silences every log level so request failures never reach the console', () => {
    const consoleMethods = ['debug', 'info', 'log', 'warn', 'error', 'trace'] as const;
    const consoleSpies = consoleMethods.map(method =>
      jest.spyOn(console, method).mockImplementation(() => {})
    );

    try {
      createGitHubOctokit({ auth: 'installation-token' });

      const options = mockOctokitConstructor.mock.calls[0]?.[0] as {
        log: Record<string, (...args: unknown[]) => unknown>;
      };
      expect(Object.keys(options.log).sort()).toEqual(['debug', 'error', 'info', 'warn']);
      for (const method of Object.values(options.log)) {
        expect(method('synthetic request failure', { detail: 'ignored' })).toBeUndefined();
      }
      for (const spy of consoleSpies) {
        expect(spy).not.toHaveBeenCalled();
      }
    } finally {
      for (const spy of consoleSpies) spy.mockRestore();
    }
  });

  it('builds an unauthenticated request client for the installation token mint', () => {
    createGitHubOctokit({ egress });

    expect(mockOctokitConstructor).toHaveBeenCalledWith({
      request: { fetch: egress },
      log: expect.any(Object),
    });
  });
});
