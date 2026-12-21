import { classifyGitHubHttpError, classifyGitHubGraphQlErrors } from './errors';

function httpError(
  status: number,
  message: string,
  options?: {
    headers?: Record<string, string>;
    data?: unknown;
  }
): Error & {
  status: number;
  response?: { headers?: Record<string, string>; data?: unknown };
} {
  const err = new Error(message) as Error & {
    status: number;
    response?: { headers?: Record<string, string>; data?: unknown };
  };
  err.status = status;
  if (options?.headers || options?.data !== undefined) {
    err.response = {
      ...(options.headers ? { headers: options.headers } : {}),
      ...(options.data !== undefined ? { data: options.data } : {}),
    };
  }
  return err;
}

describe('classifyGitHubHttpError', () => {
  it('maps 404 to NOT_FOUND with the documented message', () => {
    const result = classifyGitHubHttpError(httpError(404, 'Not Found'));
    expect(result.code).toBe('NOT_FOUND');
    expect(result.message).toBe(
      "PR not found, you don't have access, or the Kilo GitHub App isn't installed for this repository"
    );
  });

  it('maps 401 to PRECONDITION_FAILED with the reconnect message', () => {
    const result = classifyGitHubHttpError(httpError(401, 'Bad credentials'));
    expect(result.code).toBe('PRECONDITION_FAILED');
    expect(result.message).toBe('GitHub connection is no longer valid — reconnect');
  });

  const NOW = 1_700_000_000_000;

  it('maps 403 with x-ratelimit-remaining:0 to TOO_MANY_REQUESTS with an absolute reset epoch', () => {
    const resetSeconds = Math.floor(NOW / 1000) + 600;
    const result = classifyGitHubHttpError(
      httpError(403, 'API rate limit exceeded', {
        headers: {
          'x-ratelimit-remaining': '0',
          'x-ratelimit-reset': String(resetSeconds),
        },
      }),
      NOW
    );
    expect(result.code).toBe('TOO_MANY_REQUESTS');
    // Absolute epoch (ms), not a relative delay.
    expect(result.retryAfterEpochMs).toBe(resetSeconds * 1000);
    expect(result.message).toMatch(/Try again in about 10 minutes/);
  });

  it('maps 403 retry-after (delta seconds) to an absolute epoch relative to now', () => {
    const result = classifyGitHubHttpError(
      httpError(403, 'Secondary rate limit', { headers: { 'retry-after': '120' } }),
      NOW
    );
    expect(result.code).toBe('TOO_MANY_REQUESTS');
    expect(result.retryAfterEpochMs).toBe(NOW + 120_000);
  });

  it('maps 429 to TOO_MANY_REQUESTS regardless of headers', () => {
    const result = classifyGitHubHttpError(httpError(429, 'Too Many Requests'));
    expect(result.code).toBe('TOO_MANY_REQUESTS');
  });

  it('maps integration-access 403 to FORBIDDEN with actionable install message', () => {
    const result = classifyGitHubHttpError(
      httpError(403, 'Resource not accessible by integration')
    );
    expect(result.code).toBe('FORBIDDEN');
    expect(result.message).toBe(
      "The Kilo GitHub App can't write to this repository. An owner of the repository's organization must install the Kilo app (or approve its updated permissions), then try again."
    );
  });

  it('maps other non-rate-limit 403 to FORBIDDEN preserving GitHub message', () => {
    const result = classifyGitHubHttpError(
      httpError(403, 'Repository was archived so is read-only.')
    );
    expect(result.code).toBe('FORBIDDEN');
    expect(result.message).toBe('Repository was archived so is read-only.');
  });

  it('uses the FORBIDDEN fallback message for empty-message 403 responses', () => {
    const result = classifyGitHubHttpError(httpError(403, ''));
    expect(result.code).toBe('FORBIDDEN');
    expect(result.message).toBe('You do not have permission to perform this action on this PR');
  });

  it('prefers rate-limit classification over integration-access wording on 403', () => {
    const resetSeconds = Math.floor(NOW / 1000) + 60;
    const result = classifyGitHubHttpError(
      httpError(403, 'Resource not accessible by integration', {
        headers: {
          'x-ratelimit-remaining': '0',
          'x-ratelimit-reset': String(resetSeconds),
        },
      }),
      NOW
    );
    expect(result.code).toBe('TOO_MANY_REQUESTS');
    expect(result.retryAfterEpochMs).toBe(resetSeconds * 1000);
  });

  it('maps 422 lock-prevents-review to FORBIDDEN with archived read-only message', () => {
    const result = classifyGitHubHttpError(
      httpError(422, 'Unprocessable Entity', {
        data: { message: 'Unprocessable Entity', errors: ['lock prevents review'] },
      })
    );
    expect(result.code).toBe('FORBIDDEN');
    expect(result.message).toBe('Repository was archived so is read-only.');
  });

  it('maps 422 with archived message in body to FORBIDDEN with canonical archived message', () => {
    const result = classifyGitHubHttpError(
      httpError(422, 'Repository was archived so is read-only.')
    );
    expect(result.code).toBe('FORBIDDEN');
    expect(result.message).toBe('Repository was archived so is read-only.');
  });

  it('maps 422 stale line comment shape to BAD_REQUEST', () => {
    const result = classifyGitHubHttpError(
      httpError(422, 'Validation Failed: "path" wasn\'t supplied')
    );
    expect(result.code).toBe('BAD_REQUEST');
    expect(result.message).toContain("wasn't supplied");
  });

  it('maps 422 approve-own-PR shape to BAD_REQUEST', () => {
    const result = classifyGitHubHttpError(
      httpError(422, 'Validation Failed: You cannot approve your own pull request')
    );
    expect(result.code).toBe('BAD_REQUEST');
    expect(result.message).toContain('approve your own');
  });

  it('maps 422 review-submit shape to BAD_REQUEST', () => {
    const result = classifyGitHubHttpError(
      httpError(422, 'Validation Failed: Pull request review thread lock failed')
    );
    expect(result.code).toBe('BAD_REQUEST');
  });

  it('maps 422 update-branch expected_head_sha mismatch to BAD_REQUEST', () => {
    const result = classifyGitHubHttpError(
      httpError(422, "expected head sha didn't match current head ref")
    );
    expect(result.code).toBe('BAD_REQUEST');
    expect(result.message).toContain('expected head sha');
  });

  it('maps 422 merge validation to BAD_REQUEST', () => {
    const result = classifyGitHubHttpError(
      httpError(422, 'Merge commits are not allowed on this repository')
    );
    expect(result.code).toBe('BAD_REQUEST');
    expect(result.message).toContain('Merge commits');
  });

  it('uses the BAD_REQUEST fallback message for empty-message 422 responses', () => {
    const result = classifyGitHubHttpError(httpError(422, ''));
    expect(result.code).toBe('BAD_REQUEST');
    expect(result.message).toBe('GitHub rejected this request');
  });

  it('maps 405 to CONFLICT with GitHub message', () => {
    const result = classifyGitHubHttpError(
      httpError(405, '405 Method Not Allowed: Merge method not allowed')
    );
    expect(result.code).toBe('CONFLICT');
    expect(result.message).toContain('Merge method not allowed');
  });

  it('maps 409 to CONFLICT with GitHub message', () => {
    const result = classifyGitHubHttpError(
      httpError(409, 'Merge conflict: HEAD is not a fast-forward')
    );
    expect(result.code).toBe('CONFLICT');
    expect(result.message).toContain('Merge conflict');
  });

  it('uses the CONFLICT fallback message for empty-message 409 responses', () => {
    const result = classifyGitHubHttpError(httpError(409, ''));
    expect(result.code).toBe('CONFLICT');
    expect(result.message).toBe('GitHub reported a conflict for this PR');
  });

  it('maps 5xx to BAD_GATEWAY with a human message', () => {
    const result = classifyGitHubHttpError(httpError(502, 'Bad Gateway'));
    expect(result.code).toBe('BAD_GATEWAY');
  });

  it('uses the BAD_GATEWAY fallback message for empty-message 5xx responses', () => {
    const result = classifyGitHubHttpError(httpError(502, ''));
    expect(result.code).toBe('BAD_GATEWAY');
    expect(result.message).toBe('GitHub returned an unexpected error');
  });

  it('falls back to BAD_GATEWAY for non-Error inputs', () => {
    expect(classifyGitHubHttpError('oops').code).toBe('BAD_GATEWAY');
    expect(classifyGitHubHttpError(null).code).toBe('BAD_GATEWAY');
    expect(classifyGitHubHttpError(undefined).code).toBe('BAD_GATEWAY');
  });
});

describe('classifyGitHubGraphQlErrors', () => {
  it('returns null when there are no errors', () => {
    expect(classifyGitHubGraphQlErrors(undefined)).toBeNull();
    expect(classifyGitHubGraphQlErrors([])).toBeNull();
  });

  it('maps GraphQL NOT_FOUND to NOT_FOUND', () => {
    const result = classifyGitHubGraphQlErrors([
      { type: 'NOT_FOUND', message: 'Could not resolve' },
    ]);
    expect(result?.code).toBe('NOT_FOUND');
    expect(result?.message).toBe(
      "PR not found, you don't have access, or the Kilo GitHub App isn't installed for this repository"
    );
  });

  it('maps GraphQL integration-access FORBIDDEN to actionable install message', () => {
    const result = classifyGitHubGraphQlErrors([
      { type: 'FORBIDDEN', message: 'Resource not accessible by integration' },
    ]);
    expect(result?.code).toBe('FORBIDDEN');
    expect(result?.message).toBe(
      "The Kilo GitHub App can't write to this repository. An owner of the repository's organization must install the Kilo app (or approve its updated permissions), then try again."
    );
  });

  it('maps other GraphQL FORBIDDEN to FORBIDDEN preserving message', () => {
    const result = classifyGitHubGraphQlErrors([{ type: 'FORBIDDEN', message: 'no push access' }]);
    expect(result?.code).toBe('FORBIDDEN');
    expect(result?.message).toBe('no push access');
  });

  it('maps GraphQL RATE_LIMITED to TOO_MANY_REQUESTS', () => {
    const result = classifyGitHubGraphQlErrors([{ type: 'RATE_LIMITED', message: 'rate limit' }]);
    expect(result?.code).toBe('TOO_MANY_REQUESTS');
  });

  it('maps GraphQL RATE_LIMITED even when message mentions integration access', () => {
    const result = classifyGitHubGraphQlErrors([
      { type: 'RATE_LIMITED', message: 'Resource not accessible by integration' },
    ]);
    expect(result?.code).toBe('TOO_MANY_REQUESTS');
  });

  it('maps GraphQL SECONDARY_RATE_LIMIT to TOO_MANY_REQUESTS', () => {
    const result = classifyGitHubGraphQlErrors([
      { type: 'SECONDARY_RATE_LIMIT', message: 'abuse' },
    ]);
    expect(result?.code).toBe('TOO_MANY_REQUESTS');
  });

  it('falls back to BAD_GATEWAY for unknown GraphQL error types', () => {
    const result = classifyGitHubGraphQlErrors([{ type: 'INTERNAL', message: 'boom' }]);
    expect(result?.code).toBe('BAD_GATEWAY');
    expect(result?.message).toBe('boom');
  });

  it('only considers the first error in the array', () => {
    const result = classifyGitHubGraphQlErrors([
      { type: 'NOT_FOUND', message: 'first' },
      { type: 'FORBIDDEN', message: 'second' },
    ]);
    expect(result?.code).toBe('NOT_FOUND');
  });
});
