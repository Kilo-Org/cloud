import {
  INTERNAL_READ_PROXY_AUDIENCE as STS_READ_PROXY_AUDIENCE,
  SecretCrudApprovalChallengeRequestSchema,
  SecretCrudApproveRequestSchema,
  SecretCrudRejectRequestSchema,
  STS_SECRET_CRUD,
  STS_SECRET_CRUD_APPROVE,
  STS_SCOPE_REGISTRY,
  UTS_STAFF_AUTHORIZATION_HEADER as STS_STAFF_AUTHORIZATION_HEADER,
  USAGE_INGEST_CANARY_TOKEN,
  WEB_CANARY_TOKEN,
  isRegisteredStsScope,
} from '@kilocode/sts-contracts';
import {
  INTERNAL_READ_PROXY_AUDIENCE as LEAF_READ_PROXY_AUDIENCE,
  INTERNAL_READ_PROXY_STAFF_MANAGE_SCOPE,
  STS_GITHUB_EGRESS_GIT_AUDIENCE,
  STS_GITHUB_EGRESS_GIT_SCOPES,
  STS_GITHUB_EGRESS_REST_AUDIENCE,
  STS_GITHUB_EGRESS_REST_SCOPES,
  STS_INTERNAL_READ_PROXY_SENTRY_READ,
  STS_INTERNAL_READ_PROXY_SUBJECTS_REVOKE,
  STS_INTERNAL_READ_PROXY_TOKENS_MANAGE,
  STS_SECRET_CRUD as LEAF_STS_SECRET_CRUD,
  STS_SECRET_CRUD_APPROVE as LEAF_STS_SECRET_CRUD_APPROVE,
  STS_UTS_ACCOUNTS_IMPORT,
  STS_UTS_ACCOUNTS_READ,
  STS_UTS_API_CREDENTIALS_REVOKE,
  STS_UTS_AUTHORITY_SYNC,
  STS_UTS_BOT_KEY_LOOKUP,
  STS_UTS_BOT_TOKEN_MINT,
  STS_UTS_BROWSER_SESSIONS_END,
  STS_UTS_CI_BOT_ACCOUNT_PROVISION,
  STS_UTS_DELEGATION_RENEW,
  STS_UTS_DEVICE_SESSIONS_END,
  STS_UTS_DISCORD_STREAM_ISSUE,
  STS_UTS_DISCORD_STREAM_REDEEM,
  STS_UTS_DISCORD_STREAM_REGISTER,
  STS_UTS_FEED_REVOCATION_READ,
  STS_UTS_GRANTS_LIVE_READ,
  STS_UTS_KEYS_REVOKE_KID,
  STS_UTS_PAT_LOOKUP,
  STS_UTS_PREVIEW_SESSION_ISSUE,
  STS_UTS_PREVIEW_SESSION_VERIFY,
  STS_UTS_RECOVERY_CLEAR,
  STS_UTS_RUNTIME_HANDLE_ISSUE,
  STS_UTS_RUNTIME_HANDLE_VERIFY,
  STS_UTS_SANDBOX_GRANT_ISSUE,
  STS_UTS_SANDBOX_PAT_LOOKUP,
  STS_UTS_SANDBOX_TOKEN_MINT,
  STS_UTS_SELECTED_ORGANIZATION_GRANTS_CURRENT,
  STS_UTS_SIGNUP_JA4_WRITE,
  STS_UTS_SUBJECTS_REVOKE,
  STS_UTS_TOKEN_EXCHANGE,
  STS_UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE,
  STS_UTS_WORKFLOW_TOKEN_MINT,
  STS_UTS_WORK_GRANT_DERIVE,
  STS_UTS_WORK_GRANT_REVOKE,
  STS_UTS_WORK_GRANT_RUNTIME,
  STS_WEB_BOT_LINK_VALIDATE,
  STS_WEB_CLOUD_AGENT_AUTOMATION_AUTHORIZE,
  STS_WEB_INTERNAL_READ_PROXY_ELIGIBILITY_READ,
  STS_WEB_SECURITY_ANALYSIS_PRINCIPAL_RESOLVE,
  STS_WEB_UTS_ORGS_LIST,
  STS_WEB_UTS_SIGN_IN_CREATE,
  STS_WEB_UTS_SIGN_IN_RESOLVE,
  STS_WEB_UTS_SSO_RESOLVE,
  STS_WEB_WORK_GRANT_LINK_VALIDATE,
} from '@kilocode/sts-contracts/service-names';
import {
  DISCORD_RUN_STREAM_PATHS,
  INTERNAL_READ_PROXY_AUDIENCE,
  INTERNAL_READ_PROXY_STAFF_MANAGE_SCOPE as UTS_READ_PROXY_STAFF_MANAGE_SCOPE,
  SESSION_INGEST_RUNTIME_MINT_STS_SCOPE,
  STS_SECRET_CRUD_APPROVE_SCOPE,
  UTS_ACCOUNT_CHECK_SCOPE,
  UTS_ACCOUNT_IMPORT_SCOPE,
  UTS_AUTHORITY_SCOPE,
  UTS_AUTOMATION_RUNTIME_ADMISSION_SCOPE,
  UTS_BOT_LINK_SCOPE,
  UTS_BOT_RUNTIME_ISSUE_SCOPE,
  UTS_BOT_TOKEN_MINT_SCOPE,
  UTS_CI_BOT_ACCOUNT_PROVISION_SCOPE,
  UTS_FEED_AUDIENCE,
  UTS_FEED_READ_SCOPE,
  UTS_GRANTS_LIVE_SCOPE,
  UTS_KEYS_REVOKE_KID_SCOPE,
  UTS_ORGS_LIST_SCOPE,
  UTS_PREVIEW_SESSION_ISSUE_SCOPE,
  UTS_PREVIEW_SESSION_VERIFY_SCOPE,
  UTS_RECOVERY_CLEAR_SCOPE,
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

/**
 * The shared service names (ownership IDs 73-79): both contract packages spell each pair, so this
 * executable parity check pins every UTS export to the canonical STS leaf spelling and to the
 * STS registry, without deriving any grant. UTS keeps its receiver checks; STS keeps the
 * registry and its policies.
 */
type Pair = { readonly audience: string; readonly scope: string };

const utsAudienceRows: readonly { pair: Pair; utsScope: string; literal: string }[] = [
  { pair: STS_UTS_AUTHORITY_SYNC, utsScope: UTS_AUTHORITY_SCOPE, literal: 'uts:authority.sync' },
  {
    pair: STS_UTS_SUBJECTS_REVOKE,
    utsScope: UTS_SUBJECT_OPERATIONS.revoke.scope,
    literal: 'uts:subjects.revoke',
  },
  {
    pair: STS_UTS_BROWSER_SESSIONS_END,
    utsScope: UTS_SUBJECT_OPERATIONS['end-browser-sessions'].scope,
    literal: 'uts:browser-sessions.end',
  },
  {
    pair: STS_UTS_DEVICE_SESSIONS_END,
    utsScope: UTS_SUBJECT_OPERATIONS['end-device-sessions'].scope,
    literal: 'uts:device-sessions.end',
  },
  {
    pair: STS_UTS_API_CREDENTIALS_REVOKE,
    utsScope: UTS_SUBJECT_OPERATIONS['revoke-api-credentials'].scope,
    literal: 'uts:api-credentials.revoke',
  },
  {
    pair: STS_UTS_TOKEN_EXCHANGE,
    utsScope: UTS_TOKEN_EXCHANGE_STS_SCOPE,
    literal: 'uts:token-exchange',
  },
  {
    pair: STS_UTS_DELEGATION_RENEW,
    utsScope: UTS_RUNTIME_DELEGATION_STS_SCOPE,
    literal: 'uts:delegation-renew',
  },
  {
    pair: STS_UTS_BOT_TOKEN_MINT,
    utsScope: UTS_BOT_TOKEN_MINT_SCOPE,
    literal: 'uts:bot-token.mint',
  },
  {
    pair: STS_UTS_CI_BOT_ACCOUNT_PROVISION,
    utsScope: UTS_CI_BOT_ACCOUNT_PROVISION_SCOPE,
    literal: 'uts:ci-bot-account.provision',
  },
  {
    pair: STS_UTS_WORKFLOW_TOKEN_MINT,
    utsScope: UTS_WORKFLOW_TOKEN_MINT_SCOPE,
    literal: 'uts:workflow-token.mint',
  },
  {
    pair: STS_UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE,
    utsScope: UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE_SCOPE,
    literal: 'uts:workflow-grant.migrate-git-forge',
  },
  {
    pair: STS_UTS_KEYS_REVOKE_KID,
    utsScope: UTS_KEYS_REVOKE_KID_SCOPE,
    literal: 'uts:keys.revoke-kid',
  },
  {
    pair: STS_UTS_RECOVERY_CLEAR,
    utsScope: UTS_RECOVERY_CLEAR_SCOPE,
    literal: 'uts:recovery.clear',
  },
  {
    pair: STS_UTS_WORK_GRANT_REVOKE,
    utsScope: UTS_WORK_GRANT_REVOKE_SCOPE,
    literal: 'uts:work-grant.revoke',
  },
  {
    pair: STS_UTS_WORK_GRANT_DERIVE,
    utsScope: UTS_WORK_GRANT_DERIVE_SCOPE,
    literal: 'uts:work-grant.derive',
  },
  {
    pair: STS_UTS_WORK_GRANT_RUNTIME,
    utsScope: UTS_BOT_RUNTIME_ISSUE_SCOPE,
    literal: 'uts:work-grant.runtime',
  },
  {
    pair: STS_UTS_DISCORD_STREAM_REGISTER,
    utsScope: DISCORD_RUN_STREAM_PATHS['/internal/discord-stream/register'],
    literal: 'uts:discord-stream.register',
  },
  {
    pair: STS_UTS_DISCORD_STREAM_ISSUE,
    utsScope: DISCORD_RUN_STREAM_PATHS['/internal/discord-stream/issue'],
    literal: 'uts:discord-stream.issue',
  },
  {
    pair: STS_UTS_DISCORD_STREAM_REDEEM,
    utsScope: DISCORD_RUN_STREAM_PATHS['/internal/discord-stream/redeem'],
    literal: 'uts:discord-stream.redeem',
  },
  {
    pair: STS_UTS_ACCOUNTS_IMPORT,
    utsScope: UTS_ACCOUNT_IMPORT_SCOPE,
    literal: 'uts:accounts.import',
  },
  { pair: STS_UTS_ACCOUNTS_READ, utsScope: UTS_ACCOUNT_CHECK_SCOPE, literal: 'uts:accounts.read' },
  {
    pair: STS_UTS_GRANTS_LIVE_READ,
    utsScope: UTS_GRANTS_LIVE_SCOPE,
    literal: 'uts:grants.live.read',
  },
  {
    pair: STS_UTS_SANDBOX_GRANT_ISSUE,
    utsScope: UTS_SANDBOX_GRANT_ISSUE_SCOPE,
    literal: 'uts:sandbox-grant.issue',
  },
  {
    pair: STS_UTS_SANDBOX_TOKEN_MINT,
    utsScope: UTS_SANDBOX_TOKEN_MINT_SCOPE,
    literal: 'uts:sandbox-token.mint',
  },
  {
    pair: STS_UTS_RUNTIME_HANDLE_ISSUE,
    utsScope: UTS_RUNTIME_HANDLE_ISSUE_SCOPE,
    literal: 'uts:runtime-handle.issue',
  },
  {
    pair: STS_UTS_RUNTIME_HANDLE_VERIFY,
    utsScope: UTS_RUNTIME_HANDLE_VERIFY_SCOPE,
    literal: 'uts:runtime-handle.verify',
  },
  {
    pair: STS_UTS_PREVIEW_SESSION_ISSUE,
    utsScope: UTS_PREVIEW_SESSION_ISSUE_SCOPE,
    literal: 'uts:preview-session.issue',
  },
  {
    pair: STS_UTS_PREVIEW_SESSION_VERIFY,
    utsScope: UTS_PREVIEW_SESSION_VERIFY_SCOPE,
    literal: 'uts:preview-session.verify',
  },
  {
    pair: STS_UTS_SELECTED_ORGANIZATION_GRANTS_CURRENT,
    utsScope: UTS_SELECTED_ORGANIZATION_GRANTS_CURRENT_SCOPE,
    literal: 'uts:selected-organization-grants.current',
  },
  {
    pair: STS_UTS_SIGNUP_JA4_WRITE,
    utsScope: UTS_SIGNUP_JA4_SCOPE,
    literal: 'uts:signup-ja4.write',
  },
];

const lookupRows: readonly { pair: Pair; literal: string }[] = [
  { pair: STS_UTS_PAT_LOOKUP, literal: 'uts:pats.lookup' },
  { pair: STS_UTS_BOT_KEY_LOOKUP, literal: 'uts:bot-keys.lookup' },
  { pair: STS_UTS_SANDBOX_PAT_LOOKUP, literal: 'uts:sandbox-pats.lookup' },
];

const webRows: readonly { pair: Pair; utsScope: string; literal: string }[] = [
  {
    pair: STS_WEB_SECURITY_ANALYSIS_PRINCIPAL_RESOLVE,
    utsScope: UTS_SECURITY_PRINCIPAL_SCOPE,
    literal: 'web:security-analysis.principal.resolve',
  },
  {
    pair: STS_WEB_WORK_GRANT_LINK_VALIDATE,
    utsScope: UTS_WORK_GRANT_LINK_SCOPE,
    literal: 'web:work-grant-link.validate',
  },
  {
    pair: STS_WEB_CLOUD_AGENT_AUTOMATION_AUTHORIZE,
    utsScope: UTS_AUTOMATION_RUNTIME_ADMISSION_SCOPE,
    literal: 'web:cloud-agent-automation.authorize',
  },
  {
    pair: STS_WEB_BOT_LINK_VALIDATE,
    utsScope: UTS_BOT_LINK_SCOPE,
    literal: 'web:bot-link.validate',
  },
  {
    pair: STS_WEB_UTS_SIGN_IN_RESOLVE,
    utsScope: UTS_SIGN_IN_RESOLVE_SCOPE,
    literal: 'web:uts-sign-in.resolve',
  },
  {
    pair: STS_WEB_UTS_SIGN_IN_CREATE,
    utsScope: UTS_SIGN_IN_CREATE_SCOPE,
    literal: 'web:uts-sign-in.create',
  },
  {
    pair: STS_WEB_UTS_SSO_RESOLVE,
    utsScope: UTS_SSO_RESOLVE_SCOPE,
    literal: 'web:uts-sso.resolve',
  },
  { pair: STS_WEB_UTS_ORGS_LIST, utsScope: UTS_ORGS_LIST_SCOPE, literal: 'web:uts-orgs.list' },
];

describe('service names shared by the STS and UTS contracts', () => {
  it('pins every UTS-audience export to its registered STS pair', () => {
    for (const { pair, utsScope, literal } of utsAudienceRows) {
      expect(pair.audience).toBe('uts');
      expect(pair.scope).toBe(literal);
      expect(utsScope).toBe(literal);
      expect(isRegisteredStsScope(pair.audience, pair.scope)).toBe(true);
    }
    for (const { pair, literal } of lookupRows) {
      expect(pair.scope).toBe(literal);
      expect(isRegisteredStsScope(pair.audience, pair.scope)).toBe(true);
    }
  });

  it('keeps the registered UTS audience in its exact order and adds no runtime mint', () => {
    expect(STS_SCOPE_REGISTRY.uts?.scopes).toEqual([
      // Every row through the preview-session verify, in the rows' order.
      ...utsAudienceRows.slice(0, 28).map(row => row.literal),
      'uts:pats.lookup',
      'uts:bot-keys.lookup',
      'uts:sandbox-pats.lookup',
      'uts:selected-organization-grants.current',
      'uts:signup-ja4.write',
    ]);
    expect(STS_SCOPE_REGISTRY.uts?.scopes).not.toContain(SESSION_INGEST_RUNTIME_MINT_STS_SCOPE);
  });

  it('pins the web callback exports and the feed read pair', () => {
    for (const { pair, utsScope, literal } of webRows) {
      expect(pair.audience).toBe('web');
      expect(pair.scope).toBe(literal);
      expect(utsScope).toBe(literal);
      expect(isRegisteredStsScope(pair.audience, pair.scope)).toBe(true);
    }
    expect(STS_UTS_FEED_REVOCATION_READ.audience).toBe('uts-feed');
    expect(STS_UTS_FEED_REVOCATION_READ.scope).toBe('uts-feed:revocation.read');
    expect(UTS_FEED_AUDIENCE).toBe(STS_UTS_FEED_REVOCATION_READ.audience);
    expect(UTS_FEED_READ_SCOPE).toBe(STS_UTS_FEED_REVOCATION_READ.scope);
    expect(isRegisteredStsScope('uts-feed', 'uts-feed:revocation.read')).toBe(true);
  });

  it('keeps the canary pair registered and the denied probe separate', () => {
    expect(WEB_CANARY_TOKEN).toEqual({ audience: 'web', scope: 'web:sts.canary' });
    expect(USAGE_INGEST_CANARY_TOKEN).toEqual({
      audience: 'usage-ingest',
      scope: 'usage-ingest:sts.canary',
    });
    expect(isRegisteredStsScope(WEB_CANARY_TOKEN.audience, WEB_CANARY_TOKEN.scope)).toBe(true);
    expect(
      isRegisteredStsScope(USAGE_INGEST_CANARY_TOKEN.audience, USAGE_INGEST_CANARY_TOKEN.scope)
    ).toBe(true);
    expect(STS_SCOPE_REGISTRY.canary?.scopes).toEqual(['canary:denied-probe']);
  });

  it('keeps both GitHub egress audiences distinct with every caller pair listed', () => {
    expect(STS_GITHUB_EGRESS_REST_AUDIENCE).toBe('github-egress-rest');
    expect(STS_GITHUB_EGRESS_GIT_AUDIENCE).toBe('github-egress-git');
    expect(STS_GITHUB_EGRESS_REST_SCOPES.map(pair => pair.scope)).toEqual([
      'github-egress-rest:git-token-service',
      'github-egress-rest:cloud-agent-next',
      'github-egress-rest:web',
      'github-egress-rest:cloudflare-security-sync',
      'github-egress-rest:security-auto-analysis',
    ]);
    expect(STS_GITHUB_EGRESS_GIT_SCOPES.map(pair => pair.scope)).toEqual([
      'github-egress-git:git-token-service',
      'github-egress-git:web',
      'github-egress-git:cloudflare-security-sync',
      'github-egress-git:security-auto-analysis',
    ]);
    for (const pair of [...STS_GITHUB_EGRESS_REST_SCOPES, ...STS_GITHUB_EGRESS_GIT_SCOPES]) {
      expect(pair.audience).toBe(pair.scope.split(':')[0]);
      expect(isRegisteredStsScope(pair.audience, pair.scope)).toBe(true);
    }
  });

  it('pins the internal-read-proxy audience and staff scope across both contracts', () => {
    expect(LEAF_READ_PROXY_AUDIENCE).toBe('internal-read-proxy');
    expect(STS_READ_PROXY_AUDIENCE).toBe(LEAF_READ_PROXY_AUDIENCE);
    expect(INTERNAL_READ_PROXY_AUDIENCE).toBe(LEAF_READ_PROXY_AUDIENCE);
    expect(INTERNAL_READ_PROXY_STAFF_MANAGE_SCOPE).toBe('internal-read-proxy:staff.manage');
    expect(UTS_READ_PROXY_STAFF_MANAGE_SCOPE).toBe(INTERNAL_READ_PROXY_STAFF_MANAGE_SCOPE);
    for (const pair of [
      STS_INTERNAL_READ_PROXY_TOKENS_MANAGE,
      STS_INTERNAL_READ_PROXY_SUBJECTS_REVOKE,
      STS_INTERNAL_READ_PROXY_SENTRY_READ,
      STS_WEB_INTERNAL_READ_PROXY_ELIGIBILITY_READ,
    ]) {
      expect(isRegisteredStsScope(pair.audience, pair.scope)).toBe(true);
    }
    expect(UTS_SCOPE_REGISTRY[UTS_READ_PROXY_STAFF_MANAGE_SCOPE]?.stepUp).toBe(true);
  });

  it('pins the secret-CRUD scopes, the staff header casings, and the approval constraints', () => {
    expect(STS_SECRET_CRUD).toEqual(LEAF_STS_SECRET_CRUD);
    expect(STS_SECRET_CRUD_APPROVE).toEqual(LEAF_STS_SECRET_CRUD_APPROVE);
    expect(STS_SECRET_CRUD.scope).toBe('sts:secret-crud');
    expect(STS_SECRET_CRUD_APPROVE.scope).toBe('sts:secret-crud.approve');
    expect(STS_SECRET_CRUD_APPROVE_SCOPE).toBe(STS_SECRET_CRUD_APPROVE.scope);
    expect(isRegisteredStsScope(STS_SECRET_CRUD.audience, STS_SECRET_CRUD.scope)).toBe(true);
    expect(UTS_SCOPE_REGISTRY[STS_SECRET_CRUD.scope]).toBeDefined();
    expect(UTS_SCOPE_REGISTRY[STS_SECRET_CRUD_APPROVE.scope]?.stepUp).toBe(true);
    // Each package preserves its emitted header casing; HTTP header names ignore case.
    expect(UTS_STAFF_AUTHORIZATION_HEADER).toBe('X-Uts-Staff-Authorization');
    expect(STS_STAFF_AUTHORIZATION_HEADER).toBe('x-uts-staff-authorization');
    expect(UTS_STAFF_AUTHORIZATION_HEADER.toLowerCase()).toBe(STS_STAFF_AUTHORIZATION_HEADER);

    const requestId = '123e4567-e89b-42d3-a456-426614174000';
    for (const schema of [SecretCrudApproveRequestSchema, SecretCrudRejectRequestSchema]) {
      expect(schema.safeParse({ requestId, approvalNonce: 'n'.repeat(32) }).success).toBe(true);
      expect(schema.safeParse({ requestId, approvalNonce: 'n'.repeat(128) }).success).toBe(true);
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

    const baseClaims = {
      iss: 'https://uts.example.test',
      exp: 200,
      aud: 'sts',
      sub: 'operator-1',
      client_id: 'kilo-web',
      iat: 100,
      jti: requestId,
      scope: STS_SECRET_CRUD_APPROVE.scope,
      env: 'production',
    };
    const claims = {
      ...baseClaims,
      decision_binding: {
        action: 'secret_crud_approve',
        request_id: requestId,
        nonce: 'n'.repeat(32),
      },
    };
    expect(UtsAccessTokenClaimsSchema.safeParse(claims).success).toBe(true);
    expect(
      UtsAccessTokenClaimsSchema.safeParse({ ...claims, scope: STS_SECRET_CRUD.scope }).success
    ).toBe(false);
    expect(UtsAccessTokenClaimsSchema.safeParse(baseClaims).success).toBe(false);
    expect(
      UtsAccessTokenClaimsSchema.safeParse({
        ...claims,
        decision_binding: { ...claims.decision_binding, nonce: 'n'.repeat(31) },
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
