import { describe, expect, it } from 'vitest';
import { GITLAB_CREDENTIAL_BROKER_AUDIENCE as RootGitLabCredentialBrokerAudience } from './index.js';
import { EXPORT_DISPATCH_TARGET_TTL_SECONDS } from './export-dispatch-target.js';
import {
  BITBUCKET_CODE_REVIEW_PULL_REQUEST_AUDIENCE,
  BITBUCKET_CODE_REVIEW_PULL_REQUEST_SUMMARY_AUDIENCE,
  BITBUCKET_CODE_REVIEW_WEBHOOK_DELETE_AUDIENCE,
  BITBUCKET_CODE_REVIEW_WEBHOOK_ENSURE_AUDIENCE,
  BITBUCKET_REPOSITORY_LIST_AUDIENCE,
  BITBUCKET_WORKSPACE_ACCESS_TOKEN_AUDIENCE,
  GITLAB_CREDENTIAL_BROKER_AUDIENCE,
  SESSION_INGEST_USER_DELETION_AUDIENCE,
  USER_DATA_EXPORT_ASSERTION_MAX_FUTURE_IAT_SECONDS,
  USER_DATA_EXPORT_ASSERTION_TTL_SECONDS,
} from './internal-service-token-audiences.js';

describe('internal service token audiences', () => {
  it('keeps Bitbucket operations purpose-bound and mutually distinct', () => {
    const audiences = [
      BITBUCKET_REPOSITORY_LIST_AUDIENCE,
      BITBUCKET_WORKSPACE_ACCESS_TOKEN_AUDIENCE,
      BITBUCKET_CODE_REVIEW_PULL_REQUEST_AUDIENCE,
      BITBUCKET_CODE_REVIEW_PULL_REQUEST_SUMMARY_AUDIENCE,
      BITBUCKET_CODE_REVIEW_WEBHOOK_ENSURE_AUDIENCE,
      BITBUCKET_CODE_REVIEW_WEBHOOK_DELETE_AUDIENCE,
    ];

    expect(new Set(audiences).size).toBe(audiences.length);
    expect(audiences).toEqual(
      expect.arrayContaining([
        'git-token-service:bitbucket-repositories',
        'git-token-service:bitbucket-workspace-access-token',
        'git-token-service:bitbucket-code-review:pull-request',
        'git-token-service:bitbucket-code-review:pull-request-summary',
        'git-token-service:bitbucket-code-review:webhook-ensure',
        'git-token-service:bitbucket-code-review:webhook-delete',
      ])
    );
  });

  it('exports one purpose-bound GitLab credential broker audience', () => {
    expect(GITLAB_CREDENTIAL_BROKER_AUDIENCE).toBe('git-token-service:gitlab-credentials');
    expect(RootGitLabCredentialBrokerAudience).toBe(GITLAB_CREDENTIAL_BROKER_AUDIENCE);
  });

  it('exports one purpose-bound session-ingest user-deletion audience', () => {
    expect(SESSION_INGEST_USER_DELETION_AUDIENCE).toBe('session-ingest:user-deletion');
  });

  it('derives the export dispatch target TTL and future-iat bound from one source', () => {
    expect(USER_DATA_EXPORT_ASSERTION_TTL_SECONDS).toBe(300);
    expect(EXPORT_DISPATCH_TARGET_TTL_SECONDS).toBe(USER_DATA_EXPORT_ASSERTION_TTL_SECONDS);
    expect(USER_DATA_EXPORT_ASSERTION_MAX_FUTURE_IAT_SECONDS).toBe(30);
  });
});
