import { describe, expect, it } from 'vitest';
import { classifyGithubFailure } from '../../src/github/app-tokens';

describe('classifyGithubFailure', () => {
  it.each([
    [403, 'You have exceeded a secondary rate limit. Please wait.', 'secondary_rate_limit'],
    [403, 'Secondary rate-limit reached', 'secondary_rate_limit'],
    [403, 'secondary_rate_limit', 'secondary_rate_limit'],
    [403, 'You have triggered an abuse detection mechanism.', 'secondary_rate_limit'],
    [403, 'Abuse detected', 'secondary_rate_limit'],
    [403, 'API rate limit exceeded for app', 'rate_limit'],
    [403, 'Primary rate limit reached', 'rate_limit'],
    [403, 'This installation has been suspended', 'installation_suspended'],
    [403, 'The organization has an IP allow list enabled', 'ip_allow_list'],
    [403, 'Resource not accessible by integration', 'forbidden'],
    [403, undefined, 'forbidden'],
    [429, 'You have exceeded a secondary rate limit.', 'secondary_rate_limit'],
    [429, 'You have triggered an abuse detection mechanism.', 'secondary_rate_limit'],
    [429, 'Too Many Requests', 'rate_limit'],
    [429, 'upstream unavailable', 'rate_limit'],
    [500, 'IP allow list', 'other'],
    [undefined, 'API rate limit exceeded', 'other'],
  ] as const)('classifies status %s (%s) as %s', (status, message, expected) => {
    expect(classifyGithubFailure(status, message)).toBe(expected);
  });
});
