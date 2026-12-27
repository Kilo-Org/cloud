import { createExecutionContext } from 'cloudflare:test';
import { LOCAL_STS_ISSUER, STS_ISSUERS } from '@kilocode/sts-contracts';
import {
  UTS_BITBUCKET_WORKSPACE_ACCESS_TOKEN_GRANT_REVOKE_PATH,
  BITBUCKET_CODE_REVIEW_SCOPES,
  BITBUCKET_WORKSPACE_ACCESS_TOKEN_SCOPE,
  GITHUB_USER_TOKEN_SCOPE,
  GITLAB_CREDENTIALS_READ_SCOPE,
  SANDBOX_V1_SCOPES,
  UTS_FACTORY_WORKFLOW_MANAGE_SCOPE,
  UTS_FACTORY_WORKFLOW_INACTIVE_HEADER,
  UTS_FACTORY_WORKFLOW_RECOVER_PATH,
  UTS_FACTORY_WORKFLOW_REVOKE_PATH,
  UTS_FACTORY_WORKFLOW_VERIFY_PATH,
  UTS_FACTORY_WORKFLOW_VERIFY_SCOPE,
  readSandboxV1Allowlist,
  UTS_BITBUCKET_CODE_REVIEW_GRANT_REVOKE_PATH,
  UTS_CLIENT_ASSERTION_TYPE,
  UTS_ENDPOINTS,
  UTS_EXCHANGE_LIMITS,
  UTS_GIT_FORGE_GRANT_SCOPES,
  UTS_SANDBOX_WORKLOAD,
  UTS_WORKFLOW_GRANTS_PATH,
  UTS_WORKFLOW_GRANT_MAX_SCOPES,
  UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE_PATH,
  UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE_REVOKE_PATH,
  UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE_SCOPE,
  UTS_WORKFLOW_TOKENS_PATH,
  UTS_WORKFLOW_TOKEN_MINT_SCOPE,
  UtsAccessTokenClaimsSchema,
  WorkflowGrantMigrateGitForgeResponseSchema,
  WorkflowGrantResponseSchema,
  WorkflowTokenResponseSchema,
  utsScopeEntry,
} from '@kilocode/uts-contracts';
import { createVerifier, type JwksSource } from '@kilocode/verify';
import { SignJWT, calculateJwkThumbprint, decodeJwt, exportJWK, generateKeyPair } from 'jose';
import { Buffer } from 'node:buffer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { webClientKeys } from '../../src/bff/client-auth';
import { newExchangeWindows } from '../../src/exchange/limits';
import { handleRequest } from '../../src/http';
import type { UtsConfig } from '../../src/env';
import { deployedStsCallers, resetStsCallerVerifier } from '../../src/sts-callers';
import { type SignerAccess, signerAccess } from '../../src/token/mint';
import type { FeedEntry } from '../../src/revocation/entries';
import type { FeedPublish } from '../../src/revocation/publish';
import {
  type WorkflowTokenPolicies,
  WorkflowTokenPolicySchema,
  factoryWorkflowBinding,
  workflowTokenPolicies,
} from '../../src/workflow-grants/policy';
import {
  type WorkflowGrantDeps,
  type WorkflowGrantServiceDeps,
  type WorkflowTokenDeps,
  handleBitbucketGrantRevoke,
  handleFactoryWorkflowManageRequest,
  handleFactoryWorkflowVerifyRequest,
  handleWorkflowGrantMigrateGitForgeRequest,
  handleWorkflowGrantMigrateGitForgeRevokeRequest,
  handleWorkflowGrantRequest,
  handleWorkflowTokenRequest,
} from '../../src/workflow-grants/routes';
import type {
  CreateWorkflowGrantResult,
  MigrateGitForgeGrantInput,
  MigrateGitForgeGrantResult,
  MigratedGitForgeGrantRevocation,
  MintWorkflowTokenInput,
  MintWorkflowTokenResult,
  WorkflowGrantAccess,
  WorkflowGrantInput,
  WorkflowGrantStore,
} from '../../src/workflow-grants/store';
import { formRequest } from './oauth-support';
import { keySet, utsFeed } from './support';
import { config, env } from './test-env';

/**
 * The durable workflow grant API (`workflow-grants.ts`): the form POST with a real `kilo-web`
 * client assertion, and the STS mint with a real local STS key, a recording grant store and the
 * pool's real signer.
 */

const ORG = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
const GRANT = '12345678-abcd-4567-8abc-123456789abc';
const SCOPE = 'cloud-agent-next:sessions.read';
const WORKLOAD = 'web';
const factory = {
  workspaceId: crypto.randomUUID(),
  workflowId: crypto.randomUUID(),
  activationVersion: crypto.randomUUID(),
  repository: 'kilo-org/fixture',
};
const factoryConfig = { ...config, sandboxV1EnabledIds: readSandboxV1Allowlist(ORG) };
const factoryPolicies = workflowTokenPolicies(
  {
    WORKFLOW_TOKEN_POLICIES: JSON.stringify([
      { workload: 'factory', purpose: 'factory-workflow', scopes: [SANDBOX_V1_SCOPES.use] },
    ]),
  },
  utsScopeEntry
);

type WebKey = { privateKey: CryptoKey; kid: string; jwks: string };

async function webKey(): Promise<WebKey> {
  const { publicKey, privateKey } = await generateKeyPair('EdDSA', { extractable: true });
  const { x } = await exportJWK(publicKey);
  if (x === undefined) throw new Error('no public key');
  const kid = `kilo-web-${await calculateJwkThumbprint({ kty: 'OKP', crv: 'Ed25519', x })}`;
  const jwk = { kty: 'OKP', crv: 'Ed25519', alg: 'EdDSA', use: 'sig', kid, x };
  return { privateKey, kid, jwks: JSON.stringify({ keys: [jwk] }) };
}

const KEY = await webKey();

async function assertionFields(audience: string) {
  const now = Math.floor(Date.now() / 1000);
  const assertion = await new SignJWT({
    iss: 'kilo-web',
    sub: 'kilo-web',
    aud: audience,
    iat: now,
    exp: now + 120,
    jti: `jti-${crypto.randomUUID()}`,
  })
    .setProtectedHeader({ alg: 'EdDSA', kid: KEY.kid, typ: 'client-authentication+jwt' })
    .sign(KEY.privateKey);
  return { client_assertion_type: UTS_CLIENT_ASSERTION_TYPE, client_assertion: assertion };
}

const STS_KID = 'sts-test-0';
const stsPair = await generateKeyPair('EdDSA', { crv: 'Ed25519', extractable: true });
const stsJwks: JwksSource = async () => ({
  body: {
    keys: [{ ...(await exportJWK(stsPair.publicKey)), kid: STS_KID, alg: 'EdDSA', use: 'sig' }],
  },
  age: null,
  oldestAge: null,
});

async function stsToken(
  workload: string,
  scope = 'uts:workflow-token.mint',
  options: { environment?: 'development' | 'production'; issuer?: string } = {}
) {
  const environment = options.environment ?? 'development';
  const now = Math.floor(Date.now() / 1000);
  return await new SignJWT({ client_id: workload, req: workload, scope, env: environment })
    .setProtectedHeader({ alg: 'EdDSA', typ: 'at+jwt', kid: STS_KID })
    .setIssuer(options.issuer ?? LOCAL_STS_ISSUER)
    .setAudience('uts')
    .setSubject(`service:${workload}`)
    .setJti(crypto.randomUUID())
    .setIssuedAt(now)
    .setExpirationTime(now + 300)
    .sign(stsPair.privateKey);
}

const policies: WorkflowTokenPolicies = workflowTokenPolicies(
  {
    WORKFLOW_TOKEN_POLICIES: JSON.stringify([
      { workload: WORKLOAD, purpose: 'code-review', scopes: [SCOPE] },
    ]),
  },
  utsScopeEntry
);

const gitForgePolicies: WorkflowTokenPolicies = workflowTokenPolicies(
  {
    WORKFLOW_TOKEN_POLICIES: JSON.stringify([
      { workload: WORKLOAD, purpose: 'git-forge', scopes: UTS_GIT_FORGE_GRANT_SCOPES },
    ]),
  },
  utsScopeEntry
);

function recordingGrants(
  create: (input: WorkflowGrantInput) => Promise<CreateWorkflowGrantResult> = async () => ({
    outcome: 'created',
    grantId: crypto.randomUUID(),
  }),
  mint: (input: MintWorkflowTokenInput) => Promise<MintWorkflowTokenResult> = async () => ({
    outcome: 'issued',
    tokenId: crypto.randomUUID(),
    subjectId: 'app-user-42',
    orgId: ORG,
    purpose: 'code-review',
    grantId: GRANT,
  }),
  migrate: () => Promise<MigrateGitForgeGrantResult> = async () => ({
    outcome: 'created',
    grantId: crypto.randomUUID(),
  }),
  revokeMigrated: () => Promise<FeedEntry[]> = async () => []
) {
  const creates: WorkflowGrantInput[] = [];
  const mints: MintWorkflowTokenInput[] = [];
  const migrations: MigrateGitForgeGrantInput[] = [];
  const migratedRevocations: MigratedGitForgeGrantRevocation[] = [];
  const verifyFactory = vi.fn<WorkflowGrantStore['verifyFactory']>().mockResolvedValue(null);
  const recoverFactory = vi.fn<WorkflowGrantStore['recoverFactory']>().mockResolvedValue(null);
  const revokeFactory = vi.fn<WorkflowGrantStore['revokeFactory']>().mockResolvedValue(null);
  const access: WorkflowGrantAccess = work =>
    work({
      verifyFactory,
      recoverFactory,
      revokeFactory,
      create: async input => {
        creates.push(input);
        return await create(input);
      },
      migrateGitForgeGrant: async input => {
        migrations.push(input);
        return await migrate();
      },
      revokeMigratedGitForgeGrant: async input => {
        migratedRevocations.push(input);
        return await revokeMigrated();
      },
      mint: async input => {
        mints.push(input);
        return await mint(input);
      },
      revokeBitbucketWorkspaceAccessToken: async () => [],
      revokeBitbucketCodeReview: async () => [],
    });
  return {
    access,
    creates,
    mints,
    migrations,
    migratedRevocations,
    verifyFactory,
    recoverFactory,
    revokeFactory,
  };
}

function grantDeps(overrides: Partial<WorkflowGrantDeps> = {}): WorkflowGrantDeps {
  return {
    config,
    keys: () => webClientKeys({ KILO_WEB_CLIENT_JWKS: KEY.jwks }),
    grants: recordingGrants().access,
    scopes: utsScopeEntry,
    policies,
    windows: new Map(),
    now: Date.now,
    ...overrides,
  };
}

function tokenDeps(overrides: Partial<WorkflowTokenDeps> = {}): WorkflowTokenDeps {
  return {
    config,
    callers: deployedStsCallers(config, createExecutionContext(), () => stsJwks).botTokenCallers,
    scopes: utsScopeEntry,
    sign: signerAccess(env, config),
    grants: recordingGrants().access,
    policies,
    nowSeconds: () => Math.floor(Date.now() / 1000),
    ...overrides,
  };
}

const unexpectedSigner: SignerAccess = async () => {
  throw new Error('unexpected signer call');
};

const handle = () => crypto.getRandomValues(new Uint8Array(32));
const handleOf = () => Buffer.from(handle()).toString('base64url');

function mintRequest(body: unknown, token: string | null): Request {
  return new Request(`${config.endpoints.issuer}${UTS_WORKFLOW_TOKENS_PATH}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token === null ? {} : { authorization: `Bearer ${token}` }),
    },
    body: JSON.stringify(body),
  });
}

function migrationRequest(body: unknown, token: string | null): Request {
  return new Request(`${config.endpoints.issuer}${UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE_PATH}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token === null ? {} : { authorization: `Bearer ${token}` }),
    },
    body: JSON.stringify(body),
  });
}

const productionConfig: UtsConfig = {
  ...config,
  environment: 'production',
  endpoints: UTS_ENDPOINTS.production,
  jurisdiction: 'eu',
};

function migrationDeps(
  overrides: Partial<WorkflowGrantServiceDeps> = {}
): WorkflowGrantServiceDeps {
  return {
    config: productionConfig,
    callers: deployedStsCallers(productionConfig, createExecutionContext(), () => stsJwks)
      .serviceTokens,
    scopes: utsScopeEntry,
    grants: recordingGrants().access,
    policies: gitForgePolicies,
    ...overrides,
  };
}

async function productionMigrationToken(workload = WORKLOAD) {
  return await stsToken(workload, UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE_SCOPE, {
    environment: 'production',
    issuer: STS_ISSUERS.production,
  });
}

afterEach(() => {
  resetStsCallerVerifier();
  vi.useRealTimers();
});

describe('POST /account/workflow-grants', () => {
  async function call(
    fields: Record<string, string | string[]>,
    deps = grantDeps()
  ): Promise<Response> {
    const response = await handleWorkflowGrantRequest(
      formRequest(UTS_WORKFLOW_GRANTS_PATH, {
        session_handle: handleOf(),
        purpose: 'code-review',
        scope: SCOPE,
        ...(await assertionFields(deps.config.endpoints.issuer)),
        ...fields,
      }),
      UTS_WORKFLOW_GRANTS_PATH,
      deps
    );
    return response;
  }

  it('binds only a valid Factory consent to a live browser session', async () => {
    const store = recordingGrants();
    const deps = grantDeps({
      config: factoryConfig,
      policies: factoryPolicies,
      grants: store.access,
    });
    const form = {
      purpose: 'factory-workflow',
      scope: SANDBOX_V1_SCOPES.use,
      org: ORG,
      factory: JSON.stringify(factory),
      idempotency_key: GRANT,
    };
    const invalidFields: Record<string, string | string[]>[] = [
      { org: '' },
      { factory: '' },
      { factory: '[' },
      { factory: [form.factory, form.factory] },
      { factory: JSON.stringify({ ...factory, repository: '../repo' }) },
      { purpose: 'git-forge' },
      { scope: SANDBOX_V1_SCOPES.config },
      { scope: [form.scope, SCOPE] },
      { target: `review-installation:${ORG}` },
      { idempotency_key: '' },
      { idempotency_key: [GRANT, ORG] },
    ];
    for (const edit of invalidFields)
      expect((await call({ ...form, ...edit }, deps)).status).toBe(400);
    for (const edit of [
      { config: { ...productionConfig, sandboxV1EnabledIds: readSandboxV1Allowlist('*') } },
      { config: { ...config, sandboxV1EnabledIds: readSandboxV1Allowlist('') } },
      { policies },
    ])
      expect((await call(form, { ...deps, ...edit })).status).toBe(403);
    expect(store.creates).toHaveLength(0);
    expect((await call(form, deps)).status).toBe(200);
    expect(store.creates[0]).toMatchObject({
      factory,
      idempotencyKey: GRANT,
      purpose: form.purpose,
      requestingWorkload: 'factory',
      scopes: [form.scope],
      orgId: ORG,
      sandboxV1EnabledIds: factoryConfig.sandboxV1EnabledIds,
    });
  });

  it('rejects non-canonical git-forge browser consent without writing a grant', async () => {
    const cases: [string[], string | undefined][] = [
      [[GITHUB_USER_TOKEN_SCOPE, GITLAB_CREDENTIALS_READ_SCOPE], undefined],
      [
        [BITBUCKET_WORKSPACE_ACCESS_TOKEN_SCOPE, ...Object.values(BITBUCKET_CODE_REVIEW_SCOPES)],
        ORG,
      ],
      [Object.values(BITBUCKET_CODE_REVIEW_SCOPES).slice(0, 2), ORG],
      [[BITBUCKET_WORKSPACE_ACCESS_TOKEN_SCOPE], undefined],
      [[GITHUB_USER_TOKEN_SCOPE], ORG],
    ];
    const store = recordingGrants();
    for (const [scopes, org] of cases) {
      const response = await call(
        { purpose: 'git-forge', scope: scopes, ...(org === undefined ? {} : { org }) },
        grantDeps({ grants: store.access })
      );
      expect(response.status, scopes.join(',')).toBe(400);
      expect(await response.json()).toMatchObject({ error: 'invalid_scope' });
    }
    expect(store.creates).toHaveLength(0);
  });

  it('accepts each canonical git-forge scope set on browser consent', async () => {
    const cases: [string[], string | undefined][] = [
      [[GITHUB_USER_TOKEN_SCOPE], undefined],
      [[GITLAB_CREDENTIALS_READ_SCOPE], undefined],
      [[GITLAB_CREDENTIALS_READ_SCOPE], ORG],
      [[BITBUCKET_WORKSPACE_ACCESS_TOKEN_SCOPE], ORG],
      [Object.values(BITBUCKET_CODE_REVIEW_SCOPES), ORG],
    ];
    for (const [scopes, org] of cases) {
      const store = recordingGrants();
      const response = await call(
        { purpose: 'git-forge', scope: scopes, ...(org === undefined ? {} : { org }) },
        grantDeps({ grants: store.access })
      );
      expect(response.status, scopes.join(',')).toBe(200);
      expect(store.creates[0]).toMatchObject({
        purpose: 'git-forge',
        requestingWorkload: WORKLOAD,
        scopes: [...scopes].sort(),
        orgId: org ?? null,
      });
    }
  });

  it('admits an uppercase Factory consent org through the configured org allowlist', async () => {
    const grantId = crypto.randomUUID();
    const store = recordingGrants(async input =>
      factoryWorkflowBinding({ ...input, accountId: 'not-allowlisted' }) === null
        ? { outcome: 'org_denied' }
        : { outcome: 'created', grantId }
    );
    const deps = grantDeps({
      config: factoryConfig,
      policies: factoryPolicies,
      grants: store.access,
    });
    const form = {
      purpose: 'factory-workflow',
      scope: SANDBOX_V1_SCOPES.use,
      org: ORG.toUpperCase(),
      factory: JSON.stringify({ ...factory, workspaceId: factory.workspaceId.toUpperCase() }),
      idempotency_key: GRANT.toUpperCase(),
    };
    expect((await call({ ...form, org: crypto.randomUUID() }, deps)).status).toBe(403);
    const response = await call(form, deps);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ grant_id: grantId });
    expect(store.creates.at(-1)).toMatchObject({ orgId: ORG, factory, idempotencyKey: GRANT });
  });

  it('reports a consumed Factory key that no longer identifies the agreed live consent', async () => {
    const store = recordingGrants(async () => ({ outcome: 'consent_conflict' }));
    const response = await call(
      {
        purpose: 'factory-workflow',
        scope: SANDBOX_V1_SCOPES.use,
        org: ORG,
        factory: JSON.stringify(factory),
        idempotency_key: GRANT,
      },
      grantDeps({ config: factoryConfig, policies: factoryPolicies, grants: store.access })
    );
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'consent_conflict' });
  });

  it('exchanges the receipt from signed Web consent for renewed Factory bearers without a browser credential', async () => {
    const consentHandle = handleOf();
    const grantId = crypto.randomUUID();
    let approved = false;
    const store = recordingGrants(
      async () => {
        approved = true;
        return { outcome: 'created', grantId };
      },
      async input =>
        approved && input.grantId === grantId
          ? {
              outcome: 'issued',
              tokenId: crypto.randomUUID(),
              subjectId: 'app-user-42',
              orgId: ORG,
              purpose: 'factory-workflow',
              grantId,
            }
          : { outcome: 'grant_inactive' }
    );
    const shared = { config: factoryConfig, policies: factoryPolicies, grants: store.access };
    const body = { grant_id: grantId, scope: SANDBOX_V1_SCOPES.use };
    const exchange = async (fields: typeof body) =>
      handleWorkflowTokenRequest(
        mintRequest(fields, await stsToken('factory', UTS_WORKFLOW_TOKEN_MINT_SCOPE)),
        tokenDeps(shared)
      );
    expect((await exchange(body)).status).toBe(403);

    const response = await call(
      {
        session_handle: consentHandle,
        purpose: 'factory-workflow',
        scope: SANDBOX_V1_SCOPES.use,
        org: ORG,
        factory: JSON.stringify(factory),
        idempotency_key: crypto.randomUUID(),
      },
      grantDeps(shared)
    );
    expect(response.status).toBe(200);
    const receipt = WorkflowGrantResponseSchema.parse(await response.json());
    const signed = [];
    for (let i = 0; i < 2; i++) {
      const result = await exchange({ grant_id: receipt.grant_id, scope: body.scope });
      expect(result.status).toBe(200);
      const { access_token } = WorkflowTokenResponseSchema.parse(await result.json());
      const claims = UtsAccessTokenClaimsSchema.parse(decodeJwt(access_token));
      expect(claims).toMatchObject({
        aud: 'cloud-agent-next',
        org: ORG,
        sid: receipt.grant_id,
        sub: 'app-user-42',
        scope: SANDBOX_V1_SCOPES.use,
        workflow_grant: true,
      });
      signed.push(claims.jti);
    }
    expect(new Set(signed).size).toBe(2);
  });

  it('accepts a full workflow scope list and refuses one more before persisting it', async () => {
    const store = recordingGrants();
    const deps = grantDeps({ grants: store.access, scopes: () => utsScopeEntry(SCOPE) });
    const scopes = Array.from({ length: UTS_WORKFLOW_GRANT_MAX_SCOPES }, (_, i) => `${SCOPE}.${i}`);
    const full = { workload: WORKLOAD, purpose: 'code-review', scopes };
    expect(WorkflowTokenPolicySchema.safeParse(full).success).toBe(true);
    expect((await call({ scope: scopes, org: ORG }, deps)).status).toBe(200);
    const overflow = [...scopes, SCOPE];
    expect(WorkflowTokenPolicySchema.safeParse({ ...full, scopes: overflow }).success).toBe(false);
    expect((await call({ scope: overflow, org: ORG }, deps)).status).toBe(400);
    expect(store.creates.map(grant => grant.scopes)).toEqual([scopes]);
  });

  it('creates the grant for the purpose workload and answers its id', async () => {
    const store = recordingGrants();
    const response = await call({ org: ORG }, grantDeps({ grants: store.access }));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toEqual({ grant_id: expect.any(String) });
    expect(store.creates).toHaveLength(1);
    expect(store.creates[0]).toMatchObject({
      environment: 'development',
      purpose: 'code-review',
      requestingWorkload: WORKLOAD,
      scopes: [SCOPE],
      orgId: ORG,
    });
  });

  it('returns account_held with a two-second retry for a held authorizer', async () => {
    const store = recordingGrants(async () => ({ outcome: 'account_held' }));
    const response = await call({}, grantDeps({ grants: store.access }));
    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).toBe('2');
    expect(await response.json()).toEqual({ error: 'account_held' });
  });

  it('requires a configuration or installation root instead of direct enrollment of an automated job', async () => {
    await expect(
      call({
        scope: 'cloud-agent-next:review-session.start',
        target: `review-attempt:${crypto.randomUUID()}`,
      })
    ).resolves.toMatchObject({ status: 400 });
    await expect(
      call({
        purpose: 'security-auto-analysis',
        scope: 'cloud-agent-next:security-analysis.control',
        target: `finding:${crypto.randomUUID()}:${'a'.repeat(64)}`,
      })
    ).resolves.toMatchObject({ status: 400 });
    await expect(
      call({
        scope: 'cloud-agent-next:review-session.start',
        target: `review-installation:${crypto.randomUUID()}`,
      })
    ).resolves.toMatchObject({ status: 404 });
  });

  it('answers 404 while no policy is configured', async () => {
    const response = await call({}, grantDeps({ policies: { status: 'off' } }));
    expect(response.status).toBe(404);
  });

  it('hides both disabled workflow routes even from non-POST requests', async () => {
    const response = await handleWorkflowGrantRequest(
      new Request(`${config.endpoints.issuer}${UTS_WORKFLOW_GRANTS_PATH}`),
      UTS_WORKFLOW_GRANTS_PATH,
      grantDeps({ policies: { status: 'off' } })
    );
    expect(response.status).toBe(404);
    const mint = await handleWorkflowTokenRequest(
      new Request(`${config.endpoints.issuer}${UTS_WORKFLOW_TOKENS_PATH}`),
      tokenDeps({ policies: { status: 'off' } })
    );
    expect(mint.status).toBe(404);
  });

  it('reports unavailable BFF keys as a retryable outage', async () => {
    expect((await call({}, grantDeps({ keys: () => webClientKeys({}) }))).status).toBe(503);
  });

  it('refuses unattended GitHub authorization disconnect consent', async () => {
    expect(
      (await call({ scope: 'git-token-service:github-user-authorizations.disconnect' })).status
    ).toBe(400);
  });

  it('refuses an account-only scope bound to an organization without writing a grant', async () => {
    const store = recordingGrants();
    const response = await call(
      { scope: 'session-ingest:instances.read', org: ORG },
      grantDeps({ grants: store.access })
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: 'invalid_scope',
      error_description: 'a scope cannot be held by a workflow grant',
    });
    expect(store.creates).toHaveLength(0);
  });

  it('refuses a bad purpose, a repeated scope, a CLI-only scope and a missing assertion', async () => {
    expect((await call({ purpose: 'unknown-purpose' })).status).toBe(400);
    expect((await call({ scope: [SCOPE, SCOPE] })).status).toBe(400);
    expect((await call({ scope: 'kilo-api:notifications.read' })).status).toBe(400);
    const unasserted = await handleWorkflowGrantRequest(
      formRequest(UTS_WORKFLOW_GRANTS_PATH, {
        session_handle: handleOf(),
        purpose: 'code-review',
        scope: SCOPE,
      }),
      UTS_WORKFLOW_GRANTS_PATH,
      grantDeps()
    );
    expect(unasserted.status).toBe(401);
  });

  it('answers the statement refusals', async () => {
    for (const [outcome, status] of [
      ['invalid_session', 401],
      ['org_denied', 403],
      ['assertion_replay', 401],
    ] as const) {
      const deps = grantDeps({
        grants: recordingGrants(async () => ({ outcome })).access,
      });
      expect((await call({}, deps)).status).toBe(status);
    }
  });
});

describe('POST /internal/workflow-tokens', () => {
  it('signs only the authorized Factory grant, never a personal or non-rollout subject', async () => {
    const issued = {
      outcome: 'issued' as const,
      tokenId: crypto.randomUUID(),
      subjectId: 'app-user-42',
      orgId: ORG,
      purpose: 'factory-workflow',
      grantId: GRANT,
    };
    const store = recordingGrants(undefined, async () => ({
      ...issued,
      tokenId: crypto.randomUUID(),
    }));
    const deps = tokenDeps({
      config: factoryConfig,
      policies: factoryPolicies,
      grants: store.access,
    });
    const token = await stsToken('factory', UTS_WORKFLOW_TOKEN_MINT_SCOPE);
    const body = { grant_id: GRANT, scope: SANDBOX_V1_SCOPES.use };
    const denied = { ...deps, sign: unexpectedSigner };
    expect(
      (
        await handleWorkflowTokenRequest(mintRequest(body, token), {
          ...denied,
          config: { ...factoryConfig, environment: 'production' },
        })
      ).status
    ).toBe(403);
    expect(
      (await handleWorkflowTokenRequest(mintRequest(body, await stsToken('web')), denied)).status
    ).toBe(400);
    expect(
      (
        await handleWorkflowTokenRequest(
          mintRequest({ ...body, scope: SANDBOX_V1_SCOPES.config }, token),
          denied
        )
      ).status
    ).toBe(400);
    expect(store.mints).toHaveLength(0);
    for (const edit of [
      { orgId: null },
      { orgId: crypto.randomUUID() },
      { purpose: 'git-forge' },
    ]) {
      const mismatch = recordingGrants(undefined, async () => ({ ...issued, ...edit }));
      expect(
        (
          await handleWorkflowTokenRequest(mintRequest(body, token), {
            ...denied,
            grants: mismatch.access,
          })
        ).status
      ).toBe(403);
    }
    const response = await handleWorkflowTokenRequest(mintRequest(body, token), deps);
    expect(response.status).toBe(200);
    const answer = WorkflowTokenResponseSchema.parse(await response.json());
    expect(answer.expires_in).toBeLessThanOrEqual(300);
    expect(decodeJwt(answer.access_token)).toMatchObject({
      sub: issued.subjectId,
      org: ORG,
      aud: 'cloud-agent-next',
      client_id: 'kilo-web',
      req: 'factory',
      act: { sub: 'factory' },
      sid: GRANT,
      workflow_grant: true,
      scope: body.scope,
    });
    const renewed = await handleWorkflowTokenRequest(mintRequest(body, token), deps);
    expect(renewed.status).toBe(200);
    const claims = decodeJwt(answer.access_token);
    const renewedClaims = decodeJwt(
      WorkflowTokenResponseSchema.parse(await renewed.json()).access_token
    );
    expect(renewedClaims).toMatchObject({ sid: claims.sid, org: claims.org, sub: claims.sub });
    expect(renewedClaims.jti).not.toBe(claims.jti);
  });

  it.each([
    { audience: 'cloud-agent-next', scope: SCOPE, purpose: 'code-review' },
    {
      audience: 'git-token-service',
      scope: 'git-token-service:bitbucket.workspace-access-token',
      purpose: 'git-forge',
    },
  ] as const)(
    'signs the canonical grant SID and honors revocation for $scope',
    async ({ audience, scope, purpose }) => {
      const store = recordingGrants(undefined, async () => ({
        outcome: 'issued',
        tokenId: crypto.randomUUID(),
        subjectId: 'app-user-42',
        orgId: ORG,
        purpose,
        grantId: GRANT,
      }));
      const mintPolicies = workflowTokenPolicies(
        {
          WORKFLOW_TOKEN_POLICIES: JSON.stringify([
            { workload: WORKLOAD, purpose, scopes: [scope] },
          ]),
        },
        utsScopeEntry
      );
      const response = await handleWorkflowTokenRequest(
        mintRequest({ grant_id: GRANT.toUpperCase(), scope }, await stsToken(WORKLOAD)),
        tokenDeps({ grants: store.access, policies: mintPolicies })
      );
      expect(response.status).toBe(200);
      const body = WorkflowTokenResponseSchema.parse(await response.json());
      expect(body).toMatchObject({
        token_type: 'Bearer',
        expires_in: 300,
        audience,
        scope,
      });
      expect(store.mints).toHaveLength(1);
      expect(store.mints[0]).toMatchObject({
        environment: 'development',
        workload: WORKLOAD,
        scope,
        purposes: [purpose],
        lifetimeSeconds: 300,
      });
      const claims = UtsAccessTokenClaimsSchema.parse(decodeJwt(body.access_token));
      expect(claims).toMatchObject({
        iss: config.endpoints.issuer,
        aud: audience,
        sub: 'app-user-42',
        client_id: 'kilo-web',
        org: ORG,
        scope,
        act: { sub: WORKLOAD },
        req: WORKLOAD,
        sid: GRANT,
        workflow_grant: true,
        env: 'development',
      });
      expect(claims.exp - claims.iat).toBe(300);

      const feed = await utsFeed();
      const keys = [...(await keySet()).keys, feed.key];
      const verifier = createVerifier({
        audience,
        environment: 'development',
        resourceMetadataUrl: `${config.endpoints.issuer}/.well-known/oauth-protected-resource`,
        uts: {
          issuer: config.endpoints.issuer,
          jwks: async () => ({ body: { keys }, age: 0, oldestAge: 0 }),
          scopeRegistry: (_audience, scope) => utsScopeEntry(scope),
          revocation: feed.source,
        },
      });
      const ctx = createExecutionContext();
      const verify = () =>
        verifier.verify(`Bearer ${body.access_token}`, { issuer: 'uts', scope }, ctx);
      expect(await verify()).toMatchObject({ ok: true });
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(Date.now() + 31_000);
      const now = Date.now();
      feed.entries = [
        {
          kind: 'workflow_grant',
          id: GRANT,
          revokedBefore: null,
          revokedAt: now,
          expiresAt: now + 1_200_000,
        },
      ];
      expect(await verify()).toMatchObject({ ok: false, status: 401, reason: 'revoked_session' });
    }
  );

  it('timestamps the token no later than the grant check', async () => {
    const token = await stsToken(WORKLOAD);
    const iatBeforeCheck = Math.floor(Date.now() / 1000) - 2;
    let now = iatBeforeCheck;
    const store = recordingGrants(undefined, async () => {
      now = iatBeforeCheck + 2;
      return {
        outcome: 'issued',
        tokenId: crypto.randomUUID(),
        subjectId: 'app-user-42',
        orgId: ORG,
        purpose: 'code-review',
        grantId: GRANT,
      };
    });
    const response = await handleWorkflowTokenRequest(
      mintRequest({ grant_id: GRANT, scope: SCOPE }, token),
      tokenDeps({ grants: store.access, nowSeconds: () => now })
    );
    expect(response.status).toBe(200);
    const body = WorkflowTokenResponseSchema.parse(await response.json());
    expect(decodeJwt(body.access_token).iat).toBe(iatBeforeCheck);
  });

  it('refuses a missing token, another scope and a workload without a policy', async () => {
    const deps = tokenDeps({ sign: unexpectedSigner });
    expect((await handleWorkflowTokenRequest(mintRequest({}, null), deps)).status).toBe(401);
    expect(
      (
        await handleWorkflowTokenRequest(
          mintRequest({}, await stsToken(WORKLOAD, 'uts:authority')),
          deps
        )
      ).status
    ).toBe(403);
    const otherWorkload = await handleWorkflowTokenRequest(
      mintRequest(
        { grant_id: crypto.randomUUID(), scope: SCOPE },
        await stsToken('security-auto-analysis')
      ),
      deps
    );
    expect(otherWorkload.status).toBe(400);
  });

  it('refuses a bad body and a scope the caller policy does not grant', async () => {
    const token = await stsToken(WORKLOAD);
    expect(
      (
        await handleWorkflowTokenRequest(
          mintRequest({ grant_id: 'not-a-uuid' }, token),
          tokenDeps()
        )
      ).status
    ).toBe(400);
    expect(
      (
        await handleWorkflowTokenRequest(
          mintRequest({ grant_id: crypto.randomUUID(), scope: 'kilo-gateway:inference' }, token),
          tokenDeps()
        )
      ).status
    ).toBe(400);
  });

  it('answers the statement refusals and never signs', async () => {
    for (const [outcome, status] of [
      ['grant_inactive', 403],
      ['wrong_workload', 403],
      ['account_inactive', 403],
      ['membership_denied', 403],
      ['scope_not_granted', 400],
      ['purpose_not_allowed', 400],
    ] as const) {
      const deps = tokenDeps({
        grants: recordingGrants(undefined, async () => ({ outcome })).access,
        sign: unexpectedSigner,
      });
      const response = await handleWorkflowTokenRequest(
        mintRequest({ grant_id: crypto.randomUUID(), scope: SCOPE }, await stsToken(WORKLOAD)),
        deps
      );
      expect(response.status).toBe(status);
    }
  });

  it('refuses to sign an account-only scope bound to an organization', async () => {
    const accountScope = 'session-ingest:instances.read';
    const accountPolicies = workflowTokenPolicies(
      {
        WORKFLOW_TOKEN_POLICIES: JSON.stringify([
          { workload: WORKLOAD, purpose: 'code-review', scopes: [accountScope] },
        ]),
      },
      utsScopeEntry
    );
    if (accountPolicies.status !== 'on') throw new Error('policies did not load');
    const store = recordingGrants(undefined, async () => ({
      outcome: 'issued',
      tokenId: crypto.randomUUID(),
      subjectId: 'app-user-42',
      orgId: ORG,
      purpose: 'code-review',
      grantId: GRANT,
    }));
    const response = await handleWorkflowTokenRequest(
      mintRequest({ grant_id: GRANT, scope: accountScope }, await stsToken(WORKLOAD)),
      tokenDeps({ grants: store.access, policies: accountPolicies, sign: unexpectedSigner })
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: 'invalid_scope',
      error_description: 'the scope is account-only',
    });
    expect(store.mints).toHaveLength(1);
  });

  it('creates and signs the account-only git-forge GitHub credential grant for the web app', async () => {
    const forgeScope = 'git-token-service:github-user-authorizations.read';
    const forgePolicies = workflowTokenPolicies(
      {
        WORKFLOW_TOKEN_POLICIES: JSON.stringify([
          { workload: WORKLOAD, purpose: 'git-forge', scopes: [forgeScope] },
        ]),
      },
      utsScopeEntry
    );
    if (forgePolicies.status !== 'on') throw new Error('policies did not load');
    const create = async (fields: Record<string, string>, grants: WorkflowGrantAccess) =>
      handleWorkflowGrantRequest(
        formRequest(UTS_WORKFLOW_GRANTS_PATH, {
          session_handle: handleOf(),
          purpose: 'git-forge',
          scope: forgeScope,
          ...(await assertionFields(config.endpoints.issuer)),
          ...fields,
        }),
        UTS_WORKFLOW_GRANTS_PATH,
        grantDeps({ grants, policies: forgePolicies })
      );
    const created = recordingGrants();
    expect((await create({}, created.access)).status).toBe(200);
    expect(created.creates[0]).toMatchObject({
      purpose: 'git-forge',
      requestingWorkload: WORKLOAD,
      scopes: [forgeScope],
      orgId: null,
    });
    const orgBound = recordingGrants();
    expect((await create({ org: ORG }, orgBound.access)).status).toBe(400);
    expect(orgBound.creates).toHaveLength(0);

    const store = recordingGrants(undefined, async () => ({
      outcome: 'issued',
      tokenId: crypto.randomUUID(),
      subjectId: 'app-user-42',
      orgId: null,
      purpose: 'git-forge',
      grantId: GRANT,
    }));
    const response = await handleWorkflowTokenRequest(
      mintRequest({ grant_id: GRANT, scope: forgeScope }, await stsToken(WORKLOAD)),
      tokenDeps({ grants: store.access, policies: forgePolicies })
    );
    expect(response.status).toBe(200);
    expect(store.mints[0]).toMatchObject({ workload: WORKLOAD, purposes: ['git-forge'] });
    const body = WorkflowTokenResponseSchema.parse(await response.json());
    const claims = UtsAccessTokenClaimsSchema.parse(decodeJwt(body.access_token));
    expect(claims).toMatchObject({
      aud: 'git-token-service',
      scope: forgeScope,
      sub: 'app-user-42',
      client_id: 'kilo-web',
      act: { sub: WORKLOAD },
      req: WORKLOAD,
      sid: GRANT,
      workflow_grant: true,
    });
    expect(claims.org).toBeUndefined();
    expect(claims.exp - claims.iat).toBe(300);

    // Another workload holds no git-forge policy and cannot mint from the web app's grant.
    const other = await handleWorkflowTokenRequest(
      mintRequest({ grant_id: GRANT, scope: forgeScope }, await stsToken('security-auto-analysis')),
      tokenDeps({ grants: store.access, policies: forgePolicies, sign: unexpectedSigner })
    );
    expect(other.status).toBe(400);
    expect(await other.json()).toMatchObject({ error: 'invalid_scope' });
  });

  it.each(Object.values(BITBUCKET_CODE_REVIEW_SCOPES))(
    'signs %s as the consent organization’s bot',
    async scope => {
      const forgePolicies = workflowTokenPolicies(
        {
          WORKFLOW_TOKEN_POLICIES: JSON.stringify([
            { workload: WORKLOAD, purpose: 'git-forge', scopes: [scope] },
          ]),
        },
        utsScopeEntry
      );
      const store = recordingGrants(undefined, async () => ({
        outcome: 'issued',
        tokenId: crypto.randomUUID(),
        subjectId: `bot-code-review-${ORG}`,
        orgId: ORG,
        purpose: 'git-forge',
        grantId: GRANT,
      }));
      const response = await handleWorkflowTokenRequest(
        mintRequest({ grant_id: GRANT, scope }, await stsToken(WORKLOAD)),
        tokenDeps({ grants: store.access, policies: forgePolicies })
      );
      expect(response.status).toBe(200);
      const body = WorkflowTokenResponseSchema.parse(await response.json());
      const claims = UtsAccessTokenClaimsSchema.parse(decodeJwt(body.access_token));
      expect(claims).toMatchObject({
        aud: 'git-token-service',
        scope,
        sub: `bot-code-review-${ORG}`,
        org: ORG,
        sid: GRANT,
        req: WORKLOAD,
        workflow_grant: true,
      });
    }
  );
});

describe('POST /internal/workflow-grants/migrate-git-forge', () => {
  const AUTHORIZED_AT = new Date(Date.now() - 60_000).toISOString();
  const IDEMPOTENCY_KEY = 'backfill:connection-1';
  const migrated = (scopes: string[], org?: string) => ({
    user_id: 'app-user-42',
    scopes,
    ...(org === undefined ? {} : { org }),
    authorized_at: AUTHORIZED_AT,
    idempotency_key: IDEMPOTENCY_KEY,
  });

  it('mints the audited git-forge grant for the Web workload in production', async () => {
    const store = recordingGrants();
    const response = await handleWorkflowGrantMigrateGitForgeRequest(
      migrationRequest(
        migrated(['git-token-service:gitlab.credentials.read'], ORG),
        await productionMigrationToken()
      ),
      migrationDeps({ grants: store.access })
    );
    expect(response.status).toBe(201);
    expect(WorkflowGrantMigrateGitForgeResponseSchema.parse(await response.json())).toEqual({
      grant_id: expect.any(String),
    });
    expect(store.migrations).toEqual([
      {
        environment: 'production',
        accountId: 'app-user-42',
        scopes: ['git-token-service:gitlab.credentials.read'],
        org: ORG,
        authorizedAt: AUTHORIZED_AT,
        idempotencyKey: IDEMPOTENCY_KEY,
        migratedByWorkload: 'web',
      },
    ]);
  });

  it('refuses another workload and a scope outside git-forge', async () => {
    const store = recordingGrants();
    const otherWorkload = await handleWorkflowGrantMigrateGitForgeRequest(
      migrationRequest(
        migrated([...UTS_GIT_FORGE_GRANT_SCOPES]),
        await productionMigrationToken('security-auto-analysis')
      ),
      migrationDeps({ grants: store.access })
    );
    expect(otherWorkload.status).toBe(403);

    const clientScope = 'cloud-agent-next:sessions.read';
    const outsideForge = await handleWorkflowGrantMigrateGitForgeRequest(
      migrationRequest(migrated([clientScope]), await productionMigrationToken()),
      migrationDeps({ grants: store.access })
    );
    expect(outsideForge.status).toBe(400);
    expect(outsideForge.headers.get('Cache-Control')).toBe('no-store');
    expect(store.migrations).toHaveLength(0);
  });

  it('maps the store refusals and hides the route while the workflow policies are off', async () => {
    const body = migrated(['git-token-service:gitlab.credentials.read']);
    const token = await productionMigrationToken();
    const refusals: MigrateGitForgeGrantResult[] = [
      { outcome: 'org_denied' },
      { outcome: 'sso_required' },
      { outcome: 'subject_not_found' },
      { outcome: 'subject_not_found', absent: true },
      { outcome: 'subject_revoked' },
      { outcome: 'invalid_scopes' },
      { outcome: 'invalid_request' },
    ];
    for (const refusal of refusals) {
      const store = recordingGrants(undefined, undefined, async () => refusal);
      const response = await handleWorkflowGrantMigrateGitForgeRequest(
        migrationRequest(body, token),
        migrationDeps({ grants: store.access })
      );
      const expected =
        refusal.outcome === 'subject_not_found'
          ? 404
          : refusal.outcome === 'invalid_scopes' || refusal.outcome === 'invalid_request'
            ? 400
            : 403;
      expect(response.status, refusal.outcome).toBe(expected);
      expect(response.headers.get('X-Kilo-Subject-Absent')).toBe(
        refusal.outcome === 'subject_not_found' && refusal.absent === true ? '1' : null
      );
    }
    const off = await handleWorkflowGrantMigrateGitForgeRequest(
      migrationRequest(body, token),
      migrationDeps({ policies: { status: 'off' }, grants: null })
    );
    expect(off.status).toBe(503);
    expect(await off.json()).toMatchObject({ error: 'temporarily_unavailable' });
  });

  it('requires POST, a token, an exact scope and a well-formed body', async () => {
    const token = await productionMigrationToken();
    const get = await handleWorkflowGrantMigrateGitForgeRequest(
      new Request(`${config.endpoints.issuer}${UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE_PATH}`),
      migrationDeps()
    );
    expect(get.status).toBe(405);
    expect(get.headers.get('Allow')).toBe('POST');
    const missing = await handleWorkflowGrantMigrateGitForgeRequest(
      migrationRequest(migrated([...UTS_GIT_FORGE_GRANT_SCOPES]), null),
      migrationDeps()
    );
    expect(missing.status).toBe(401);
    const wrongScope = await handleWorkflowGrantMigrateGitForgeRequest(
      migrationRequest(
        migrated([...UTS_GIT_FORGE_GRANT_SCOPES]),
        await stsToken(WORKLOAD, 'uts:workflow-token.mint', {
          environment: 'production',
          issuer: STS_ISSUERS.production,
        })
      ),
      migrationDeps()
    );
    expect(wrongScope.status).toBe(403);
    const malformed = await handleWorkflowGrantMigrateGitForgeRequest(
      migrationRequest({ user_id: '', scopes: [] }, token),
      migrationDeps()
    );
    expect(malformed.status).toBe(400);
    const unavailable = await handleWorkflowGrantMigrateGitForgeRequest(
      migrationRequest(migrated(['git-token-service:gitlab.credentials.read']), token),
      migrationDeps({ grants: null })
    );
    expect(unavailable.status).toBe(503);
  });

  it('refuses the migration in development before verifying any caller', async () => {
    const response = await handleWorkflowGrantMigrateGitForgeRequest(
      migrationRequest(migrated(['git-token-service:gitlab.credentials.read']), null),
      migrationDeps({
        config,
        callers: async () => {
          throw new Error('unexpected verifier');
        },
      })
    );
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'access_denied' });
  });

  it('mints each canonical forge connection at its organization binding', async () => {
    const cases: [string[], string | undefined][] = [
      [['git-token-service:github-user-authorizations.read'], undefined],
      [['git-token-service:gitlab.credentials.read'], undefined],
      [['git-token-service:gitlab.credentials.read'], ORG],
      [['git-token-service:bitbucket.workspace-access-token'], ORG],
      [Object.values(BITBUCKET_CODE_REVIEW_SCOPES), ORG],
    ];
    for (const [scopes, org] of cases) {
      const store = recordingGrants();
      const response = await handleWorkflowGrantMigrateGitForgeRequest(
        migrationRequest(migrated(scopes, org), await productionMigrationToken()),
        migrationDeps({ grants: store.access })
      );
      expect(response.status, scopes.join(',')).toBe(201);
      expect(store.migrations[0]).toMatchObject({ scopes: [...scopes].sort(), org: org ?? null });
    }
  });

  it('canonicalizes an uppercase organization UUID before passing it to the store', async () => {
    const store = recordingGrants();
    const response = await handleWorkflowGrantMigrateGitForgeRequest(
      migrationRequest(
        migrated(['git-token-service:gitlab.credentials.read'], ORG.toUpperCase()),
        await productionMigrationToken()
      ),
      migrationDeps({ grants: store.access })
    );
    expect(response.status).toBe(201);
    expect(store.migrations[0]?.org).toBe(ORG);
  });

  it('refuses a scope set that names no single forge connection', async () => {
    const cases: [string[], string | undefined][] = [
      [
        [
          'git-token-service:bitbucket.workspace-access-token',
          ...Object.values(BITBUCKET_CODE_REVIEW_SCOPES),
        ],
        ORG,
      ],
      [
        [
          'git-token-service:github-user-authorizations.read',
          'git-token-service:gitlab.credentials.read',
        ],
        undefined,
      ],
      [Object.values(BITBUCKET_CODE_REVIEW_SCOPES).slice(0, 2), ORG],
      [['git-token-service:github-user-authorizations.read'], ORG],
      [['git-token-service:bitbucket.workspace-access-token'], undefined],
      [
        ['git-token-service:gitlab.credentials.read', 'git-token-service:gitlab.credentials.read'],
        undefined,
      ],
    ];
    const store = recordingGrants();
    for (const [scopes, org] of cases) {
      const response = await handleWorkflowGrantMigrateGitForgeRequest(
        migrationRequest(migrated(scopes, org), await productionMigrationToken()),
        migrationDeps({ grants: store.access })
      );
      expect(response.status, scopes.join(',')).toBe(400);
      expect(await response.json()).toMatchObject({ error: 'invalid_scope' });
    }
    expect(store.migrations).toHaveLength(0);
  });

  it('answers a subject a later revocation outlived with 403 subject_revoked', async () => {
    const store = recordingGrants(undefined, undefined, async () => ({
      outcome: 'subject_revoked',
    }));
    const response = await handleWorkflowGrantMigrateGitForgeRequest(
      migrationRequest(
        migrated(['git-token-service:gitlab.credentials.read'], ORG),
        await productionMigrationToken()
      ),
      migrationDeps({ grants: store.access })
    );
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'subject_revoked' });
  });
});

describe('POST /internal/workflow-grants/migrate-git-forge/revoke', () => {
  type RevokeDeps = Pick<WorkflowGrantServiceDeps, 'config' | 'callers' | 'grants'> & {
    publish: FeedPublish;
  };

  const body = { grant_id: GRANT, user_id: 'app-user-42' };
  const entry = (): FeedEntry => ({
    kind: 'workflow_grant',
    id: GRANT,
    revokedBefore: null,
    revokedAt: Date.now(),
    expiresAt: Date.now() + 1_200_000,
  });

  function revokeDeps(overrides: Partial<RevokeDeps> = {}): RevokeDeps {
    return {
      config: productionConfig,
      callers: deployedStsCallers(productionConfig, createExecutionContext(), () => stsJwks)
        .serviceTokens,
      grants: recordingGrants().access,
      publish: async () => 'published',
      ...overrides,
    };
  }

  async function call(deps: RevokeDeps, token: string | null, input: object = body) {
    return await handleWorkflowGrantMigrateGitForgeRevokeRequest(
      new Request(
        `${productionConfig.endpoints.issuer}${UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE_REVOKE_PATH}`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(token === null ? {} : { authorization: `Bearer ${token}` }),
          },
          body: JSON.stringify(input),
        }
      ),
      deps
    );
  }

  it('ends the migration grant as Web and publishes its revocation', async () => {
    const revocation = entry();
    const store = recordingGrants(undefined, undefined, undefined, async () => [revocation]);
    const publish = vi.fn(async () => 'published' as const);
    const response = await call(
      revokeDeps({ grants: store.access, publish }),
      await productionMigrationToken()
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ revoked: true });
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(store.migratedRevocations).toEqual([
      {
        environment: 'production',
        grantId: GRANT,
        accountId: 'app-user-42',
        revokedByWorkload: 'web',
      },
    ]);
    expect(publish).toHaveBeenCalledWith([revocation]);
  });

  it('canonicalizes uppercase grant and organization UUIDs for revocation', async () => {
    const store = recordingGrants();
    const grantResponse = await call(
      revokeDeps({ grants: store.access }),
      await productionMigrationToken(),
      { grant_id: GRANT.toUpperCase(), user_id: 'app-user-42' }
    );
    expect(grantResponse.status).toBe(200);
    expect(store.migratedRevocations[0]).toMatchObject({ grantId: GRANT });

    const derivedResponse = await call(
      revokeDeps({ grants: store.access }),
      await productionMigrationToken(),
      {
        idempotency_key: 'backfill:connection-1',
        user_id: 'app-user-42',
        scopes: ['git-token-service:gitlab.credentials.read'],
        org: ORG.toUpperCase(),
      }
    );
    expect(derivedResponse.status).toBe(200);
    expect(store.migratedRevocations[1]).toMatchObject({ org: ORG });
  });

  it('derives the grant id from the connection fields the backfill re-presents', async () => {
    const store = recordingGrants();
    const publish = vi.fn(async () => 'published' as const);
    const response = await call(
      revokeDeps({ grants: store.access, publish }),
      await productionMigrationToken(),
      {
        idempotency_key: 'backfill:connection-1',
        user_id: 'app-user-42',
        scopes: ['git-token-service:gitlab.credentials.read'],
        org: ORG,
      }
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ revoked: false });
    expect(store.migratedRevocations).toEqual([
      {
        environment: 'production',
        accountId: 'app-user-42',
        revokedByWorkload: 'web',
        idempotencyKey: 'backfill:connection-1',
        scopes: ['git-token-service:gitlab.credentials.read'],
        org: ORG,
      },
    ]);
    expect(publish).toHaveBeenCalledWith([]);
  });

  it('refuses a derived revocation whose scope set names no forge connection', async () => {
    const store = recordingGrants();
    const response = await call(
      revokeDeps({ grants: store.access }),
      await productionMigrationToken(),
      {
        idempotency_key: 'backfill:connection-1',
        user_id: 'app-user-42',
        scopes: ['git-token-service:github-user-authorizations.read'],
        org: ORG,
      }
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: 'invalid_scope' });
    expect(store.migratedRevocations).toHaveLength(0);
  });

  it('answers revoked false when no migration grant matched and publishes nothing', async () => {
    const publish = vi.fn(async () => 'published' as const);
    const response = await call(revokeDeps({ publish }), await productionMigrationToken());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ revoked: false });
    expect(publish).toHaveBeenCalledWith([]);
  });

  it('refuses another environment and another workload before touching the store', async () => {
    const unverifiable: RevokeDeps['callers'] = async () => {
      throw new Error('unexpected verifier');
    };
    const store = recordingGrants();
    const development = await call(
      revokeDeps({ config, callers: unverifiable, grants: store.access }),
      null
    );
    expect(development.status).toBe(403);
    expect(await development.json()).toEqual({ error: 'access_denied' });
    const otherWorkload = await call(
      revokeDeps({ grants: store.access }),
      await productionMigrationToken('security-auto-analysis')
    );
    expect(otherWorkload.status).toBe(403);
    expect(await otherWorkload.json()).toEqual({ error: 'access_denied' });
    expect(store.migratedRevocations).toHaveLength(0);
  });

  it('requires POST, a token, a body and a reachable identity store', async () => {
    const token = await productionMigrationToken();
    const get = await handleWorkflowGrantMigrateGitForgeRevokeRequest(
      new Request(
        `${productionConfig.endpoints.issuer}${UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE_REVOKE_PATH}`
      ),
      revokeDeps()
    );
    expect(get.status).toBe(405);
    expect(get.headers.get('Allow')).toBe('POST');
    expect((await call(revokeDeps(), null)).status).toBe(401);
    expect((await call(revokeDeps(), token, { grant_id: GRANT })).status).toBe(400);
    expect((await call(revokeDeps({ grants: null }), token)).status).toBe(503);
  });

  it('answers unavailable when the revocation cannot reach the feed', async () => {
    const store = recordingGrants(undefined, undefined, undefined, async () => [entry()]);
    const response = await call(
      revokeDeps({ grants: store.access, publish: async () => 'unpublished' }),
      await productionMigrationToken()
    );
    expect(response.status).toBe(503);
    expect(store.migratedRevocations).toHaveLength(1);
  });
});

it('authenticates Bitbucket grant retirement as Web and refuses a caller-supplied actor', async () => {
  const revoke = vi.fn(async () => []);
  const publish = vi.fn(async () => 'published' as const);
  const deps = {
    ...tokenDeps(),
    grants: (async work =>
      work({
        create: async () => {
          throw new Error('unexpected consent');
        },
        migrateGitForgeGrant: async () => {
          throw new Error('unexpected migration');
        },
        mint: async () => {
          throw new Error('unexpected mint');
        },
        revokeMigratedGitForgeGrant: async () => {
          throw new Error('unexpected migration revocation');
        },
        revokeBitbucketWorkspaceAccessToken: async () => [],
        revokeBitbucketCodeReview: revoke,
        verifyFactory: async () => null,
        recoverFactory: async () => null,
        revokeFactory: async () => null,
      })) satisfies WorkflowGrantAccess,
    publish,
  };
  const call = async (workload: string, body: object) =>
    handleBitbucketGrantRevoke(
      new Request(`${config.endpoints.issuer}${UTS_BITBUCKET_CODE_REVIEW_GRANT_REVOKE_PATH}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${await stsToken(workload)}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      }),
      deps,
      'code-review'
    );
  const body = { grant_id: GRANT, org: ORG };
  expect((await call('security-auto-analysis', body)).status).toBe(403);
  expect((await call(WORKLOAD, { ...body, subject: 'other-user' })).status).toBe(400);
  expect(revoke).not.toHaveBeenCalled();
  expect((await call(WORKLOAD, body)).status).toBe(204);
  expect(revoke).toHaveBeenCalledWith({
    environment: config.environment,
    grantId: GRANT,
    organizationId: ORG,
  });
});

describe('POST the Bitbucket workspace grant revocation', () => {
  const body = { grant_id: GRANT, org: ORG };
  type RevokeDeps = Pick<WorkflowTokenDeps, 'config' | 'callers' | 'grants'> & {
    publish: FeedPublish;
  };

  function revokeDeps(revoke: () => Promise<FeedEntry[]>, publish: FeedPublish): RevokeDeps {
    return {
      ...tokenDeps(),
      grants: (async work =>
        work({
          create: async () => {
            throw new Error('unexpected consent');
          },
          migrateGitForgeGrant: async () => {
            throw new Error('unexpected migration');
          },
          mint: async () => {
            throw new Error('unexpected mint');
          },
          revokeMigratedGitForgeGrant: async () => {
            throw new Error('unexpected migration revocation');
          },
          revokeBitbucketCodeReview: async () => [],
          revokeBitbucketWorkspaceAccessToken: revoke,
          verifyFactory: async () => null,
          recoverFactory: async () => null,
          revokeFactory: async () => null,
        })) satisfies WorkflowGrantAccess,
      publish,
    };
  }

  async function call(deps: RevokeDeps, workload: string, input: object = body): Promise<Response> {
    return await handleBitbucketGrantRevoke(
      new Request(
        `${config.endpoints.issuer}${UTS_BITBUCKET_WORKSPACE_ACCESS_TOKEN_GRANT_REVOKE_PATH}`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${await stsToken(workload)}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(input),
        }
      ),
      deps,
      'workspace-access-token'
    );
  }

  it('ends the grant only for the web workload and publishes its entry', async () => {
    const revoke = vi.fn(async () => []);
    const publish = vi.fn(async () => 'published' as const);
    const deps = revokeDeps(revoke, publish);

    expect((await call(deps, 'security-auto-analysis')).status).toBe(403);
    expect((await call(deps, WORKLOAD, { ...body, subject: 'other-user' })).status).toBe(400);
    expect(revoke).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();

    expect((await call(deps, WORKLOAD)).status).toBe(204);
    expect(revoke).toHaveBeenCalledWith({
      environment: config.environment,
      grantId: GRANT,
      organizationId: ORG,
    });
    expect(publish).toHaveBeenCalledWith([]);
  });

  it('answers unavailable when the revocation cannot reach the feed', async () => {
    const revoke = vi.fn(async () => []);
    expect(
      (
        await call(
          revokeDeps(revoke, async () => 'unpublished'),
          WORKLOAD
        )
      ).status
    ).toBe(503);
    expect(revoke).toHaveBeenCalledTimes(1);
  });
});

describe.each([
  {
    name: 'workspace-access-token',
    path: UTS_BITBUCKET_WORKSPACE_ACCESS_TOKEN_GRANT_REVOKE_PATH,
    kind: 'workspace-access-token' as const,
  },
  {
    name: 'code-review',
    path: UTS_BITBUCKET_CODE_REVIEW_GRANT_REVOKE_PATH,
    kind: 'code-review' as const,
  },
])('Bitbucket $name grant revocation bearer challenges', ({ path, kind }) => {
  const body = { grant_id: GRANT, org: ORG };
  type RevokeDeps = Pick<WorkflowTokenDeps, 'config' | 'callers' | 'grants'> & {
    publish: FeedPublish;
  };

  function revokeDeps(overrides: Partial<RevokeDeps> = {}): RevokeDeps {
    return {
      ...tokenDeps(),
      grants: (async work =>
        work({
          create: async () => {
            throw new Error('unexpected consent');
          },
          migrateGitForgeGrant: async () => {
            throw new Error('unexpected migration');
          },
          mint: async () => {
            throw new Error('unexpected mint');
          },
          revokeMigratedGitForgeGrant: async () => {
            throw new Error('unexpected migration revocation');
          },
          revokeBitbucketCodeReview: async () => [],
          revokeBitbucketWorkspaceAccessToken: async () => [],
          verifyFactory: async () => null,
          recoverFactory: async () => null,
          revokeFactory: async () => null,
        })) satisfies WorkflowGrantAccess,
      publish: async () => 'published',
      ...overrides,
    };
  }

  function call(deps: RevokeDeps, authorization?: string): Promise<Response> {
    return handleBitbucketGrantRevoke(
      new Request(`${config.endpoints.issuer}${path}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(authorization === undefined ? {} : { Authorization: authorization }),
        },
        body: JSON.stringify(body),
      }),
      deps,
      kind
    );
  }

  it('challenges missing and invalid bearer credentials with RFC 9110 and RFC 6750 headers', async () => {
    const deps = revokeDeps();
    const missing = await call(deps);
    expect(missing.status).toBe(401);
    expect(await missing.json()).toEqual({ error: 'invalid_token' });
    expect(missing.headers.get('WWW-Authenticate')).toBe('Bearer realm="uts"');

    const invalid = await call(deps, 'Bearer not-a-jwt');
    expect(invalid.status).toBe(401);
    expect(await invalid.json()).toEqual({ error: 'invalid_token' });
    expect(invalid.headers.get('WWW-Authenticate')).toBe(
      'Bearer realm="uts", error="invalid_token"'
    );
  });

  it('challenges a token without the mint scope and a disallowed workload', async () => {
    const deps = revokeDeps();
    const wrongScope = await call(deps, `Bearer ${await stsToken(WORKLOAD, 'other:scope')}`);
    expect(wrongScope.status).toBe(403);
    expect(await wrongScope.json()).toEqual({ error: 'insufficient_scope' });
    expect(wrongScope.headers.get('WWW-Authenticate')).toBe(
      `Bearer error="insufficient_scope", scope="${UTS_WORKFLOW_TOKEN_MINT_SCOPE}"`
    );

    const wrongWorkload = await call(deps, `Bearer ${await stsToken('security-auto-analysis')}`);
    expect(wrongWorkload.status).toBe(403);
    expect(await wrongWorkload.json()).toEqual({ error: 'insufficient_scope' });
    expect(wrongWorkload.headers.get('WWW-Authenticate')).toBe(
      'Bearer realm="uts", error="insufficient_scope"'
    );
  });

  it('reports a verifier outage with its Retry-After', async () => {
    const response = await call(
      revokeDeps({
        callers: async () => ({ status: 'unavailable', retryAfterSeconds: 7 }),
      }),
      `Bearer ${await stsToken(WORKLOAD)}`
    );
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'temporarily_unavailable' });
    expect(response.headers.get('Retry-After')).toBe('7');
  });
});

describe('POST /internal/workflow-grants/verify-factory', () => {
  const body = { grant_id: GRANT, user_id: 'app-user-42', org: ORG };
  async function call(
    deps: WorkflowGrantServiceDeps,
    workload = 'cloud-agent-next',
    scope: string = UTS_FACTORY_WORKFLOW_VERIFY_SCOPE,
    input: object = body
  ) {
    return handleFactoryWorkflowVerifyRequest(
      new Request(`${config.endpoints.issuer}${UTS_FACTORY_WORKFLOW_VERIFY_PATH}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${await stsToken(workload, scope)}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(input),
      }),
      deps
    );
  }

  it('requires the dedicated Cloud Agent STS scope and returns only the stored binding', async () => {
    const store = recordingGrants();
    const deps = {
      ...tokenDeps({
        config: factoryConfig,
        policies: factoryPolicies,
        grants: store.access,
        sign: unexpectedSigner,
      }),
      callers: deployedStsCallers(config, createExecutionContext(), () => stsJwks).serviceTokens,
    };
    expect((await call(deps, 'factory')).status).toBe(403);
    expect((await call(deps, 'web')).status).toBe(403);
    expect((await call(deps, 'cloud-agent-next', 'uts:workflow-token.mint')).status).toBe(403);
    expect((await call(deps, undefined, undefined, { ...body, factory })).status).toBe(403);
    expect((await call({ ...deps, policies })).status).toBe(403);
    expect(
      (await call({ ...deps, config: { ...factoryConfig, environment: 'production' } })).status
    ).toBe(403);
    expect((await call({ ...deps, grants: null })).status).toBe(503);
    expect(store.verifyFactory).not.toHaveBeenCalled();
    expect((await call(deps)).status).toBe(403);
    store.verifyFactory.mockResolvedValue(factory);
    const response = await call(deps, undefined, undefined, { ...body, org: ORG.toUpperCase() });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ factory });
    expect(store.verifyFactory).toHaveBeenCalledWith({
      grantId: GRANT,
      accountId: body.user_id,
      orgId: ORG,
      environment: 'development',
      sandboxV1EnabledIds: factoryConfig.sandboxV1EnabledIds,
    });
    expect(store.mints).toHaveLength(0);
  });

  it('limits each grant across UUID spellings and limits the caller across grants', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const store = recordingGrants();
    store.verifyFactory.mockResolvedValue(factory);
    const token = await stsToken(UTS_SANDBOX_WORKLOAD, UTS_FACTORY_WORKFLOW_VERIFY_SCOPE);
    const windows = newExchangeWindows();
    const deps = {
      config: factoryConfig,
      policies: factoryPolicies,
      scopes: utsScopeEntry,
      grants: store.access,
      callers: deployedStsCallers(config, createExecutionContext(), () => stsJwks).serviceTokens,
      windows,
    };
    const verify = (grantId: string) =>
      handleFactoryWorkflowVerifyRequest(
        new Request(`${config.endpoints.issuer}${UTS_FACTORY_WORKFLOW_VERIFY_PATH}`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...body, grant_id: grantId }),
        }),
        deps
      );
    for (let i = 0; i < UTS_EXCHANGE_LIMITS.subject; i++) {
      expect((await verify(GRANT)).status).toBe(200);
    }
    const subjectLimited = await verify(GRANT.toUpperCase());
    expect(subjectLimited.status).toBe(429);
    expect(subjectLimited.headers.get('Retry-After')).toBe('60');
    expect(await subjectLimited.json()).toEqual({ error: 'slow_down', limit: 'subject' });
    expect(store.verifyFactory).toHaveBeenCalledTimes(UTS_EXCHANGE_LIMITS.subject);

    windows.caller.set(UTS_SANDBOX_WORKLOAD, {
      startedAt: Date.now(),
      count: UTS_EXCHANGE_LIMITS.caller - 1,
    });
    expect((await verify(crypto.randomUUID())).status).toBe(200);
    const callerLimited = await verify(crypto.randomUUID());
    expect(callerLimited.status).toBe(429);
    expect(callerLimited.headers.get('Retry-After')).toBe('60');
    expect(await callerLimited.json()).toEqual({ error: 'slow_down', limit: 'caller' });
    expect(store.verifyFactory).toHaveBeenCalledTimes(UTS_EXCHANGE_LIMITS.subject + 1);

    vi.setSystemTime(Date.now() + 60_000);
    expect((await verify(GRANT)).status).toBe(200);
  });
});

describe('Factory consent management', () => {
  const body = { idempotency_key: GRANT, user_id: 'app-user-42', org: ORG, factory };

  function setup() {
    const store = recordingGrants();
    const publish = vi.fn<FeedPublish>().mockResolvedValue('published');
    const deps: WorkflowGrantServiceDeps & { publish: FeedPublish } = {
      config: factoryConfig,
      policies: factoryPolicies,
      scopes: utsScopeEntry,
      publish,
      grants: store.access,
      callers: deployedStsCallers(config, createExecutionContext(), () => stsJwks).serviceTokens,
    };
    async function call(
      action: 'recover' | 'revoke',
      overrides: {
        workload?: string;
        scope?: string;
        body?: object;
        deps?: Partial<typeof deps>;
      } = {}
    ) {
      const path =
        action === 'recover' ? UTS_FACTORY_WORKFLOW_RECOVER_PATH : UTS_FACTORY_WORKFLOW_REVOKE_PATH;
      const token = await stsToken(
        overrides.workload ?? 'web',
        overrides.scope ?? UTS_FACTORY_WORKFLOW_MANAGE_SCOPE
      );
      return handleFactoryWorkflowManageRequest(
        new Request(`${config.endpoints.issuer}${path}`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(overrides.body ?? body),
        }),
        action,
        { ...deps, ...overrides.deps }
      );
    }
    return { store, call, publish };
  }

  it.each(['recover', 'revoke'] as const)(
    'restricts %s to Web STS in development',
    async action => {
      const { store, call } = setup();
      expect((await call(action, { workload: 'factory' })).status).toBe(403);
      expect((await call(action, { workload: UTS_SANDBOX_WORKLOAD })).status).toBe(403);
      expect((await call(action, { scope: UTS_WORKFLOW_TOKEN_MINT_SCOPE })).status).toBe(403);
      expect((await call(action, { deps: { config: productionConfig } })).status).toBe(404);
      expect((await call(action, { body: { ...body, grant_id: GRANT } })).status).toBe(400);
      expect(store.recoverFactory).not.toHaveBeenCalled();
      expect(store.revokeFactory).not.toHaveBeenCalled();
    }
  );

  it('recovers only the grant reference, with canonical identity, and does not mint', async () => {
    const { store, call } = setup();
    const disabled = await call('recover', { deps: { policies: { status: 'off' } } });
    expect(disabled.status).toBe(404);
    expect(disabled.headers.has(UTS_FACTORY_WORKFLOW_INACTIVE_HEADER)).toBe(false);
    expect(store.recoverFactory).not.toHaveBeenCalled();
    const inactive = await call('recover');
    expect(inactive.status).toBe(404);
    expect(inactive.headers.get(UTS_FACTORY_WORKFLOW_INACTIVE_HEADER)).toBe('true');
    expect(await inactive.json()).toEqual({ error: 'not_found' });
    store.recoverFactory.mockResolvedValue(GRANT);
    const response = await call('recover', { body: { ...body, org: ORG.toUpperCase() } });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ grant_id: GRANT });
    expect(store.recoverFactory).toHaveBeenCalledWith({
      environment: 'development',
      accountId: body.user_id,
      orgId: ORG,
      idempotencyKey: GRANT,
      factory,
      sandboxV1EnabledIds: factoryConfig.sandboxV1EnabledIds,
    });
    expect(store.mints).toHaveLength(0);
  });

  it('does not confirm missing revocation and can republish after a temporary failure with rollout off', async () => {
    const { store, call, publish } = setup();
    expect((await call('revoke')).status).toBe(404);
    expect(publish).not.toHaveBeenCalled();
    store.revokeFactory.mockResolvedValue([]);
    publish.mockResolvedValueOnce('unpublished');
    const deps = { policies: { status: 'off' } as const, config };
    expect((await call('revoke', { deps })).status).toBe(503);
    expect((await call('revoke', { deps })).status).toBe(204);
    expect(publish).toHaveBeenCalledTimes(2);
  });
});

describe('the served routes', () => {
  it.each([
    UTS_FACTORY_WORKFLOW_VERIFY_PATH,
    UTS_FACTORY_WORKFLOW_RECOVER_PATH,
    UTS_FACTORY_WORKFLOW_REVOKE_PATH,
  ])('requires STS on %s', async path => {
    const request = new Request(`${config.endpoints.issuer}${path}`, {
      method: 'POST',
      body: '{}',
    });
    expect((await handleRequest(request, env, createExecutionContext())).status).toBe(401);
  });
  it('answer 404 while the policy var is unset', async () => {
    const request = new Request(`${config.endpoints.issuer}${UTS_WORKFLOW_TOKENS_PATH}`, {
      method: 'POST',
      body: '{}',
    });
    const response = await handleRequest(request, env, createExecutionContext());
    expect(response.status).toBe(404);
  });
});
