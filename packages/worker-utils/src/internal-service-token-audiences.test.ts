import { describe, expect, it } from 'vitest';
import {
  KILO_API_AUDIENCE as CANONICAL_KILO_API_AUDIENCE,
  KILO_GATEWAY_AUDIENCE as CANONICAL_KILO_GATEWAY_AUDIENCE,
  RUNTIME_CREDENTIAL_PROXY_AUDIENCE as CANONICAL_RUNTIME_CREDENTIAL_PROXY_AUDIENCE,
} from '@kilocode/sts-contracts/service-names';
import { GITLAB_CREDENTIAL_BROKER_AUDIENCE as RootGitLabCredentialBrokerAudience } from './index.js';
import {
  BITBUCKET_CODE_REVIEW_PULL_REQUEST_AUDIENCE,
  BITBUCKET_CODE_REVIEW_PULL_REQUEST_SUMMARY_AUDIENCE,
  BITBUCKET_CODE_REVIEW_WEBHOOK_DELETE_AUDIENCE,
  BITBUCKET_CODE_REVIEW_WEBHOOK_ENSURE_AUDIENCE,
  BITBUCKET_REPOSITORY_LIST_AUDIENCE,
  BITBUCKET_WORKSPACE_ACCESS_TOKEN_AUDIENCE,
  GITLAB_CREDENTIAL_BROKER_AUDIENCE,
  KILO_API_AUDIENCE,
  KILO_GATEWAY_AUDIENCE,
  RUNTIME_CREDENTIAL_PROXY_AUDIENCE,
  SESSION_INGEST_USER_DELETION_AUDIENCE,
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

  it('re-exports the canonical runtime credential proxy audience', () => {
    expect(RUNTIME_CREDENTIAL_PROXY_AUDIENCE).toBe(CANONICAL_RUNTIME_CREDENTIAL_PROXY_AUDIENCE);
    expect(RUNTIME_CREDENTIAL_PROXY_AUDIENCE).toBe('cloud-agent-next:runtime-credential-proxy');
  });

  it('re-exports the canonical Kilo API and gateway audiences', () => {
    expect(KILO_API_AUDIENCE).toBe(CANONICAL_KILO_API_AUDIENCE);
    expect(KILO_GATEWAY_AUDIENCE).toBe(CANONICAL_KILO_GATEWAY_AUDIENCE);
  });
});
