import { describe, expect, it } from 'vitest';

import {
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
  const message = `${GITLAB_CREDENTIAL_REJECTED_MESSAGE_PREFIX}group/project${GITLAB_CREDENTIAL_REJECTED_MESSAGE_SUFFIX}`;

  it('accepts verbatim and dispatch-prefixed messages', () => {
    expect(isGitLabReviewCredentialRejectedMessage(message)).toBe(true);
    expect(isGitLabReviewCredentialRejectedMessage(`Dispatch failed: ${message}`)).toBe(true);
  });

  it.each([
    null,
    undefined,
    '',
    `${GITLAB_CREDENTIAL_REJECTED_MESSAGE_PREFIX}${GITLAB_CREDENTIAL_REJECTED_MESSAGE_SUFFIX}`,
    `${GITLAB_CREDENTIAL_REJECTED_MESSAGE_PREFIX}   ${GITLAB_CREDENTIAL_REJECTED_MESSAGE_SUFFIX}`,
    `Dispatch failed: ${GITLAB_CREDENTIAL_REJECTED_MESSAGE_PREFIX}   ${GITLAB_CREDENTIAL_REJECTED_MESSAGE_SUFFIX}`,
    'Dispatch failed: some other error',
  ])('rejects messages without a non-empty repository (%p)', value => {
    expect(isGitLabReviewCredentialRejectedMessage(value)).toBe(false);
  });
});
