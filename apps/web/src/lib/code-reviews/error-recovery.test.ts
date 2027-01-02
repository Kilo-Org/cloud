import { describe, expect, it } from '@jest/globals';
import { GitLabReviewCredentialRejectedError } from './errors';
import { getCodeReviewFailureRecovery } from './error-recovery';

describe('getCodeReviewFailureRecovery', () => {
  const rejectedMessage = new GitLabReviewCredentialRejectedError('integration-1', 'group/project')
    .message;
  const recovery = { href: '/integrations/gitlab', label: 'Reconnect GitLab' };

  it('maps a stored GitLab credential rejection to the personal integration settings', () => {
    expect(getCodeReviewFailureRecovery(rejectedMessage)).toEqual(recovery);
  });

  it('maps the dispatch-prefixed message to the organization integration settings', () => {
    expect(getCodeReviewFailureRecovery(`Dispatch failed: ${rejectedMessage}`, 'org-1')).toEqual({
      href: '/organizations/org-1/integrations/gitlab',
      label: 'Reconnect GitLab',
    });
  });

  it('accepts the unprefixed message for organization owners too', () => {
    expect(getCodeReviewFailureRecovery(rejectedMessage, 'org-1')).toEqual({
      href: '/organizations/org-1/integrations/gitlab',
      label: 'Reconnect GitLab',
    });
  });

  it.each([
    'GitLab rejected the connected credential while preparing this review of . Reconnect the GitLab integration, then retry.',
    'Dispatch failed: GitLab rejected the connected credential while preparing this review of . Reconnect the GitLab integration, then retry.',
    'GitLab rejected the connected credential while preparing this review of    . Reconnect the GitLab integration, then retry.',
    'Dispatch failed: GitLab rejected the connected credential while preparing this review of    . Reconnect the GitLab integration, then retry.',
  ])(
    'rejects malformed messages with an empty or whitespace-only repository name (%p)',
    message => {
      expect(getCodeReviewFailureRecovery(message)).toBeNull();
    }
  );

  it.each([null, undefined, '', 'Some unrelated failure'])(
    'returns null for messages that are not GitLab credential rejections (%p)',
    message => {
      expect(getCodeReviewFailureRecovery(message)).toBeNull();
    }
  );
});
