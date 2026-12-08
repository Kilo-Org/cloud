import { describe, expect, it } from 'vitest';
import { BITBUCKET_CODE_REVIEW_SCOPES } from './scopes';
import {
  WorkflowGrantMigrateGitForgeRequestSchema,
  WorkflowGrantMigrateGitForgeRevokeRequestSchema,
  isCanonicalGitForgeGrantScopeSet,
} from './workflow-grants';

const ORG = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
const GRANT = '12345678-abcd-4567-8abc-123456789abc';
const GITHUB = 'git-token-service:github-user-authorizations.read';
const GITLAB = 'git-token-service:gitlab.credentials.read';
const WORKSPACE = 'git-token-service:bitbucket.workspace-access-token';
const CODE_REVIEW = Object.values(BITBUCKET_CODE_REVIEW_SCOPES);

describe('WorkflowGrantMigrateGitForgeRequestSchema', () => {
  const request = {
    user_id: 'app-user-42',
    scopes: [GITLAB],
    org: ORG,
    authorized_at: '2026-01-01T00:00:00Z',
    idempotency_key: 'backfill:connection-1',
  };

  it('accepts one connection with its authorization instant and no organization', () => {
    expect(WorkflowGrantMigrateGitForgeRequestSchema.safeParse(request).success).toBe(true);
    expect(
      WorkflowGrantMigrateGitForgeRequestSchema.safeParse({
        user_id: 'app-user-42',
        scopes: [GITHUB],
        authorized_at: '2026-01-01T00:00:00Z',
        idempotency_key: 'backfill:connection-2',
      }).success
    ).toBe(true);
    expect(
      WorkflowGrantMigrateGitForgeRequestSchema.safeParse({ ...request, org: null }).success
    ).toBe(true);
  });

  it('requires the authorization instant, a valid organization and no other field', () => {
    expect(
      WorkflowGrantMigrateGitForgeRequestSchema.safeParse({ ...request, authorized_at: undefined })
        .success
    ).toBe(false);
    expect(
      WorkflowGrantMigrateGitForgeRequestSchema.safeParse({
        ...request,
        authorized_at: 'yesterday',
      }).success
    ).toBe(false);
    expect(
      WorkflowGrantMigrateGitForgeRequestSchema.safeParse({ ...request, org: 'not-a-uuid' }).success
    ).toBe(false);
    expect(
      WorkflowGrantMigrateGitForgeRequestSchema.safeParse({ ...request, migratedByWorkload: 'web' })
        .success
    ).toBe(false);
  });

  it('requires the backfill checkpoint key', () => {
    expect(
      WorkflowGrantMigrateGitForgeRequestSchema.safeParse({
        ...request,
        idempotency_key: undefined,
      }).success
    ).toBe(false);
    expect(
      WorkflowGrantMigrateGitForgeRequestSchema.safeParse({ ...request, idempotency_key: '' })
        .success
    ).toBe(false);
    expect(
      WorkflowGrantMigrateGitForgeRequestSchema.safeParse({
        ...request,
        idempotency_key: 'k'.repeat(256),
      }).success
    ).toBe(false);
    expect(
      WorkflowGrantMigrateGitForgeRequestSchema.safeParse({
        ...request,
        idempotency_key: 'k'.repeat(255),
      }).success
    ).toBe(true);
  });
});

describe('WorkflowGrantMigrateGitForgeRevokeRequestSchema', () => {
  it('names one grant and its owner only', () => {
    expect(
      WorkflowGrantMigrateGitForgeRevokeRequestSchema.safeParse({
        grant_id: GRANT,
        user_id: 'app-user-42',
      }).success
    ).toBe(true);
    expect(
      WorkflowGrantMigrateGitForgeRevokeRequestSchema.safeParse({ grant_id: GRANT }).success
    ).toBe(false);
    expect(
      WorkflowGrantMigrateGitForgeRevokeRequestSchema.safeParse({
        grant_id: 'not-a-uuid',
        user_id: 'app-user-42',
      }).success
    ).toBe(false);
    expect(
      WorkflowGrantMigrateGitForgeRevokeRequestSchema.safeParse({
        grant_id: GRANT,
        user_id: 'app-user-42',
        org: ORG,
      }).success
    ).toBe(false);
  });

  it('derives the grant id from the same connection fields the mint used', () => {
    const derived = {
      idempotency_key: 'backfill:connection-1',
      user_id: 'app-user-42',
      scopes: [GITLAB],
      org: ORG,
    };
    expect(WorkflowGrantMigrateGitForgeRevokeRequestSchema.safeParse(derived).success).toBe(true);
    expect(
      WorkflowGrantMigrateGitForgeRevokeRequestSchema.safeParse({ ...derived, org: undefined })
        .success
    ).toBe(true);
    expect(
      WorkflowGrantMigrateGitForgeRevokeRequestSchema.safeParse({ ...derived, org: null }).success
    ).toBe(true);
    expect(
      WorkflowGrantMigrateGitForgeRevokeRequestSchema.safeParse({ ...derived, scopes: [] }).success
    ).toBe(false);
    expect(
      WorkflowGrantMigrateGitForgeRevokeRequestSchema.safeParse({ ...derived, user_id: '' }).success
    ).toBe(false);
    expect(
      WorkflowGrantMigrateGitForgeRevokeRequestSchema.safeParse({ ...derived, idempotency_key: '' })
        .success
    ).toBe(false);
    expect(
      WorkflowGrantMigrateGitForgeRevokeRequestSchema.safeParse({
        ...derived,
        grant_id: GRANT,
      }).success
    ).toBe(false);
  });
});

describe('isCanonicalGitForgeGrantScopeSet', () => {
  it('accepts the four connection shapes at their organization binding', () => {
    expect(isCanonicalGitForgeGrantScopeSet([GITHUB], null)).toBe(true);
    expect(isCanonicalGitForgeGrantScopeSet([GITLAB], null)).toBe(true);
    expect(isCanonicalGitForgeGrantScopeSet([GITLAB], ORG)).toBe(true);
    expect(isCanonicalGitForgeGrantScopeSet([WORKSPACE], ORG)).toBe(true);
    expect(isCanonicalGitForgeGrantScopeSet(CODE_REVIEW, ORG)).toBe(true);
    expect(isCanonicalGitForgeGrantScopeSet([...CODE_REVIEW].reverse(), ORG)).toBe(true);
  });

  it('refuses a connection shape bound to the wrong organization', () => {
    expect(isCanonicalGitForgeGrantScopeSet([GITHUB], ORG)).toBe(false);
    expect(isCanonicalGitForgeGrantScopeSet([WORKSPACE], null)).toBe(false);
    expect(isCanonicalGitForgeGrantScopeSet(CODE_REVIEW, null)).toBe(false);
  });

  it('refuses mixed, partial, duplicated and unknown scope sets', () => {
    expect(isCanonicalGitForgeGrantScopeSet([GITHUB, GITLAB], null)).toBe(false);
    expect(isCanonicalGitForgeGrantScopeSet([WORKSPACE, ...CODE_REVIEW], ORG)).toBe(false);
    expect(isCanonicalGitForgeGrantScopeSet(CODE_REVIEW.slice(0, 2), ORG)).toBe(false);
    expect(isCanonicalGitForgeGrantScopeSet([GITHUB, GITHUB], null)).toBe(false);
    expect(isCanonicalGitForgeGrantScopeSet([], null)).toBe(false);
    expect(isCanonicalGitForgeGrantScopeSet(['cloud-agent-next:sessions.read'], null)).toBe(false);
  });
});
