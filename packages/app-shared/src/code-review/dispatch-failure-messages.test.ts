import { describe, expect, it } from 'vitest';

import {
  CODE_REVIEW_DISPATCH_FAILED_PREFIX,
  CODE_REVIEW_DISPATCH_SERVICE_UNAVAILABLE_MESSAGE,
  formatGitLabReviewCredentialRejectedMessage,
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

describe('formatGitLabReviewCredentialRejectedMessage', () => {
  it('formats the repository name between the fixed prefix and suffix', () => {
    expect(formatGitLabReviewCredentialRejectedMessage('group/project')).toBe(
      `${GITLAB_CREDENTIAL_REJECTED_MESSAGE_PREFIX}group/project${GITLAB_CREDENTIAL_REJECTED_MESSAGE_SUFFIX}`
    );
  });
});

describe('isGitLabReviewCredentialRejectedMessage', () => {
  const message = formatGitLabReviewCredentialRejectedMessage('group/project');

  it.each([message, `${CODE_REVIEW_DISPATCH_FAILED_PREFIX}${message}`])(
    'accepts a valid rejected-credential message: %s',
    candidate => {
      expect(isGitLabReviewCredentialRejectedMessage(candidate)).toBe(true);
    }
  );

  it.each([
    null,
    undefined,
    '',
    formatGitLabReviewCredentialRejectedMessage(''),
    `${CODE_REVIEW_DISPATCH_FAILED_PREFIX}${formatGitLabReviewCredentialRejectedMessage('')}`,
    formatGitLabReviewCredentialRejectedMessage('   '),
    `${CODE_REVIEW_DISPATCH_FAILED_PREFIX}${formatGitLabReviewCredentialRejectedMessage('   ')}`,
    `${GITLAB_CREDENTIAL_REJECTED_MESSAGE_PREFIX}group/project.`,
    'Dispatch failed: some other error',
  ])('rejects malformed, empty-repo, whitespace-repo, or unrelated messages: %p', candidate => {
    expect(isGitLabReviewCredentialRejectedMessage(candidate)).toBe(false);
  });
});
