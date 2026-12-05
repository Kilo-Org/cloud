import { isGitHubRepositoryAccessBlockedError } from './repository-access-blocked';

function githubError(status: number, message: string): Error & { status: number } {
  return Object.assign(new Error(message), { status });
}

describe('isGitHubRepositoryAccessBlockedError', () => {
  it('classifies the blocked-repository refusal GitHub answers with 403 or 451', () => {
    expect(
      isGitHubRepositoryAccessBlockedError(githubError(403, 'Repository access blocked'))
    ).toBe(true);
    expect(
      isGitHubRepositoryAccessBlockedError(githubError(451, 'Repository access blocked'))
    ).toBe(true);
  });

  it('classifies a 451 even when its message names the legal reason', () => {
    expect(
      isGitHubRepositoryAccessBlockedError(githubError(451, 'Unavailable For Legal Reasons'))
    ).toBe(true);
  });

  it('leaves rate limits and permission denials on 403 to the caller', () => {
    expect(
      isGitHubRepositoryAccessBlockedError(
        githubError(403, 'You have exceeded a secondary rate limit')
      )
    ).toBe(false);
    expect(
      isGitHubRepositoryAccessBlockedError(
        githubError(403, 'Resource not accessible by integration')
      )
    ).toBe(false);
  });

  it('does not classify another refusal or a value without a status', () => {
    expect(isGitHubRepositoryAccessBlockedError(githubError(404, 'Not Found'))).toBe(false);
    expect(isGitHubRepositoryAccessBlockedError(new Error('Repository access blocked'))).toBe(
      false
    );
    expect(isGitHubRepositoryAccessBlockedError(null)).toBe(false);
  });
});
