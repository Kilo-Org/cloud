import { describe, expect, it } from '@jest/globals';
import {
  isRetryableGitLabRepositoriesFailure,
  sanitizeGitLabErrorName,
  type GitLabRepositoriesFailure,
} from './gitlab-repositories-failure';

describe('isRetryableGitLabRepositoriesFailure', () => {
  it.each([
    ['a GitLab 5xx', { kind: 'gitlab_status', gitlabStatus: 502 }],
    ['a GitLab rate limit', { kind: 'gitlab_status', gitlabStatus: 429 }],
    [
      'a temporarily unavailable credential broker',
      { kind: 'credential_broker', brokerStatus: 'temporarily_unavailable' },
    ],
    [
      'transient instance-host resolution',
      { kind: 'other', errorName: 'GitLabInstanceUrlError', reason: 'transient_network' },
    ],
    ['a request timeout', { kind: 'other', errorName: 'TimeoutError', reason: 'timeout' }],
    [
      'a listing-budget timeout',
      { kind: 'other', errorName: 'GitLabListingTimeoutError', reason: 'timeout' },
    ],
  ] satisfies Array<[string, GitLabRepositoriesFailure]>)('%s is retryable', (_name, failure) => {
    expect(isRetryableGitLabRepositoriesFailure(failure)).toBe(true);
  });

  it.each([
    ['a GitLab 4xx', { kind: 'gitlab_status', gitlabStatus: 403 }],
    ['a reconnect refusal', { kind: 'credential_broker', brokerStatus: 'reconnect_required' }],
    ['an invalid listing', { kind: 'other', errorName: 'Error', reason: 'invalid_response' }],
    [
      'a permanent instance-URL error',
      { kind: 'other', errorName: 'GitLabInstanceUrlError', reason: 'invalid_instance_url' },
    ],
    ['an unclassified failure', { kind: 'other', errorName: 'Error' }],
  ] satisfies Array<[string, GitLabRepositoriesFailure]>)(
    '%s is not retryable',
    (_name, failure) => {
      expect(isRetryableGitLabRepositoriesFailure(failure)).toBe(false);
    }
  );
});

describe('sanitizeGitLabErrorName', () => {
  it('keeps an identifier-shaped error name', () => {
    expect(sanitizeGitLabErrorName(new Error('failure'))).toBe('Error');
    expect(
      sanitizeGitLabErrorName(Object.assign(new Error('failure'), { name: 'TimeoutError' }))
    ).toBe('TimeoutError');
  });

  it.each([
    ['a hostname', Object.assign(new Error('failure'), { name: 'gitlab.example.test' })],
    ['a certificate name', Object.assign(new Error('failure'), { name: 'CN=private-ca' })],
    ['a space', Object.assign(new Error('failure'), { name: 'Not A Name' })],
    ['an empty name', Object.assign(new Error('failure'), { name: '' })],
  ])('replaces %s with unknown', (_description, error) => {
    expect(sanitizeGitLabErrorName(error)).toBe('unknown');
  });

  it('replaces a missing or non-object error with unknown', () => {
    expect(sanitizeGitLabErrorName(undefined)).toBe('unknown');
    expect(sanitizeGitLabErrorName('TimeoutError')).toBe('unknown');
  });
});
