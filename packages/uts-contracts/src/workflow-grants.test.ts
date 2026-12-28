import { describe, expect, it } from 'vitest';
import { BITBUCKET_CODE_REVIEW_SCOPES, SANDBOX_V1_SCOPES, utsScopeEntry } from './scopes';
import {
  FactoryWorkflowBindingSchema,
  FactoryWorkflowManageRequestSchema,
  UTS_FACTORY_WORKFLOW_PURPOSE,
  UTS_FACTORY_WORKFLOW_WORKLOAD,
  UTS_GIT_FORGE_PURPOSE,
  UTS_GIT_FORGE_WORKLOAD,
  UTS_DIRECT_WORKFLOW_CLAIM_KEYS,
  UTS_WORKFLOW_PURPOSES,
  UtsDirectWorkflowTokenClaimsSchema,
  WorkflowGrantRequestSchema,
  WorkflowTokenRequestSchema,
  workflowScopeEligible,
  WorkflowGrantMigrateGitForgeRequestSchema,
  WorkflowGrantMigrateGitForgeRevokeRequestSchema,
  deriveMigratedGitForgeGrantId,
  deriveFactoryWorkflowGrantId,
  hasOnlyDirectWorkflowClaims,
  isCanonicalGitForgeGrantScopeSet,
} from './workflow-grants';
import {
  BOT_RUNTIME_PURPOSES,
  BOT_SESSION_APPLICATIONS,
  BotRuntimePurposeSchema,
} from './work-grants';

const ORG = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
const GRANT = '12345678-abcd-4567-8abc-123456789abc';
const GITHUB = 'git-token-service:github-user-authorizations.read';
const GITLAB = 'git-token-service:gitlab.credentials.read';
const WORKSPACE = 'git-token-service:bitbucket.workspace-access-token';
const CODE_REVIEW = Object.values(BITBUCKET_CODE_REVIEW_SCOPES);

describe('Factory workflow consent', () => {
  const factory = {
    workspaceId: ORG,
    workflowId: GRANT,
    activationVersion: 'fe867400-6033-4e4f-a85a-a735f4ae85bd',
    repository: 'kilo-org/test.repo_1',
  };
  const request = {
    purpose: 'factory-workflow',
    scopes: [SANDBOX_V1_SCOPES.use],
    org: ORG,
    factory,
    idempotency_key: GRANT,
  };

  it('accepts only organization Sandbox use with the approved binding and no work target', () => {
    expect(UTS_WORKFLOW_PURPOSES['factory-workflow']).toBe('factory');
    const entry = utsScopeEntry(SANDBOX_V1_SCOPES.use);
    expect(entry?.delegable).toBe(false);
    expect(entry && workflowScopeEligible(SANDBOX_V1_SCOPES.use, entry)).toBe(true);
    expect(WorkflowGrantRequestSchema.parse(request)).toEqual(request);
    for (const edit of [
      { org: undefined },
      { factory: undefined },
      { idempotency_key: undefined },
      { idempotency_key: 'invalid' },
      { purpose: 'git-forge' },
      { scopes: [SANDBOX_V1_SCOPES.config] },
      { scopes: [...request.scopes, GITHUB] },
      { target: `review-installation:${ORG}` },
      { factory: { ...factory, other: 'field' } },
      { factory: { ...factory, activationVersion: 'v1' } },
    ])
      expect(WorkflowGrantRequestSchema.safeParse({ ...request, ...edit }).success).toBe(false);
    const mint = { grant_id: GRANT, scope: SANDBOX_V1_SCOPES.use };
    expect(WorkflowTokenRequestSchema.safeParse({ ...mint, factory }).success).toBe(false);
    expect(
      WorkflowTokenRequestSchema.safeParse({ ...mint, target: factory.repository }).success
    ).toBe(false);
  });

  it('canonicalizes the management key and binding without admitting unbound fields', async () => {
    const manage = {
      idempotency_key: GRANT.toUpperCase(),
      user_id: 'app-user-42',
      org: ORG.toUpperCase(),
      factory: { ...factory, workflowId: factory.workflowId.toUpperCase() },
    };
    expect(FactoryWorkflowManageRequestSchema.parse(manage)).toEqual({
      ...manage,
      idempotency_key: GRANT,
      org: ORG,
      factory,
    });
    for (const edit of [
      { idempotency_key: undefined },
      { user_id: '' },
      { factory: undefined },
      { grant_id: GRANT },
      { purpose: 'git-forge' },
    ]) {
      expect(FactoryWorkflowManageRequestSchema.safeParse({ ...manage, ...edit }).success).toBe(
        false
      );
    }
    const key = {
      environment: 'development' as const,
      accountId: manage.user_id,
      idempotencyKey: manage.idempotency_key,
    };
    const grantId = await deriveFactoryWorkflowGrantId(key);
    expect(
      WorkflowTokenRequestSchema.parse({ grant_id: grantId, scope: SANDBOX_V1_SCOPES.use }).grant_id
    ).toBe(grantId);
    expect(await deriveFactoryWorkflowGrantId({ ...key, idempotencyKey: GRANT })).toBe(grantId);
    expect(await deriveFactoryWorkflowGrantId({ ...key, accountId: 'other' })).not.toBe(grantId);
    expect(await deriveFactoryWorkflowGrantId({ ...key, environment: 'production' })).not.toBe(
      grantId
    );
    expect(await deriveFactoryWorkflowGrantId({ ...key, idempotencyKey: ORG })).not.toBe(grantId);
  });

  it.each([
    'repo',
    '/repo',
    'Org/Repo',
    'https://github.com/org/repo',
    'org/repo.git',
    'org/repo/other',
    'org/..',
    'org/.',
    'org/repo#ref',
    'org/repo ',
    '-org/repo',
    'bad--owner/repo',
    'org%2frepo',
    'org/repo\n',
    `${'a'.repeat(40)}/repo`,
    `org/${'a'.repeat(101)}`,
  ])('rejects a noncanonical repository: %j', repository => {
    expect(FactoryWorkflowBindingSchema.safeParse({ ...factory, repository }).success).toBe(false);
  });
});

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

  it('canonicalizes an uppercase organization UUID and preserves null and omission', () => {
    expect(
      WorkflowGrantMigrateGitForgeRequestSchema.parse({ ...request, org: ORG.toUpperCase() }).org
    ).toBe(ORG);
    expect(
      WorkflowGrantMigrateGitForgeRequestSchema.parse({ ...request, org: null }).org
    ).toBeNull();
    expect(
      WorkflowGrantMigrateGitForgeRequestSchema.parse({ ...request, org: undefined }).org
    ).toBeUndefined();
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

  it('canonicalizes uppercase organization and grant UUIDs', () => {
    const grant = WorkflowGrantMigrateGitForgeRevokeRequestSchema.parse({
      grant_id: GRANT.toUpperCase(),
      user_id: 'app-user-42',
    });
    expect('grant_id' in grant && grant.grant_id).toBe(GRANT);

    const derived = WorkflowGrantMigrateGitForgeRevokeRequestSchema.parse({
      idempotency_key: 'backfill:connection-1',
      user_id: 'app-user-42',
      scopes: [GITLAB],
      org: ORG.toUpperCase(),
    });
    expect('org' in derived && derived.org).toBe(ORG);
    expect(
      WorkflowGrantMigrateGitForgeRevokeRequestSchema.parse({
        idempotency_key: 'backfill:connection-1',
        user_id: 'app-user-42',
        scopes: [GITLAB],
        org: null,
      })
    ).toMatchObject({ org: null });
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

describe('deriveMigratedGitForgeGrantId', () => {
  const input = {
    environment: 'production' as const,
    accountId: 'app-user-42',
    org: ORG,
    scopes: [GITLAB],
    idempotencyKey: 'backfill:connection-1',
  };

  it('derives one stable version-5 UUID for a replayed request', async () => {
    const first = await deriveMigratedGitForgeGrantId(input);
    const replay = await deriveMigratedGitForgeGrantId(input);
    expect(replay).toBe(first);
    expect(first).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    // An independent derivation of the same canonical input must agree across processes.
    expect(await deriveMigratedGitForgeGrantId({ ...input, scopes: [GITLAB] })).toBe(first);
  });

  it('derives a different grant id for every identity field', async () => {
    const derived = new Set([
      await deriveMigratedGitForgeGrantId(input),
      await deriveMigratedGitForgeGrantId({ ...input, environment: 'development' }),
      await deriveMigratedGitForgeGrantId({ ...input, accountId: 'app-user-43' }),
      await deriveMigratedGitForgeGrantId({ ...input, org: null }),
      await deriveMigratedGitForgeGrantId({ ...input, scopes: [GITHUB] }),
      await deriveMigratedGitForgeGrantId({ ...input, idempotencyKey: 'backfill:connection-2' }),
    ]);
    expect(derived.size).toBe(6);
  });

  it('derives the same grant id for uppercase and mixed-case organization UUIDs', async () => {
    const canonical = await deriveMigratedGitForgeGrantId(input);
    expect(await deriveMigratedGitForgeGrantId({ ...input, org: ORG.toUpperCase() })).toBe(
      canonical
    );
    const mixed = ORG.slice(0, 8).toUpperCase() + ORG.slice(8);
    expect(await deriveMigratedGitForgeGrantId({ ...input, org: mixed })).toBe(canonical);
  });

  it('ignores the order of the scope set', async () => {
    const canonical = await deriveMigratedGitForgeGrantId({
      ...input,
      org: null,
      scopes: CODE_REVIEW,
    });
    expect(
      await deriveMigratedGitForgeGrantId({
        ...input,
        org: null,
        scopes: [...CODE_REVIEW].reverse(),
      })
    ).toBe(canonical);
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

describe('direct workflow token claims contract', () => {
  const claims = {
    iss: 'https://uts.test',
    exp: 1_700_000_300,
    aud: 'cloud-agent-next',
    sub: '11111111-1111-4111-8111-111111111111',
    client_id: 'kilo-web',
    iat: 1_700_000_000,
    jti: '00000000-0000-4000-8000-000000000001',
    scope: 'cloud-agent-next:slack.session.launch',
    org: ORG,
    act: { sub: 'cloud-agent-next' },
    req: 'cloud-agent-next',
    sid: '00000000-0000-4000-8000-000000000002',
    env: 'production',
    workflow_grant: true as const,
  };

  it('lists the 14 direct workflow claim keys and accepts the profile with or without org', () => {
    expect(UTS_DIRECT_WORKFLOW_CLAIM_KEYS).toHaveLength(14);
    expect(UtsDirectWorkflowTokenClaimsSchema.safeParse(claims).success).toBe(true);
    const { org: _org, ...withoutOrg } = claims;
    expect(UtsDirectWorkflowTokenClaimsSchema.safeParse(withoutOrg).success).toBe(true);
    expect(hasOnlyDirectWorkflowClaims(claims)).toBe(true);
  });

  it('refuses non-direct and unknown claim keys, including keys present with undefined values', () => {
    for (const override of [
      { target: 'installation:00000000-0000-4000-8000-000000000001' },
      { workflow_root: '00000000-0000-4000-8000-000000000003' },
      { workflow_source: '00000000-0000-4000-8000-000000000004' },
      { automation_runtime: true },
      { sandbox_grant: true },
      { bot_user: true },
      { acr: 'aal1' },
      { sso_org: 'org_01K1V7KF5MXBPGS665QA5JRXSX' },
      { future_claim: 'v2' },
    ]) {
      const payload = { ...claims, ...override };
      expect(UtsDirectWorkflowTokenClaimsSchema.safeParse(payload).success).toBe(false);
      expect(hasOnlyDirectWorkflowClaims(payload)).toBe(false);
    }
    expect(hasOnlyDirectWorkflowClaims({ ...claims, target: undefined })).toBe(false);
  });
});

describe('derived workflow purpose and workload constants', () => {
  it('pins the exported purpose and workload contract values', () => {
    expect(UTS_FACTORY_WORKFLOW_PURPOSE).toBe('factory-workflow');
    expect(UTS_FACTORY_WORKFLOW_WORKLOAD).toBe('factory');
    expect(UTS_GIT_FORGE_PURPOSE).toBe('git-forge');
    expect(UTS_GIT_FORGE_WORKLOAD).toBe('web');
  });

  it('derives bot workflow purposes from the canonical bot runtime purposes', () => {
    const botPurposes = Object.values(BOT_SESSION_APPLICATIONS).map(({ purpose }) => purpose);
    expect(BOT_RUNTIME_PURPOSES).toEqual(botPurposes);
    for (const purpose of botPurposes) {
      expect(BotRuntimePurposeSchema.safeParse(purpose).success).toBe(true);
      expect(UTS_WORKFLOW_PURPOSES[purpose]).toBe('web');
    }
    expect(Object.keys(UTS_WORKFLOW_PURPOSES)).toHaveLength(6 + botPurposes.length);
  });
});
