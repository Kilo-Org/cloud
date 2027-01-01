import { describe, expect, it } from 'vitest';

import {
  CODE_REVIEW_DISPATCH_FAILED_PREFIX,
  CODE_REVIEW_DISPATCH_SERVICE_UNAVAILABLE_MESSAGE,
  GITLAB_CREDENTIAL_REJECTED_MESSAGE_PREFIX,
  GITLAB_CREDENTIAL_REJECTED_MESSAGE_SUFFIX,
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
  const detail = `${GITLAB_CREDENTIAL_REJECTED_MESSAGE_PREFIX}org/repo${GITLAB_CREDENTIAL_REJECTED_MESSAGE_SUFFIX}`;

  it('keeps the persisted credential-rejection copy byte-for-byte stable', () => {
    expect(CODE_REVIEW_DISPATCH_FAILED_PREFIX).toBe('Dispatch failed: ');
    expect(GITLAB_CREDENTIAL_REJECTED_MESSAGE_PREFIX).toBe(
      'GitLab rejected the connected credential while preparing this review of '
    );
    expect(GITLAB_CREDENTIAL_REJECTED_MESSAGE_SUFFIX).toBe(
      '. Reconnect the GitLab integration, then retry.'
    );
  });

  it.each([detail, `${CODE_REVIEW_DISPATCH_FAILED_PREFIX}${detail}`])(
    'accepts a message with a non-empty repository: %s',
    message => {
      expect(isGitLabReviewCredentialRejectedMessage(message)).toBe(true);
    }
  );

  it.each([
    null,
    undefined,
    '',
    'Some unrelated failure',
    `${GITLAB_CREDENTIAL_REJECTED_MESSAGE_PREFIX}${GITLAB_CREDENTIAL_REJECTED_MESSAGE_SUFFIX}`,
    `${GITLAB_CREDENTIAL_REJECTED_MESSAGE_PREFIX}   ${GITLAB_CREDENTIAL_REJECTED_MESSAGE_SUFFIX}`,
    `${CODE_REVIEW_DISPATCH_FAILED_PREFIX}${CODE_REVIEW_DISPATCH_FAILED_PREFIX}${detail}`,
    `${GITLAB_CREDENTIAL_REJECTED_MESSAGE_PREFIX}org/repo`,
  ])('rejects a malformed or unrelated message: %p', message => {
    expect(isGitLabReviewCredentialRejectedMessage(message)).toBe(false);
  });
});
