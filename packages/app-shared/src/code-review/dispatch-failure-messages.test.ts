import { describe, expect, it } from 'vitest';

import {
  CODE_REVIEW_DISPATCH_SERVICE_UNAVAILABLE_MESSAGE,
  isGitLabReviewCredentialRejectedMessage,
} from './dispatch-failure-messages';

describe('CODE_REVIEW_DISPATCH_SERVICE_UNAVAILABLE_MESSAGE', () => {
  it('keeps the persisted dispatch diagnostic byte-for-byte stable', () => {
    expect(CODE_REVIEW_DISPATCH_SERVICE_UNAVAILABLE_MESSAGE).toBe(
      'Dispatch failed: could not reach the code review service. It may be offline — retry the review once it is running.'
    );
  });
});

describe('isGitLabReviewCredentialRejectedMessage', () => {
  it.each([
    'GitLab rejected the connected credential while preparing this review of org/repo. Reconnect the GitLab integration, then retry.',
    'Dispatch failed: GitLab rejected the connected credential while preparing this review of org/repo. Reconnect the GitLab integration, then retry.',
  ])('recognizes a rejected GitLab credential message: %s', message => {
    expect(isGitLabReviewCredentialRejectedMessage(message)).toBe(true);
  });

  it.each([
    null,
    undefined,
    '',
    'GitLab rejected the connected credential while preparing this review of . Reconnect the GitLab integration, then retry.',
    'Dispatch failed: GitLab rejected the connected credential while preparing this review of . Reconnect the GitLab integration, then retry.',
    'GitLab rejected the connected credential while preparing this review of    . Reconnect the GitLab integration, then retry.',
    'Dispatch failed: GitLab rejected the connected credential while preparing this review of    . Reconnect the GitLab integration, then retry.',
    'GitLab rejected the connected credential while preparing this review of org/repo.',
    'Dispatch failed: some other error',
  ])('does not recognize an unrelated message: %s', message => {
    expect(isGitLabReviewCredentialRejectedMessage(message)).toBe(false);
  });
});
