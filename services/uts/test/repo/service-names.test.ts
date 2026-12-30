import {
  INTERNAL_READ_PROXY_AUDIENCE as STS_READ_PROXY_AUDIENCE,
  SecretCrudApprovalChallengeRequestSchema,
  SecretCrudApproveRequestSchema,
  SecretCrudRejectRequestSchema,
  UTS_STAFF_AUTHORIZATION_HEADER as STS_STAFF_AUTHORIZATION_HEADER,
  USAGE_INGEST_CANARY_TOKEN,
  WEB_CANARY_TOKEN,
  isRegisteredStsScope,
} from '@kilocode/sts-contracts';
import * as leaf from '@kilocode/sts-contracts/service-names';
import {
  DISCORD_RUN_STREAM_PATHS,
  INTERNAL_READ_PROXY_AUDIENCE,
  INTERNAL_READ_PROXY_STAFF_MANAGE_SCOPE,
  KILO_GATEWAY_AUDIENCE,
  KILO_GATEWAY_INFERENCE_SCOPE,
  STS_SECRET_CRUD_APPROVE_SCOPE,
  UTS_ACCOUNT_CHECK_SCOPE,
  UTS_ACCOUNT_IMPORT_SCOPE,
  UTS_AUTHORITY_SCOPE,
  UTS_AUTOMATION_RUNTIME_ADMISSION_SCOPE,
  UTS_BOT_LINK_SCOPE,
  UTS_BOT_RUNTIME_ISSUE_SCOPE,
  UTS_BOT_TOKEN_MINT,
  UTS_BOT_TOKEN_MINT_SCOPE,
  UTS_CI_BOT_ACCOUNT_PROVISION_SCOPE,
  UTS_FEED_AUDIENCE,
  UTS_FEED_READ_SCOPE,
  UTS_FEED_WIDGET_SCOPE,
  UTS_GRANTS_LIVE_SCOPE,
  UTS_KEYS_REVOKE_KID_SCOPE,
  UTS_ORGS_LIST_SCOPE,
  UTS_PREVIEW_SESSION_ISSUE_SCOPE,
  UTS_PREVIEW_SESSION_VERIFY_SCOPE,
  UTS_RECOVERY_CLEAR_SCOPE,
  UTS_RUNTIME_DELEGATION_ACTOR,
  UTS_RUNTIME_DELEGATION_STS_SCOPE,
  UTS_RUNTIME_HANDLE_ISSUE_SCOPE,
  UTS_RUNTIME_HANDLE_VERIFY_SCOPE,
  UTS_SANDBOX_GRANT_ISSUE_SCOPE,
  UTS_SANDBOX_TOKEN_MINT_SCOPE,
  UTS_SCOPE_REGISTRY,
  UTS_SECURITY_PRINCIPAL_SCOPE,
  UTS_SELECTED_ORGANIZATION_GRANTS_CURRENT_SCOPE,
  UTS_SIGNUP_JA4_SCOPE,
  UTS_SIGN_IN_CREATE_SCOPE,
  UTS_SIGN_IN_LINK_SCOPE,
  UTS_SIGN_IN_RESOLVE_SCOPE,
  UTS_SSO_RESOLVE_SCOPE,
  UTS_STAFF_AUTHORIZATION_HEADER,
  UTS_SUBJECT_OPERATIONS,
  UTS_TOKEN_EXCHANGE_STS_SCOPE,
  UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE_SCOPE,
  UTS_WORKFLOW_TOKEN_MINT_SCOPE,
  UTS_WORK_GRANT_DERIVE_SCOPE,
  UTS_WORK_GRANT_LINK_SCOPE,
  UTS_WORK_GRANT_REVOKE_SCOPE,
  UtsAccessTokenClaimsSchema,
} from '@kilocode/uts-contracts';
import { describe, expect, it } from 'vitest';

type Pair = { readonly audience: string; readonly scope: string };

const utsPairs: readonly (readonly [pair: Pair, utsScope: string])[] = [
  [leaf.STS_UTS_AUTHORITY_SYNC, UTS_AUTHORITY_SCOPE],
  [leaf.STS_UTS_SUBJECTS_REVOKE, UTS_SUBJECT_OPERATIONS.revoke.scope],
  [leaf.STS_UTS_BROWSER_SESSIONS_END, UTS_SUBJECT_OPERATIONS['end-browser-sessions'].scope],
  [leaf.STS_UTS_DEVICE_SESSIONS_END, UTS_SUBJECT_OPERATIONS['end-device-sessions'].scope],
  [leaf.STS_UTS_API_CREDENTIALS_REVOKE, UTS_SUBJECT_OPERATIONS['revoke-api-credentials'].scope],
  [leaf.STS_UTS_TOKEN_EXCHANGE, UTS_TOKEN_EXCHANGE_STS_SCOPE],
  [leaf.STS_UTS_DELEGATION_RENEW, UTS_RUNTIME_DELEGATION_STS_SCOPE],
  [leaf.STS_UTS_BOT_TOKEN_MINT, UTS_BOT_TOKEN_MINT_SCOPE],
  [leaf.STS_UTS_CI_BOT_ACCOUNT_PROVISION, UTS_CI_BOT_ACCOUNT_PROVISION_SCOPE],
  [leaf.STS_UTS_WORKFLOW_TOKEN_MINT, UTS_WORKFLOW_TOKEN_MINT_SCOPE],
  [leaf.STS_UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE, UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE_SCOPE],
  [leaf.STS_UTS_KEYS_REVOKE_KID, UTS_KEYS_REVOKE_KID_SCOPE],
  [leaf.STS_UTS_RECOVERY_CLEAR, UTS_RECOVERY_CLEAR_SCOPE],
  [leaf.STS_UTS_WORK_GRANT_REVOKE, UTS_WORK_GRANT_REVOKE_SCOPE],
  [leaf.STS_UTS_WORK_GRANT_DERIVE, UTS_WORK_GRANT_DERIVE_SCOPE],
  [leaf.STS_UTS_WORK_GRANT_RUNTIME, UTS_BOT_RUNTIME_ISSUE_SCOPE],
  [
    leaf.STS_UTS_DISCORD_STREAM_REGISTER,
    DISCORD_RUN_STREAM_PATHS['/internal/discord-stream/register'],
  ],
  [leaf.STS_UTS_DISCORD_STREAM_ISSUE, DISCORD_RUN_STREAM_PATHS['/internal/discord-stream/issue']],
  [leaf.STS_UTS_DISCORD_STREAM_REDEEM, DISCORD_RUN_STREAM_PATHS['/internal/discord-stream/redeem']],
  [leaf.STS_UTS_ACCOUNTS_IMPORT, UTS_ACCOUNT_IMPORT_SCOPE],
  [leaf.STS_UTS_ACCOUNTS_READ, UTS_ACCOUNT_CHECK_SCOPE],
  [leaf.STS_UTS_GRANTS_LIVE_READ, UTS_GRANTS_LIVE_SCOPE],
  [leaf.STS_UTS_SANDBOX_GRANT_ISSUE, UTS_SANDBOX_GRANT_ISSUE_SCOPE],
  [leaf.STS_UTS_SANDBOX_TOKEN_MINT, UTS_SANDBOX_TOKEN_MINT_SCOPE],
  [leaf.STS_UTS_RUNTIME_HANDLE_ISSUE, UTS_RUNTIME_HANDLE_ISSUE_SCOPE],
  [leaf.STS_UTS_RUNTIME_HANDLE_VERIFY, UTS_RUNTIME_HANDLE_VERIFY_SCOPE],
  [leaf.STS_UTS_PREVIEW_SESSION_ISSUE, UTS_PREVIEW_SESSION_ISSUE_SCOPE],
  [leaf.STS_UTS_PREVIEW_SESSION_VERIFY, UTS_PREVIEW_SESSION_VERIFY_SCOPE],
  [
    leaf.STS_UTS_SELECTED_ORGANIZATION_GRANTS_CURRENT,
    UTS_SELECTED_ORGANIZATION_GRANTS_CURRENT_SCOPE,
  ],
  [leaf.STS_UTS_SIGNUP_JA4_WRITE, UTS_SIGNUP_JA4_SCOPE],
];

const webPairs: readonly (readonly [pair: Pair, utsScope: string])[] = [
  [leaf.STS_WEB_SECURITY_ANALYSIS_PRINCIPAL_RESOLVE, UTS_SECURITY_PRINCIPAL_SCOPE],
  [leaf.STS_WEB_WORK_GRANT_LINK_VALIDATE, UTS_WORK_GRANT_LINK_SCOPE],
  [leaf.STS_WEB_CLOUD_AGENT_AUTOMATION_AUTHORIZE, UTS_AUTOMATION_RUNTIME_ADMISSION_SCOPE],
  [leaf.STS_WEB_BOT_LINK_VALIDATE, UTS_BOT_LINK_SCOPE],
  [leaf.STS_WEB_UTS_SIGN_IN_RESOLVE, UTS_SIGN_IN_RESOLVE_SCOPE],
  [leaf.STS_WEB_UTS_SIGN_IN_CREATE, UTS_SIGN_IN_CREATE_SCOPE],
  [leaf.STS_WEB_UTS_SIGN_IN_LINK, UTS_SIGN_IN_LINK_SCOPE],
  [leaf.STS_WEB_UTS_SSO_RESOLVE, UTS_SSO_RESOLVE_SCOPE],
  [leaf.STS_WEB_UTS_ORGS_LIST, UTS_ORGS_LIST_SCOPE],
];

describe('shared service names', () => {
  it('pins every UTS consumer scope to a registered STS pair', () => {
    for (const [pair, utsScope] of [...utsPairs, ...webPairs]) {
      expect(pair.scope).toBe(utsScope);
      expect(isRegisteredStsScope(pair.audience, pair.scope)).toBe(true);
    }
    expect(UTS_RUNTIME_DELEGATION_ACTOR).toBe(leaf.UTS_RUNTIME_DELEGATION_ACTOR);
    expect(UTS_RUNTIME_DELEGATION_ACTOR).toBe('cloud-agent-next');
    expect(UTS_BOT_TOKEN_MINT).toBe(leaf.STS_UTS_BOT_TOKEN_MINT);
    expect(UTS_FEED_AUDIENCE).toBe(leaf.STS_UTS_FEED_REVOCATION_READ.audience);
    expect(UTS_FEED_READ_SCOPE).toBe(leaf.STS_UTS_FEED_REVOCATION_READ.scope);
    expect(UTS_FEED_WIDGET_SCOPE).toBe(leaf.STS_UTS_FEED_WIDGET_READ.scope);
    expect(KILO_GATEWAY_AUDIENCE).toBe(leaf.KILO_GATEWAY_AUDIENCE);
    expect(KILO_GATEWAY_AUDIENCE).toBe('kilo-gateway');
    expect(KILO_GATEWAY_INFERENCE_SCOPE).toBe(leaf.KILO_GATEWAY_INFERENCE_SCOPE);
    expect(KILO_GATEWAY_INFERENCE_SCOPE).toBe('kilo-gateway:inference');
  });

  it('keeps canary, egress and read-proxy registrations explicit', () => {
    for (const pair of [
      WEB_CANARY_TOKEN,
      USAGE_INGEST_CANARY_TOKEN,
      leaf.STS_UTS_FEED_REVOCATION_READ,
      leaf.STS_UTS_FEED_WIDGET_READ,
      leaf.STS_INTERNAL_READ_PROXY_TOKENS_MANAGE,
      leaf.STS_INTERNAL_READ_PROXY_SUBJECTS_REVOKE,
      leaf.STS_INTERNAL_READ_PROXY_SENTRY_READ,
      leaf.STS_INTERNAL_READ_PROXY_AXIOM_READ,
      leaf.STS_INTERNAL_READ_PROXY_DB_EXPLAIN,
      leaf.STS_INTERNAL_READ_PROXY_POSTHOG_READ,
      leaf.STS_INTERNAL_READ_PROXY_PERF_PROFILE_READ,
      leaf.STS_WEB_INTERNAL_READ_PROXY_ELIGIBILITY_READ,

      ...leaf.STS_GITHUB_EGRESS_REST_SCOPES,
      ...leaf.STS_GITHUB_EGRESS_GIT_SCOPES,
    ]) {
      expect(isRegisteredStsScope(pair.audience, pair.scope)).toBe(true);
    }
    expect(leaf.STS_GITHUB_EGRESS_REST_AUDIENCE).not.toBe(leaf.STS_GITHUB_EGRESS_GIT_AUDIENCE);
    expect(INTERNAL_READ_PROXY_AUDIENCE).toBe(STS_READ_PROXY_AUDIENCE);
    expect(INTERNAL_READ_PROXY_STAFF_MANAGE_SCOPE).toBe(
      leaf.INTERNAL_READ_PROXY_STAFF_MANAGE_SCOPE
    );
    expect(UTS_SCOPE_REGISTRY[INTERNAL_READ_PROXY_STAFF_MANAGE_SCOPE]?.stepUp).toBe(true);
  });

  it('shares the secret-CRUD approval boundaries and preserves header casings', () => {
    expect(UTS_SCOPE_REGISTRY[leaf.STS_SECRET_CRUD.scope]).toMatchObject({
      stepUp: true,
      privileged: true,
      accountOnly: true,
      requiresSession: true,
    });
    expect(UTS_SCOPE_REGISTRY[leaf.STS_SECRET_CRUD_APPROVE.scope]).toMatchObject({
      stepUp: true,
      privileged: true,
      accountOnly: true,
      requiresSession: true,
    });
    expect(STS_SECRET_CRUD_APPROVE_SCOPE).toBe(leaf.STS_SECRET_CRUD_APPROVE.scope);
    expect(UTS_STAFF_AUTHORIZATION_HEADER).toBe(STS_STAFF_AUTHORIZATION_HEADER);
    expect(UTS_STAFF_AUTHORIZATION_HEADER).toBe('X-Uts-Staff-Authorization');

    const requestId = '123e4567-e89b-42d3-a456-426614174000';
    for (const schema of [SecretCrudApproveRequestSchema, SecretCrudRejectRequestSchema]) {
      expect(schema.safeParse({ requestId, approvalNonce: 'n'.repeat(32) }).success).toBe(true);
      expect(schema.safeParse({ requestId, approvalNonce: 'n'.repeat(31) }).success).toBe(false);
      expect(schema.safeParse({ requestId, approvalNonce: 'n'.repeat(129) }).success).toBe(false);
    }
    expect(
      SecretCrudApprovalChallengeRequestSchema.safeParse({ requestId, decision: 'approve' }).success
    ).toBe(true);
    expect(
      SecretCrudApprovalChallengeRequestSchema.safeParse({
        requestId,
        decision: 'secret_crud_approve',
      }).success
    ).toBe(false);

    const base = {
      iss: 'https://uts.example.test',
      exp: 200,
      aud: 'sts',
      sub: 'operator-1',
      client_id: 'kilo-web',
      iat: 100,
      jti: requestId,
      scope: leaf.STS_SECRET_CRUD_APPROVE.scope,
      env: 'production',
    };
    const claims = {
      ...base,
      decision_binding: {
        action: 'secret_crud_approve',
        request_id: requestId,
        nonce: 'n'.repeat(32),
      },
    };
    expect(UtsAccessTokenClaimsSchema.safeParse(claims).success).toBe(true);
    expect(UtsAccessTokenClaimsSchema.safeParse(base).success).toBe(false);
    expect(
      UtsAccessTokenClaimsSchema.safeParse({ ...claims, scope: leaf.STS_SECRET_CRUD.scope }).success
    ).toBe(false);
    expect(
      UtsAccessTokenClaimsSchema.safeParse({
        ...claims,
        decision_binding: { ...claims.decision_binding, nonce: 'n'.repeat(129) },
      }).success
    ).toBe(false);
    expect(
      UtsAccessTokenClaimsSchema.safeParse({
        ...claims,
        decision_binding: { ...claims.decision_binding, action: 'approve' },
      }).success
    ).toBe(false);
  });
});
