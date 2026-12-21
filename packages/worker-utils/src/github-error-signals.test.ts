import { describe, expect, it } from 'vitest';
import {
  classifyGitHubAccessDenialPhrase,
  classifyGitHubRateLimitPhrase,
  isGitHubRateLimitPhrase,
} from './github-error-signals.js';

describe('classifyGitHubRateLimitPhrase', () => {
  it.each([
    ['API rate limit exceeded for installation ID 12345.', 'primary_limit'],
    ['Primary rate limit reached', 'primary_limit'],
    ['rate-limit exceeded', 'primary_limit'],
    ['You have exceeded a secondary rate limit.', 'secondary_limit'],
    ['Secondary rate-limit reached', 'secondary_limit'],
    ['secondary_rate_limit', 'secondary_limit'],
    ['You have exceeded a secondary rate limits.', 'secondary_limit'],
    ['Secondary rate limits reached', 'secondary_limit'],
    ['secondary_rate_limits', 'secondary_limit'],
    ['secondary-rate-limits', 'secondary_limit'],
    ['You have triggered an abuse detection mechanism.', 'abuse_detection'],
    ['Abuse detected', 'abuse_detection'],
    ['abuse_detection', 'abuse_detection'],
    ['429 Too Many Requests', 'too_many_requests'],
    ['Too many requests', 'too_many_requests'],
    ['The upstream service is unavailable.', 'unavailable'],
    ['permission denied', 'none'],
  ] as const)('classifies %s as %s', (body, signal) => {
    expect(classifyGitHubRateLimitPhrase(body)).toBe(signal);
  });

  it('prefers secondary and abuse phrases over broader rate-limit wording', () => {
    expect(
      classifyGitHubRateLimitPhrase(
        'You have exceeded a secondary rate limit; API rate limit exceeded'
      )
    ).toBe('secondary_limit');
    expect(
      classifyGitHubRateLimitPhrase('Abuse detection triggered by 429 Too Many Requests')
    ).toBe('abuse_detection');
  });
});

describe('isGitHubRateLimitPhrase', () => {
  it.each([
    ['API rate limit exceeded', true],
    ['You have exceeded a secondary rate limit.', true],
    ['You have exceeded a secondary rate limits.', true],
    ['You have triggered an abuse detection mechanism.', true],
    ['Too Many Requests', true],
    ['The upstream service is unavailable.', false],
    ['permission denied', false],
    ['', false],
  ] as const)('returns %s for %s', (body, expected) => {
    expect(isGitHubRateLimitPhrase(body)).toBe(expected);
  });
});

describe('classifyGitHubAccessDenialPhrase', () => {
  it.each([
    ['Resource not accessible by integration', 'installation_token_denied'],
    ['Resource not accessible by personal access token', 'personal_token_denied'],
    ['Resource not accessible by token', 'none'],
    [
      'Resource not accessible by integration and personal access token',
      'installation_token_denied',
    ],
    ['API rate limit exceeded', 'none'],
    ['permission denied', 'none'],
  ] as const)('classifies %s as %s', (body, signal) => {
    expect(classifyGitHubAccessDenialPhrase(body)).toBe(signal);
  });
});
