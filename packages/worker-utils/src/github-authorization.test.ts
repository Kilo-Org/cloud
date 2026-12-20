import { describe, expect, it } from 'vitest';
import {
  classifyGitHubAccessDenialBody,
  classifyGitHubInstallationDenialBody,
  classifyGitHubRateLimitBody,
} from './github-authorization';

describe('classifyGitHubRateLimitBody', () => {
  it.each([
    ['API rate limit exceeded', 'primary_limit'],
    ['You have exceeded the primary rate limit', 'primary_limit'],
    ['You have exceeded a\n  secondary   rate limit.', 'secondary_limit'],
    ['You have triggered an abuse-detected mechanism.', 'abuse_detection'],
    ['429 Too Many Requests', 'too_many_requests'],
    ['The upstream service is unavailable.', 'unavailable'],
    ['permission denied', 'none'],
  ] as const)('classifies %s as %s', (body, signal) => {
    expect(classifyGitHubRateLimitBody(body)).toBe(signal);
  });
});

describe('classifyGitHubAccessDenialBody', () => {
  it.each([
    ['Resource not accessible by integration', 'installation_token_denied'],
    ['resource not accessible by   personal access token', 'personal_token_denied'],
    ['Resource not accessible by token', 'none'],
    ['permission denied', 'none'],
  ] as const)('classifies %s as %s', (body, signal) => {
    expect(classifyGitHubAccessDenialBody(body)).toBe(signal);
  });
});

describe('classifyGitHubInstallationDenialBody', () => {
  it.each([
    ['This installation has been suspended', 'installation_suspended'],
    ['The organization has an IP   allow list enabled', 'ip_allow_list'],
    ['permission denied', 'none'],
  ] as const)('classifies %s as %s', (body, signal) => {
    expect(classifyGitHubInstallationDenialBody(body)).toBe(signal);
  });
});
