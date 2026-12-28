import { describe, expect, it } from 'vitest';
import {
  CLOUD_AGENT_NEXT_AUDIENCE as CANONICAL_CLOUD_AGENT_NEXT_AUDIENCE,
  KILO_API_AUDIENCE as CANONICAL_KILO_API_AUDIENCE,
  KILO_GATEWAY_AUDIENCE as CANONICAL_KILO_GATEWAY_AUDIENCE,
  RUNTIME_CREDENTIAL_PROXY_AUDIENCE as CANONICAL_RUNTIME_CREDENTIAL_PROXY_AUDIENCE,
} from '@kilocode/sts-contracts/service-names';
import {
  GITLAB_CREDENTIAL_BROKER_AUDIENCE as RootGitLabCredentialBrokerAudience,
  SESSION_INGEST_ASSERTION_MAX_LIFETIME_SECONDS as RootSessionIngestAssertionMaxLifetimeSeconds,
  DEFAULT_INTERNAL_ASSERTION_MAX_LIFETIME_SECONDS as RootDefaultInternalAssertionMaxLifetimeSeconds,
  internalAssertionMaxLifetimeSeconds as rootInternalAssertionMaxLifetimeSeconds,
} from './index.js';
import {
  BITBUCKET_CODE_REVIEW_PULL_REQUEST_AUDIENCE,
  BITBUCKET_CODE_REVIEW_PULL_REQUEST_SUMMARY_AUDIENCE,
  BITBUCKET_CODE_REVIEW_WEBHOOK_DELETE_AUDIENCE,
  BITBUCKET_CODE_REVIEW_WEBHOOK_ENSURE_AUDIENCE,
  BITBUCKET_REPOSITORY_LIST_AUDIENCE,
  BITBUCKET_WORKSPACE_ACCESS_TOKEN_AUDIENCE,
  CLOUD_AGENT_NEXT_AUDIENCE,
  DEFAULT_INTERNAL_ASSERTION_MAX_LIFETIME_SECONDS,
  GITHUB_USER_AUTHORIZATION_DISCONNECT_AUDIENCE,
  GITLAB_CREDENTIAL_BROKER_AUDIENCE,
  KILO_API_AUDIENCE,
  KILO_GATEWAY_AUDIENCE,
  RUNTIME_CREDENTIAL_PROXY_AUDIENCE,
  SESSION_INGEST_ASSERTION_MAX_LIFETIME_SECONDS,
  SESSION_INGEST_AUDIENCE,
  SESSION_INGEST_USER_DELETION_AUDIENCE,
  internalAssertionMaxLifetimeSeconds,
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

  it('re-exports the canonical service audiences from sts-contracts', () => {
    expect(KILO_API_AUDIENCE).toBe(CANONICAL_KILO_API_AUDIENCE);
    expect(KILO_API_AUDIENCE).toBe('kilo-api');
    expect(KILO_GATEWAY_AUDIENCE).toBe(CANONICAL_KILO_GATEWAY_AUDIENCE);
    expect(KILO_GATEWAY_AUDIENCE).toBe('kilo-gateway');
    expect(CLOUD_AGENT_NEXT_AUDIENCE).toBe(CANONICAL_CLOUD_AGENT_NEXT_AUDIENCE);
    expect(CLOUD_AGENT_NEXT_AUDIENCE).toBe('cloud-agent-next');
  });

  it('defines one lifetime ceiling per bounded audience and re-exports it from the root', () => {
    expect(SESSION_INGEST_ASSERTION_MAX_LIFETIME_SECONDS).toBe(3600);
    expect(DEFAULT_INTERNAL_ASSERTION_MAX_LIFETIME_SECONDS).toBe(300);
    expect(internalAssertionMaxLifetimeSeconds(SESSION_INGEST_AUDIENCE)).toBe(3600);
    expect(internalAssertionMaxLifetimeSeconds(GITHUB_USER_AUTHORIZATION_DISCONNECT_AUDIENCE)).toBe(
      300
    );
    expect(internalAssertionMaxLifetimeSeconds()).toBe(300);
    expect(RootSessionIngestAssertionMaxLifetimeSeconds).toBe(
      SESSION_INGEST_ASSERTION_MAX_LIFETIME_SECONDS
    );
    expect(RootDefaultInternalAssertionMaxLifetimeSeconds).toBe(
      DEFAULT_INTERNAL_ASSERTION_MAX_LIFETIME_SECONDS
    );
    expect(rootInternalAssertionMaxLifetimeSeconds(SESSION_INGEST_AUDIENCE)).toBe(3600);
  });
});
