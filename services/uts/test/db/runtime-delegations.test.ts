import { randomUUID } from 'node:crypto';
import {
  DISCORD_RUN_STREAM_PATHS,
  discordStreamReference,
  discordStreamTicket,
  KILO_API_HOME_WIDGET_SCOPE,
  KILO_API_PROFILE_READ_SCOPE,
  KILO_GATEWAY_AUDIENCE,
  KILO_MOBILE_CLIENT_ID,
  automationWorkspaceId,
  AutomationRuntimeSourceSchema,
  BotRuntimeLinkSchema,
  KILO_GATEWAY_INFERENCE_SCOPE,
  TokenExchangeResponseSchema,
  UTS_ACCESS_TOKEN_TYPE_URN,
  UTS_BOT_RUNTIME_ISSUE_PATH,
  UTS_BOT_RUNTIME_ISSUE_SCOPE,
  UTS_ENDPOINTS,
  UTS_EXCHANGE_POLICY,
  UTS_RUNTIME_DELEGATION_ACTOR,
  RevocationListWireSchema,
  RuntimeDelegationSlowDownSchema,
  UTS_RUNTIME_DELEGATION_LIMITS,
  UTS_RUNTIME_DELEGATION_MAX_SECONDS,
  UTS_RUNTIME_DELEGATION_PATHS,
  UTS_RUNTIME_DELEGATION_STS_SCOPE,
  UTS_TOKEN_EXCHANGE_STS_SCOPE,
  UtsAccessTokenClaimsSchema,
  UtsPublicJwkSchema,
  resourceOriginOf,
  utsScopeEntry,
} from '@kilocode/uts-contracts';
import { runtimeAuthorizationMaximumLifetimeMs } from '@kilocode/worker-utils/runtime-authorization-contract';
import {
  WORKTREE_CHAT_SCOPE,
  WORKTREE_GRANT_PATH,
  WORKTREE_RUNTIME_SCOPE,
  WorktreeGrantLeaseSchema,
  type WorktreeGrantBinding,
  type WorktreeGrantRequest,
} from '@kilocode/worker-utils/worktree-runtime-grant';
import {
  SIDEBAR_GRANT_PATH,
  SidebarGrantProofSchema,
  SidebarGrantRequestSchema,
  WORKSPACE_PARENT_SCOPE,
} from '@kilocode/worker-utils/workspace-sidebar-grant';
import {
  SignJWT,
  calculateJwkThumbprint,
  decodeJwt,
  exportJWK,
  generateKeyPair,
  jwtVerify,
} from 'jose';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  botRuntimeDelegations,
  issueBotRuntime,
  type BotRuntime,
} from '../../src/exchange/bot-runtime';
import { liveBotRuntimeLease } from '../../src/exchange/bot-runtime-authority';
import { leaseAuthority, selectedOrgCurrent } from '../../src/exchange/personal-runtime-authority';
import { maintainRows } from '../../src/audit/outbox';
import { runMaintenance } from '../../src/audit/maintenance';
import { withIdentityStore } from '../../src/db/client';
import { handleRuntimeDelegation } from '../../src/exchange/delegation-route';
import { workSources } from '../../src/workflow-grants/work-source-store';
import { handleWorktreeRuntimeGrant } from '../../src/exchange/worktree-runtime';
import { handleWorkspaceSidebarGrant } from '../../src/exchange/workspace-sidebar';
import type { FeedEntry } from '../../src/revocation/entries';
import {
  delegationPepper,
  runtimeDelegations,
  type RuntimeDelegations,
} from '../../src/exchange/delegations';
import { handleTokenExchange } from '../../src/exchange/endpoint';
import { type ExchangeWindows, newExchangeWindows } from '../../src/exchange/limits';
import { grantsAccess } from '../../src/grants/binding';
import { noPersonalGrantSso } from '../../src/grants/personal-sso';
import { paramsOf } from '../../src/oauth/params';
import { SignableClaimsSchema } from '../../src/keys/claims';
import { IdentityStore } from '../../src/db/client';
import { serializeList } from '../../src/revocation/entries';
import { readFeedEntries } from '../../src/revocation/store';

import { accessTokenClaims, type SignerAccess } from '../../src/token/mint';
import type { UtsConfig } from '../../src/env';
import type { UtsSecrets } from '../../src/secrets';
import { handleDiscordStream } from '../../src/tickets/discord-stream';
import { deployedStsCallers } from '../../src/sts-callers';
import { LOCAL_STS_ISSUER } from '@kilocode/sts-contracts';
import {
  TestDatabase,
  insertAccount,
  insertBrowserSession,
  insertDeviceSession,
  proofOf,
  randomHash,
  waitForLockWaiters,
} from './harness';
import { AuthorityFixture } from './sso-stub';

/** The in-memory organization authority each store in this file reads. */
const authorityFixture = new AuthorityFixture();

async function waitForAppLock(type: 'advisory' | 'transactionid') {
  await vi.waitFor(
    async () => {
      await owner.query('SELECT pg_stat_clear_snapshot()');
      const pending = await owner.query(
        `SELECT 1 FROM pg_locks AS lock JOIN pg_stat_activity AS backend USING (pid)
       WHERE backend.datname = current_database() AND backend.usename = 'uts_app_a'
         AND NOT lock.granted AND lock.locktype = $1`,
        [type]
      );
      expect(pending.rowCount).toBe(1);
    },
    { timeout: 700, interval: 5 }
  );
}

let db: TestDatabase;
let owner: pg.Client;
let store: RuntimeDelegations;
const waits = new Set<Promise<unknown>>();
const context = {
  waitUntil(work: Promise<unknown>) {
    waits.add(work);
    void work.finally(() => waits.delete(work));
  },
};
const actor = UTS_RUNTIME_DELEGATION_ACTOR;
const environment = 'development';

type Enrollment = {
  hash: Uint8Array;
  purpose: string;
  actor: string;
  scope: string;
  org: string | null;
  kind: 'root' | 'installation' | 'run';
  audience: string;
  target: string;
  principal: 'session' | 'security_actor' | 'webhook_bot';
};

async function enroll(input: Enrollment) {
  const created = await workSources(db.url('uts_app_a'), context, authorityFixture.ports).create({
    environment,
    handleHash: input.hash,
    assertion: {
      jti: randomUUID(),
      jkt: randomHash(),
      expiresAt: new Date(Date.now() + 60_000),
    },
    purpose: input.purpose,
    requestingWorkload: input.actor,
    scopes: [input.scope],
    orgId: input.org,
    source: input.kind,
    subjectAudience: input.audience,
    target: input.target,
    principal: input.principal,
  });
  if (created.outcome !== 'created') throw new Error(`enrollment refused: ${created.outcome}`);
  return created.grantId;
}

function exchangeRule(actorName: string, kind: string, scope: string) {
  const rule = UTS_EXCHANGE_POLICY[actorName]?.find(
    entry => entry.source !== 'access_token' && entry.source === kind && entry.targetScope === scope
  );
  if (rule === undefined || rule.source === 'access_token')
    throw new Error(`Missing exchange rule for ${actorName} ${kind} ${scope}`);
  return rule;
}
const config: UtsConfig = {
  environment,
  endpoints: UTS_ENDPOINTS[environment],
  jurisdiction: 'none',
  relyingParty: { rpId: 'localhost', origins: ['http://localhost:8800'] },
  managerBaseUrl: null,
  loginRotation: { status: 'off' },
};
const subjectScope = 'kilo-api:cloud-agent.sessions.write';
const readScope = 'kilo-api:cloud-agent.sessions.read';
const now = Math.floor(Date.now() / 1000);
const deadline = now + 120;
const keyPair = await generateKeyPair('EdDSA', { extractable: true });
const publicJwk = await exportJWK(keyPair.publicKey);
const kid = `uts-token-05-${await calculateJwkThumbprint(publicJwk, 'sha256')}`;
const key = UtsPublicJwkSchema.parse({ ...publicJwk, kid, alg: 'EdDSA', use: 'sig' });
// The signer's own claim admission runs first, as UtsSignerDO does.
const sign: SignerAccess = async (_, claims) => {
  if (!claims.every(payload => SignableClaimsSchema.safeParse(payload).success)) {
    return { status: 'misconfigured', reason: 'invalid_claims' };
  }
  return {
    status: 'signed',
    tokens: await Promise.all(
      claims.map(payload =>
        new SignJWT(payload)
          .setProtectedHeader({ alg: 'EdDSA', typ: 'at+jwt', kid })
          .sign(keyPair.privateKey)
      )
    ),
  };
};
const cachedBundle: UtsSecrets = {
  status: 'read',
  values: { UTS_RUNTIME_DELEGATION_PEPPER: `1:${'fixture-old-pepper-'.repeat(3)}` },
};
const rotatedBundle: UtsSecrets = {
  status: 'read',
  values: { UTS_RUNTIME_DELEGATION_PEPPER: `2:${'fixture-new-pepper-'.repeat(3)}` },
};
const pepper = (id: string, bundle: UtsSecrets = cachedBundle) =>
  delegationPepper(async () => bundle, id);
/** The feed publish of the personal runtime store: every revoked lease's entries. */
const runtimePublish = vi.fn<BotRuntime['publish']>().mockResolvedValue('published');

beforeAll(async () => {
  db = await TestDatabase.create();
  owner = await db.connectAsOwner();
  store = runtimeDelegations(db.url('uts_app_a'), context, authorityFixture.ports);
});
afterAll(async () => {
  await Promise.all(waits);
  await db.drop();
});

// An organization-bound extension grant carries the selected-organization SSO it was approved under.
async function selectedSso(accountId: string, orgId: string) {
  const connection = `conn_${randomUUID()}`;
  const organization = `org_${randomUUID()}`;
  authorityFixture.member(accountId, orgId, 'member');
  // A connection resolves only under an organization with a verified domain, so seed one: the
  // seeded proof must name the live authority, not a misconfigured connection mismatch.
  authorityFixture.domain(orgId, `${orgId.replace(/[^a-z0-9-]/gi, '-')}.example.test`);
  const { selectedSsoActivation } = authorityFixture.connection(orgId, {
    workosConnectionId: connection,
    workosOrganizationId: organization,
  });
  return [connection, organization, selectedSsoActivation];
}

async function exchange(
  scope: string,
  orgId?: string,
  subjectKid = kid,
  bundle = cachedBundle,
  enabled = true,
  overrides: { sessionDeadline?: number; grantExpiresIn?: string; provenance?: false } = {}
) {
  const accountId = await insertAccount(owner);
  const sessionId = await insertDeviceSession(owner, accountId, 'desktop');
  const grantId = randomUUID();
  const sso =
    orgId !== undefined && overrides.provenance !== false
      ? await selectedSso(accountId, orgId)
      : [null, null, null];
  await owner.query(
    `INSERT INTO uts.refresh_grants (
       id, account_id, device_session_id, client_id, client_class, token_hash, dpop_jkt,
       allowed_scopes, org_id, idle_expires_at, expires_at,
       selected_sso_connection, selected_sso_organization, selected_sso_activation
     ) VALUES ($1, $2, $3, 'kilo-extension', 'desktop', $4, $5, $6, $7,
       least(now() + interval '1 day', now() + $8::interval), now() + $8::interval, $9, $10, $11)`,
    [
      grantId,
      accountId,
      sessionId,
      randomHash(),
      randomHash(),
      [scope],
      orgId ?? null,
      overrides.grantExpiresIn ?? '2 days',
      ...sso,
    ]
  );
  const subject = await new SignJWT({
    iss: config.endpoints.issuer,
    aud: 'kilo-api',
    sub: accountId,
    sid: grantId,
    client_id: 'kilo-extension',
    jti: randomUUID(),
    scope,
    ...(orgId === undefined ? {} : { org: orgId }),
    iat: now,
    exp: now + 60,
    env: environment,
  })
    .setProtectedHeader({ alg: 'EdDSA', typ: 'at+jwt', kid: subjectKid })
    .sign(keyPair.privateKey);
  const result = await exchangeSubject(subject, { bundle, enabled, ...overrides });
  return { accountId, grantId, ...result };
}

async function exchangeSubject(
  subject: string,
  options: {
    bundle?: UtsSecrets;
    enabled?: boolean;
    sessionDeadline?: number;
    runtimeStore?: RuntimeDelegations;
  } = {}
) {
  const {
    bundle = cachedBundle,
    enabled = true,
    sessionDeadline = deadline,
    runtimeStore = store,
  } = options;
  const resource = resourceOriginOf(environment, KILO_GATEWAY_AUDIENCE);
  if (resource === undefined || resource === null)
    throw new Error('missing gateway fixture origin');
  let grantCalls = 0;
  const grants = grantsAccess(db.url('uts_app_a'), context, authorityFixture.ports);
  const response = await handleTokenExchange(
    new Request(`${config.endpoints.issuer}/token`, {
      headers: { Authorization: 'Bearer exchange.fixture' },
    }),
    paramsOf(
      new URLSearchParams({
        subject_token: subject,
        subject_token_type: UTS_ACCESS_TOKEN_TYPE_URN,
        resource,
        scope: KILO_GATEWAY_INFERENCE_SCOPE,
        session_deadline: String(sessionDeadline),
      })
    ),
    {
      config,
      grants: work => {
        grantCalls += 1;
        return grants(work);
      },
      sign,
      scopes: utsScopeEntry,
      exchange: {
        callers: async () => ({
          status: 'verified',
          caller: { workload: actor, scope: UTS_TOKEN_EXCHANGE_STS_SCOPE },
        }),
        keys: async () => ({ status: 'found', key }),
        windows: newExchangeWindows(),
        now: () => now * 1000,
        ...(enabled
          ? {
              runtime: {
                store: runtimeStore,
                pepper: (id: string) => pepper(id, bundle),
                publish: runtimePublish,
              },
            }
          : {}),
      },
    }
  );
  return { response, grantCalls };
}

async function issue(orgId?: string, subjectKid = kid, bundle = cachedBundle) {
  const { accountId, grantId, response } = await exchange(subjectScope, orgId, subjectKid, bundle);
  return { accountId, grantId, ...(await issuedLease(response)) };
}

async function issuedLease(response: Response) {
  expect(response.status).toBe(200);
  const issued = TokenExchangeResponseSchema.parse(await response.json());
  if (issued.delegation_id === undefined) throw new Error('missing delegation id');
  return { id: issued.delegation_id, issued };
}

async function mobileSubject(sso: 'none' | 'matching' | 'other' = 'none') {
  const accountId = await insertAccount(owner);
  const sessionId = await insertDeviceSession(owner, accountId, 'mobile');
  const grantId = randomUUID();
  const orgId = randomUUID();
  const tokenHash = randomHash();
  const jkt = randomHash();
  authorityFixture.member(accountId, orgId);
  const originalOrgId = sso === 'other' ? randomUUID() : orgId;
  const proof = sso === 'none' ? [null, null, null] : await selectedSso(accountId, originalOrgId);
  if (sso === 'matching') authorityFixture.policy(orgId, 'required');
  if (sso !== 'none') {
    await owner.query(
      `UPDATE uts.device_sessions SET amr = '{sso}', sso_organization_id = $2 WHERE id = $1`,
      [sessionId, proof[1]]
    );
  }
  await owner.query(
    `INSERT INTO uts.refresh_grants (
       id, account_id, device_session_id, client_id, client_class, token_hash, dpop_jkt,
       allowed_scopes, org_id, idle_expires_at, expires_at,
       selected_sso_connection, selected_sso_organization, selected_sso_activation
     ) VALUES ($1, $2, $3, $4, 'mobile', $5, $6, $7, NULL,
       now() + interval '1 day', now() + interval '2 days', $8, $9, $10)`,
    [
      grantId,
      accountId,
      sessionId,
      KILO_MOBILE_CLIENT_ID,
      tokenHash,
      jkt,
      [subjectScope, KILO_API_PROFILE_READ_SCOPE],
      ...proof,
    ]
  );
  const grants = grantsAccess(db.url('uts_app_a'), context, authorityFixture.ports);
  const minted = await grants(g =>
    g.refreshFirstParty({
      environment,
      tokenHash,
      grantId,
      clientId: KILO_MOBILE_CLIENT_ID,
      proof: proofOf(jkt),
      requestedOrgId: orgId,
      scopes: [subjectScope],
      resources: ['kilo-api'],
    })
  );
  if (minted.outcome !== 'issued') throw new Error(`silent refresh: ${minted.outcome}`);
  const [claims] = accessTokenClaims(config, KILO_MOBILE_CLIENT_ID, grantId, minted, now);
  expect(claims).toMatchObject({ sub: accountId, sid: grantId, scope: subjectScope, org: orgId });
  const signed = await sign(grantId, [claims]);
  if (signed.status !== 'signed') throw new Error(`silent subject: ${signed.status}`);
  return { accountId, sessionId, grantId, orgId, originalOrgId, subject: signed.tokens[0], claims };
}

async function subjectIssuedAt(id: string) {
  const { rows } = await owner.query<{ subject_issued_at: Date }>(
    'SELECT subject_issued_at FROM uts.runtime_delegations WHERE id = $1',
    [id]
  );
  if (rows.length !== 1) throw new Error(`missing delegation ${id}`);
  return rows[0].subject_issued_at;
}

async function fenceSubject(accountId: string, revokedBefore: Date, source: 'feed' | 'account') {
  if (source === 'feed') {
    await owner.query(
      `INSERT INTO uts.revocations (kind, subject_id, revoked_before, feed_expires_at)
       VALUES ('subject', $1, $2::timestamptz, now() + interval '20 minutes')`,
      [accountId, revokedBefore]
    );
  } else {
    await owner.query('UPDATE uts.accounts SET revoked_before = $2::timestamptz WHERE id = $1', [
      accountId,
      revokedBefore,
    ]);
  }
}

async function act(
  id: string,
  options: {
    workload?: string;
    time?: number;
    publish?: BotRuntime['publish'];
    windows?: ExchangeWindows;
    store?: RuntimeDelegations;
    operation?: 'renew' | 'revoke';
    botRuntime?: BotRuntime;
    bundle?: typeof cachedBundle;
    disabled?: boolean;
  } = {}
) {
  const operation = options.operation ?? 'renew';
  return await handleRuntimeDelegation(
    new Request(`${config.endpoints.issuer}${UTS_RUNTIME_DELEGATION_PATHS[operation]}`, {
      method: 'POST',
      headers: { Authorization: 'Bearer renew.fixture', 'Content-Type': 'application/json' },
      body: JSON.stringify({ delegation_id: id }),
    }),
    operation,
    {
      config,
      callers: async (header, scope) =>
        header === 'Bearer renew.fixture' && scope === UTS_RUNTIME_DELEGATION_STS_SCOPE
          ? { status: 'verified', workload: options.workload ?? actor }
          : { status: 'invalid' },
      runtime: options.disabled
        ? undefined
        : {
            store: options.store ?? store,
            pepper: id => pepper(id, options.bundle),
            publish: options.publish ?? runtimePublish,
          },
      ...(options.botRuntime === undefined ? {} : { botRuntime: options.botRuntime }),
      sign,
      now: () => (options.time ?? now + 90) * 1000,
      windows: options.windows ?? newExchangeWindows(),
    }
  );
}

async function verify(token: string, time: number, audience: string = KILO_GATEWAY_AUDIENCE) {
  const { payload } = await jwtVerify(token, keyPair.publicKey, {
    issuer: config.endpoints.issuer,
    audience,
    currentDate: new Date(time * 1000),
  });
  return UtsAccessTokenClaimsSchema.parse(payload);
}

async function invalidGrant(response: Response) {
  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({ error: 'invalid_grant' });
}

it('binds a signed worktree launch to one renewable allocation and refuses revoked authority', async () => {
  const account = await insertAccount(owner);
  const session = await insertBrowserSession(owner, account);
  await owner.query(
    `UPDATE uts.browser_sessions
       SET handle_hash=$2, handle_issued_at=now(), handle_auth_time=now(), handle_amr='{oauth}'
     WHERE id=$1`,
    [session, randomHash()]
  );
  const binding: WorktreeGrantBinding = {
    grantId: randomUUID(),
    ownerId: account,
    organizationId: null,
    sourceSessionId: `workspace_${randomUUID()}`,
    sourceKiloSessionId: `ses_${randomUUID()}`,
    destinationSessionId: `workspace_${randomUUID()}`,
    destinationKiloSessionId: `ses_${randomUUID()}`,
    worktreeId: `worktree_${randomUUID()}`,
    operationKey: randomUUID(),
    allocationId: randomUUID(),
    payer: { type: 'personal', userId: account },
  };
  const issueAt = Math.floor(Date.now() / 1000);
  const app = await db.connect('uts_app_a');
  await expect(
    app.query(
      `INSERT INTO uts.worktree_runtime_grants
      (id, account_id, browser_session_id, subject_issued_at, subject_kid, destination, binding, issued_at, deadline)
     VALUES ($1, $2, $3, now(), $4, $5, $6, date_trunc('second', now()), now() + interval '1 minute')`,
      [
        binding.grantId,
        account,
        session,
        kid,
        {
          grantId: binding.grantId,
          ownerId: account,
          organizationId: null,
          destinationSessionId: `workspace_${randomUUID()}`,
          destinationKiloSessionId: binding.destinationKiloSessionId,
        },
        binding,
      ]
    )
  ).rejects.toMatchObject({ code: '23514', constraint: 'worktree_grant_binding_coherent' });
  const admission = await new SignJWT({
    iss: config.endpoints.issuer,
    aud: actor,
    sub: account,
    client_id: 'kilo-web',
    scope: WORKTREE_CHAT_SCOPE,
    sid: session,
    jti: randomUUID(),
    iat: issueAt,
    exp: issueAt + 60,
    env: environment,
  })
    .setProtectedHeader({ alg: 'EdDSA', typ: 'at+jwt', kid })
    .sign(keyPair.privateKey);
  const published: FeedEntry[][] = [];
  const call = (request: WorktreeGrantRequest) =>
    handleWorktreeRuntimeGrant(
      new Request(`${config.endpoints.issuer}${WORKTREE_GRANT_PATH}`, {
        method: 'POST',
        body: JSON.stringify(request),
      }),
      {
        config,
        callers: async () => ({ status: 'verified', workload: actor }),
        keys: async () => ({ status: 'found', key }),
        sign,
        connectionString: db.url('uts_app_a'),
        ctx: context,
        ports: authorityFixture.ports,
        publish: async entries => {
          published.push([...entries]);
          return 'published';
        },
      }
    );
  const issue = { action: 'issue', admission, binding } as const;
  const first = await call(issue);
  expect(first.status).toBe(200);
  const lease = WorktreeGrantLeaseSchema.parse(await first.json());
  const retryResponse = await call(issue);
  expect(retryResponse.status).toBe(200);
  const retry = WorktreeGrantLeaseSchema.parse(await retryResponse.json());
  expect(retry.destination).toEqual(lease.destination);
  expect(retry.deadline).toBe(lease.deadline);
  const payload = await verify(lease.token, Math.floor(Date.now() / 1000), actor);
  expect(payload.scope).toBe(WORKTREE_RUNTIME_SCOPE);
  expect(payload.sid).toBe(binding.grantId);
  expect(payload.target).toBe(
    `${binding.destinationSessionId}:${binding.destinationKiloSessionId}`
  );
  const renew = { action: 'renew', binding } as const;
  const renewed = await call(renew);
  expect(renewed.status).toBe(200);
  const refreshed = WorktreeGrantLeaseSchema.parse(await renewed.json());
  expect(refreshed.destination).toEqual(lease.destination);
  expect(await verify(refreshed.token, Math.floor(Date.now() / 1000), actor)).toMatchObject({
    sub: account,
    sid: binding.grantId,
    target: payload.target,
  });
  // A personal grant has no organization catalog to read.
  expect((await call({ ...renew, audience: 'kilo-api' })).status).toBe(403);
  expect(
    (await call({ ...renew, binding: { ...binding, allocationId: randomUUID() } })).status
  ).toBe(403);
  await owner.query(
    "UPDATE uts.browser_sessions SET status='revoked', revoked_at=now(), revoke_reason='sign_out' WHERE id=$1",
    [session]
  );
  expect((await call(renew)).status).toBe(403);
  expect((await call(issue)).status).toBe(403);
  // Revoking the grant publishes its id, the issued bearer's `sid`, to the revocation feed before
  // it answers, so every receiver refuses that bearer before it expires.
  expect(published).toEqual([]);
  expect((await call({ action: 'revoke', binding })).status).toBe(204);
  expect(published).toMatchObject([[{ kind: 'workflow_grant', id: binding.grantId }]]);
  const reader = await db.connect('uts_app_a');
  try {
    const feed = await readFeedEntries(new IdentityStore(reader), { kind: 'all' });
    if (feed.status !== 'read') throw new Error(feed.status);
    const list = RevocationListWireSchema.parse(JSON.parse(serializeList(feed.entries).text));
    expect(list.revoked_sids).toContain(payload.sid);
  } finally {
    await reader.end();
  }
});

it('mints the organization catalog read only for a live organization worktree grant', async () => {
  const account = await insertAccount(owner);
  const session = await insertBrowserSession(owner, account);
  const orgId = randomUUID();
  await owner.query(
    `UPDATE uts.browser_sessions
       SET handle_hash=$2, handle_issued_at=now(), handle_auth_time=now(), handle_amr='{oauth}'
     WHERE id=$1`,
    [session, randomHash()]
  );
  authorityFixture.member(account, orgId, 'member');
  const binding: WorktreeGrantBinding = {
    grantId: randomUUID(),
    ownerId: account,
    organizationId: orgId,
    sourceSessionId: `workspace_${randomUUID()}`,
    sourceKiloSessionId: `ses_${randomUUID()}`,
    destinationSessionId: `workspace_${randomUUID()}`,
    destinationKiloSessionId: `ses_${randomUUID()}`,
    worktreeId: `worktree_${randomUUID()}`,
    operationKey: randomUUID(),
    allocationId: randomUUID(),
    payer: { type: 'organization', organizationId: orgId },
  };
  const issueAt = Math.floor(Date.now() / 1000);
  const admission = await new SignJWT({
    iss: config.endpoints.issuer,
    aud: actor,
    sub: account,
    org: orgId,
    client_id: 'kilo-web',
    scope: WORKTREE_CHAT_SCOPE,
    sid: session,
    jti: randomUUID(),
    iat: issueAt,
    exp: issueAt + 60,
    env: environment,
  })
    .setProtectedHeader({ alg: 'EdDSA', typ: 'at+jwt', kid })
    .sign(keyPair.privateKey);
  const call = (request: WorktreeGrantRequest) =>
    handleWorktreeRuntimeGrant(
      new Request(`${config.endpoints.issuer}${WORKTREE_GRANT_PATH}`, {
        method: 'POST',
        body: JSON.stringify(request),
      }),
      {
        config,
        callers: async () => ({ status: 'verified', workload: actor }),
        keys: async () => ({ status: 'found', key }),
        sign,
        connectionString: db.url('uts_app_a'),
        ctx: context,
        ports: authorityFixture.ports,
        publish: async () => 'published',
      }
    );
  expect((await call({ action: 'issue', admission, binding })).status).toBe(200);
  const renew = { action: 'renew', binding, audience: 'kilo-api' } as const;
  const response = await call(renew);
  expect(response.status).toBe(200);
  const lease = WorktreeGrantLeaseSchema.parse(await response.json());
  const now = Math.floor(Date.now() / 1000);
  const payload = await verify(lease.token, now, 'kilo-api');
  expect(payload.scope).toBe('kilo-api:runtime-organization-models.read');
  expect(payload.org).toBe(orgId);
  expect(payload.act).toEqual({ sub: actor });
  expect(payload.workflow_root).toBe(session);
  expect(payload.exp - payload.iat).toBeLessThanOrEqual(120);
  // Another allocation, or the same one after the parent session ends, mints nothing.
  expect(
    (await call({ ...renew, binding: { ...binding, allocationId: randomUUID() } })).status
  ).toBe(403);
  await owner.query(
    "UPDATE uts.browser_sessions SET status='revoked', revoked_at=now(), revoke_reason='sign_out' WHERE id=$1",
    [session]
  );
  expect((await call(renew)).status).toBe(403);
});

it('derives and verifies only the exact sidebar operation from a signed live workspace grant', async () => {
  const account = await insertAccount(owner);
  // A browser session whose handle predates the first admission by a few seconds, so a later
  // sign-in can admit at a strictly later time within this test.
  const signIn = async (age: string) => {
    const id = await insertBrowserSession(owner, account);
    await owner.query(
      `UPDATE uts.browser_sessions
         SET handle_hash=$2, handle_issued_at=now() - $3::interval, handle_auth_time=now(),
             handle_amr='{oauth}'
       WHERE id=$1`,
      [id, randomHash(), age]
    );
    return id;
  };
  const sessionId = await signIn('10 seconds');
  const issueAt = Math.floor(Date.now() / 1000);
  const parent = {
    workspaceSessionId: `workspace_${randomUUID()}`,
    worktreeId: `worktree_${randomUUID()}`,
    ownerId: account,
    organizationId: null,
    grantId: randomUUID(),
    authorizationId: randomUUID(),
    deadline: issueAt + 120,
  };
  const app = await db.connect('uts_app_a');
  await expect(
    app.query(
      `INSERT INTO uts.workspace_sidebar_grants
      (id, authorization_id, account_id, browser_session_id, subject_issued_at, subject_kid, parent_binding, expires_at)
     VALUES ($1, $2, $3, $4, now(), $5, $6, to_timestamp($7))`,
      [
        parent.grantId,
        parent.authorizationId,
        account,
        sessionId,
        kid,
        {
          ...parent,
          ownerId: `other-${randomUUID()}`,
        },
        parent.deadline,
      ]
    )
  ).rejects.toMatchObject({ code: '23514', constraint: 'sidebar_grant_binding_coherent' });
  const admit = (session: string, iat: number) =>
    new SignJWT({
      iss: config.endpoints.issuer,
      aud: actor,
      sub: account,
      client_id: 'kilo-web',
      scope: WORKSPACE_PARENT_SCOPE,
      sid: session,
      jti: randomUUID(),
      iat,
      exp: iat + 60,
      env: environment,
    })
      .setProtectedHeader({ alg: 'EdDSA', typ: 'at+jwt', kid })
      .sign(keyPair.privateKey);
  const admission = await admit(sessionId, issueAt - 5);
  const call = (request: unknown) =>
    handleWorkspaceSidebarGrant(
      new Request(`${config.endpoints.issuer}${SIDEBAR_GRANT_PATH}`, {
        method: 'POST',
        body: JSON.stringify(SidebarGrantRequestSchema.parse(request)),
      }),
      {
        config,
        callers: async () => ({ status: 'verified', workload: actor }),
        keys: async () => ({ status: 'found', key }),
        sign,
        connectionString: db.url('uts_app_a'),
        ctx: context,
        ports: authorityFixture.ports,
        publish: async () => 'published',
      }
    );
  expect((await call({ action: 'register', parent, admission })).status).toBe(204);
  const operation = {
    type: 'move',
    childSessionId: `workspace_${randomUUID()}`,
    worktreeId: parent.worktreeId,
  };
  const derived = await call({ action: 'derive', parent, operation });
  expect(derived.status).toBe(200);
  const { token: proof } = SidebarGrantProofSchema.parse(await derived.json());
  expect(await verify(proof, Math.floor(Date.now() / 1000), actor)).toMatchObject({
    sub: account,
    sid: parent.grantId,
    target: `${parent.workspaceSessionId}:${parent.authorizationId}:${operation.childSessionId}:${operation.worktreeId}`,
  });
  const request = { action: 'verify', parent, operation, proof };
  expect((await call(request)).status).toBe(204);
  // A removed signing key: the isolate's cached key set still serves it, the store refuses it.
  await owner.query('INSERT INTO uts.runtime_delegation_revoked_keys (kid) VALUES ($1)', [kid]);
  try {
    expect((await call(request)).status).toBe(403);
  } finally {
    await owner.query('DELETE FROM uts.runtime_delegation_revoked_keys WHERE kid = $1', [kid]);
  }
  expect((await call(request)).status).toBe(204);
  // A proof that lapses while the identity store answers is refused: the first clock read is
  // the handler's admission time, every later read is past the proof's expiry.
  const { exp } = UtsAccessTokenClaimsSchema.parse(decodeJwt(proof));
  const clock = vi
    .spyOn(Date, 'now')
    .mockReturnValueOnce((exp - 1) * 1000)
    .mockReturnValue((exp + 1) * 1000);
  try {
    expect((await call(request)).status).toBe(403);
  } finally {
    clock.mockRestore();
  }
  expect((await call({ ...request, operation: { type: 'list' } })).status).toBe(403);
  expect(
    (
      await call({
        ...request,
        operation: { ...operation, worktreeId: `worktree_${randomUUID()}` },
      })
    ).status
  ).toBe(403);
  expect(
    (await call({ ...request, parent: { ...parent, authorizationId: randomUUID() } })).status
  ).toBe(403);
  // The browser that registered the grant signs out: the grant stops deriving, and that
  // browser's own admission cannot register it again.
  await owner.query(
    "UPDATE uts.browser_sessions SET status='revoked', revoked_at=now(), revoke_reason='sign_out' WHERE id=$1",
    [sessionId]
  );
  expect((await call({ action: 'derive', parent, operation })).status).toBe(403);
  expect((await call({ action: 'register', parent, admission })).status).toBe(403);
  // A fresh admission from a new live browser session of the same owner renews the identical
  // binding; a different binding on the same grant id cannot ride on it.
  const renewed = await signIn('2 seconds');
  const fresh = await admit(renewed, issueAt);
  const mismatched = { ...parent, deadline: issueAt + 600 };
  const refused = await call({ action: 'register', parent: mismatched, admission: fresh });
  expect(refused.status).toBe(403);
  expect((await call({ action: 'derive', parent, operation })).status).toBe(403);
  expect((await call({ action: 'register', parent, admission: fresh })).status).toBe(204);
  expect((await call({ action: 'derive', parent, operation })).status).toBe(200);
  const stored = await owner.query<{ browser_session_id: string; expires_at: Date }>(
    'SELECT browser_session_id, expires_at FROM uts.workspace_sidebar_grants WHERE id=$1',
    [parent.grantId]
  );
  expect(stored.rows[0]?.browser_session_id).toBe(renewed);
  expect(stored.rows[0]?.expires_at.getTime()).toBeLessThanOrEqual(parent.deadline * 1000);
  // The old admission cannot move the source back.
  expect((await call({ action: 'register', parent, admission })).status).toBe(403);
  const shortened = await owner.query<{ expires_at: Date }>(
    `UPDATE uts.workspace_sidebar_grants SET expires_at = expires_at - interval '1 minute'
     WHERE id=$1 RETURNING expires_at`,
    [parent.grantId]
  );
  expect((await call({ action: 'register', parent, admission: fresh })).status).toBe(204);
  const replayed = await owner.query<{ expires_at: Date }>(
    'SELECT expires_at FROM uts.workspace_sidebar_grants WHERE id=$1',
    [parent.grantId]
  );
  expect(replayed.rows[0]?.expires_at).toEqual(shortened.rows[0]?.expires_at);
  await owner.query(
    "UPDATE uts.browser_sessions SET status='revoked', revoked_at=now(), revoke_reason='sign_out' WHERE id=$1",
    [renewed]
  );
  expect((await call({ action: 'derive', parent, operation })).status).toBe(403);
  expect((await call({ action: 'register', parent, admission: fresh })).status).toBe(403);
  expect((await call({ action: 'revoke', parent })).status).toBe(204);
  expect((await call(request)).status).toBe(403);
  expect((await call({ action: 'derive', parent, operation })).status).toBe(403);
});

it('registers one distinct bot workspace lease and rechecks the live consent on renewal', async () => {
  const account = await insertAccount(owner);
  const session = await insertBrowserSession(owner, account);
  const app = await db.connect('uts_app_a');
  const hash = randomHash();
  const target = `installation:${randomUUID()}`;
  const launchScope = 'cloud-agent-next:slack.session.launch';
  await owner.query(
    `UPDATE uts.browser_sessions SET handle_hash=$2, handle_issued_at=now(), handle_auth_time=now(),
      handle_amr='{oauth}' WHERE id=$1`,
    [session, hash]
  );
  const grant = await enroll({
    hash,
    purpose: 'slack-bot',
    actor: 'web',
    scope: launchScope,
    org: null,
    kind: 'installation',
    audience: 'kilo-api',
    target,
    principal: 'session',
  });
  const id = randomUUID();
  const workspace = `workspace_${id}`;
  const botDeadline = now + runtimeAuthorizationMaximumLifetimeMs('cloud-agent-next') / 1000;
  const publish = vi.fn(async () => 'published' as const);
  let current = true;
  let linkUnavailable = false;
  const validateLink = vi.fn<BotRuntime['validateLink']>(async link => {
    if (linkUnavailable) return 'unavailable';
    return current &&
      link.grantId === grant &&
      link.subject === account &&
      link.purpose === 'slack-bot' &&
      link.target === target &&
      link.organizationId === null
      ? 'valid'
      : 'invalid';
  });
  const botRuntime: BotRuntime = {
    config,
    sign,
    publish,
    store: botRuntimeDelegations(db.url('uts_app_a'), context, authorityFixture.ports),
    validateLink,
  };
  async function register({
    scope = launchScope,
    cutoff = botDeadline,
    sessionId = workspace,
    jti = id,
    bundle = cachedBundle,
  } = {}) {
    const launch = await new SignJWT({
      iss: config.endpoints.issuer,
      aud: 'cloud-agent-next',
      sub: account,
      sid: grant,
      client_id: 'kilo-web',
      jti,
      scope,
      target,
      workflow_grant: true,
      act: { sub: 'web' },
      req: 'web',
      iat: now,
      exp: now + 60,
      env: environment,
    })
      .setProtectedHeader({ alg: 'EdDSA', typ: 'at+jwt', kid })
      .sign(keyPair.privateKey);
    return issueBotRuntime(
      new Request(`${config.endpoints.issuer}${UTS_BOT_RUNTIME_ISSUE_PATH}`, {
        method: 'POST',
        headers: { Authorization: 'Bearer workspace.fixture' },
        body: JSON.stringify({
          launch_token: launch,
          session_id: sessionId,
          session_deadline: cutoff,
        }),
      }),
      botRuntime,
      {
        callers: async (header, scope) =>
          header === 'Bearer workspace.fixture' && scope === UTS_BOT_RUNTIME_ISSUE_SCOPE
            ? { status: 'verified', workload: actor }
            : { status: 'invalid' },
        keys: async () => ({ status: 'found', key }),
        pepper: delegationId => pepper(delegationId, bundle),
        windows: newExchangeWindows(),
        now: () => now * 1000,
      }
    );
  }

  await invalidGrant(await register({ scope: 'cloud-agent-next:slack.session.continue' }));
  await invalidGrant(await register({ sessionId: `workspace_${randomUUID()}` }));
  const rootProof = await pepper(grant);
  if (rootProof === null) throw new Error('missing test pepper');
  expect(
    await botRuntime.store.register({
      environment,
      id: grant,
      scope: launchScope,
      issuedAt: new Date(now * 1000),
      kid,
      deadline: new Date(botDeadline * 1000),
      pepper: rootProof,
      link: BotRuntimeLinkSchema.parse({
        grantId: grant.toUpperCase(),
        subject: account,
        organizationId: null,
        purpose: 'slack-bot',
        target,
      }),
    })
  ).toEqual({ status: 'invalid_grant' });
  const first = await register();
  expect(first.status).toBe(200);
  const reply = TokenExchangeResponseSchema.parse(await first.json());
  expect(reply.delegation_id).toBe(id);
  expect(await verify(reply.access_token, now)).toMatchObject({
    sub: account,
    sid: id,
    workflow_root: grant,
    bot_purpose: 'slack-bot',
    bot_provider: 'slack',
    target: workspace,
    scope: KILO_GATEWAY_INFERENCE_SCOPE,
    act: { sub: 'cloud-agent-next' },
    exp: now + 300,
  });
  const compareLiveLease = async () =>
    withIdentityStore(db.url('uts_app_a'), context, store =>
      store.transaction(tx => liveBotRuntimeLease(tx, environment, id, null))
    );
  expect(await compareLiveLease()).toMatchObject({ grantId: grant, subject: account, target });
  await expect(
    app.query('UPDATE uts.bot_runtime_delegations SET id = id WHERE id = $1', [id])
  ).rejects.toMatchObject({ code: '42501' });
  await expect(
    app.query(
      'UPDATE uts.runtime_delegation_pepper_generations SET generation = generation WHERE environment = $1',
      [environment]
    )
  ).rejects.toMatchObject({ code: '42501' });
  const reader = await db.connect('uts_app_b');
  const {
    rows: [{ pid }],
  } = await reader.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
  const rotation = await db.connectAsOwner();
  await rotation.query('BEGIN');
  await rotation.query(
    'UPDATE uts.runtime_delegation_pepper_generations SET generation = generation + 1 WHERE environment = $1',
    [environment]
  );
  const pending = new IdentityStore(reader).transaction(tx =>
    liveBotRuntimeLease(tx, environment, id, null)
  );
  try {
    await expect
      .poll(
        async () => {
          const { rowCount } = await owner.query(
            'SELECT 1 FROM pg_locks WHERE pid = $1 AND NOT granted',
            [pid]
          );
          return rowCount;
        },
        { timeout: 750, interval: 10 }
      )
      .toBe(1);
  } finally {
    await rotation.query('ROLLBACK');
  }
  expect(await pending).toMatchObject({ grantId: grant, subject: account });
  const retry = await register();
  expect(TokenExchangeResponseSchema.parse(await retry.json()).delegation_id).toBe(id);
  await invalidGrant(await register({ cutoff: botDeadline + 1 }));
  await invalidGrant(await register({ cutoff: botDeadline - 1 }));

  current = false;
  await invalidGrant(await act(id, { botRuntime }));
  current = true;
  const renewal = await act(id, { botRuntime });
  expect(renewal.status).toBe(200);
  const renewed = TokenExchangeResponseSchema.parse(await renewal.json());
  expect(await verify(renewed.access_token, now + 90)).toMatchObject({
    sub: account,
    sid: id,
    workflow_root: grant,
    bot_purpose: 'slack-bot',
    bot_provider: 'slack',
    target: workspace,
    exp: now + 390,
  });
  expect((await act(id, { operation: 'revoke', botRuntime })).status).toBe(204);
  expect(publish).toHaveBeenCalledWith([expect.objectContaining({ kind: 'workflow_grant', id })]);
  const initialFeedBatch = publish.mock.calls[0];
  publish.mockClear();
  expect((await act(id, { operation: 'revoke', botRuntime })).status).toBe(204);
  expect(publish.mock.calls).toEqual([initialFeedBatch]);
  await expect(
    app.query('UPDATE uts.bot_runtime_delegations SET revoked_at = NULL WHERE id = $1', [id])
  ).rejects.toHaveProperty('code', expect.stringMatching(/^(23514|42501)$/));
  await invalidGrant(await act(id, { botRuntime }));
  expect(await compareLiveLease()).toBeNull();
  await invalidGrant(await register());

  // With the Cloud Agent runtime selector off, a lease still stops; it cannot renew.
  const botOnlyId = randomUUID();
  expect((await register({ jti: botOnlyId, sessionId: `workspace_${botOnlyId}` })).status).toBe(
    200
  );
  publish.mockClear();
  await invalidGrant(await act(botOnlyId, { botRuntime, disabled: true }));
  expect(
    (
      await act(botOnlyId, {
        operation: 'revoke',
        botRuntime,
        disabled: true,
      })
    ).status
  ).toBe(204);
  expect(publish).toHaveBeenCalledWith([
    expect.objectContaining({ kind: 'workflow_grant', id: botOnlyId }),
  ]);
  await invalidGrant(await act(botOnlyId, { botRuntime }));

  // An id an earlier revocation names never registers: its own would leave no new feed entry.
  // This one has left the feed; the stamp trigger would make any inserted row live again.
  const reusedId = randomUUID();
  await owner.query('ALTER TABLE uts.revocations DISABLE TRIGGER revocations_stamp');
  try {
    await owner.query(
      `INSERT INTO uts.revocations (kind, subject_id, revoked_at, feed_expires_at)
       VALUES ('workflow_grant', $1, now() - interval '30 minutes', now() - interval '10 minutes')`,
      [reusedId]
    );
  } finally {
    await owner.query('ALTER TABLE uts.revocations ENABLE TRIGGER revocations_stamp');
  }
  await invalidGrant(await register({ jti: reusedId, sessionId: `workspace_${reusedId}` }));

  const stoppedId = randomUUID();
  publish.mockClear();
  const ordinary = await issue();
  expect((await act(ordinary.id, { operation: 'revoke', botRuntime })).status).toBe(204);
  expect(
    (
      await owner.query('SELECT 1 FROM uts.bot_runtime_stops WHERE environment = $1 AND id = $2', [
        environment,
        ordinary.id,
      ])
    ).rowCount
  ).toBe(0);
  expect((await act(grant, { operation: 'revoke', botRuntime })).status).toBe(204);
  const otherEnvId = randomUUID();
  expect(await botRuntime.store.revoke({ environment: 'production', id: otherEnvId })).toEqual({
    entries: [],
  });
  expect((await register({ jti: otherEnvId, sessionId: `workspace_${otherEnvId}` })).status).toBe(
    200
  );
  const stoppedLaunch = { jti: stoppedId, sessionId: `workspace_${stoppedId}` };
  await owner.query('BEGIN');
  await owner.query(
    `SELECT pg_advisory_xact_lock(hashtextextended('bot_runtime:' || $1 || ':' || $2::uuid::text, 0))`,
    [environment, stoppedId]
  );
  await owner.query(
    `INSERT INTO uts.bot_runtime_stops (environment, id, expires_at)
     VALUES ($1, $2, now() + interval '20 minutes')`,
    [environment, stoppedId]
  );
  const launchWaitingForStop = register(stoppedLaunch);
  try {
    await waitForAppLock('advisory');
    await owner.query('COMMIT');
  } finally {
    await owner.query('ROLLBACK');
  }
  await invalidGrant(await launchWaitingForStop);
  expect((await act(stoppedId, { operation: 'revoke', botRuntime })).status).toBe(204);
  await invalidGrant(await act(ordinary.id, { botRuntime }));
  expect(publish).not.toHaveBeenCalled();
  expect(
    (
      await owner.query(
        `SELECT subject_id FROM uts.revocations WHERE kind = 'workflow_grant' AND subject_id = ANY($1::text[])`,
        [[ordinary.id, grant, stoppedId, otherEnvId]]
      )
    ).rows
  ).toEqual([]);
  // Only the personal lease the Cloud Agent store held publishes a `runtime_lease` entry; the bot
  // runtime ids revoked through the same route add none.
  expect(
    (
      await owner.query(
        `SELECT subject_id FROM uts.revocations WHERE kind = 'runtime_lease' AND subject_id = ANY($1::text[])`,
        [[ordinary.id, id, botOnlyId, grant, stoppedId, otherEnvId]]
      )
    ).rows
  ).toEqual([{ subject_id: ordinary.id }]);
  await invalidGrant(await register({ jti: stoppedId, sessionId: `workspace_${stoppedId}` }));
  await owner.query('UPDATE uts.bot_runtime_stops SET expires_at = now() WHERE id = $1', [
    stoppedId,
  ]);
  expect(
    await withIdentityStore(db.url('uts_app_a'), context, store =>
      maintainRows(store, 'bot_runtime_delegations')
    )
  ).toContainEqual({ kind: 'bot_runtime_stops', deleted: 1 });

  const oldId = randomUUID();
  expect((await register({ jti: oldId, sessionId: `workspace_${oldId}` })).status).toBe(200);
  try {
    await owner.query('SELECT uts.advance_runtime_delegation_pepper($1, 1)', [environment]);
    validateLink.mockClear();
    linkUnavailable = true;
    await invalidGrant(await act(oldId, { botRuntime, bundle: cachedBundle }));
    await invalidGrant(await act(oldId, { botRuntime, bundle: rotatedBundle }));
    expect(validateLink).not.toHaveBeenCalled();
    linkUnavailable = false;
    const newId = randomUUID();
    expect(
      (await register({ jti: newId, sessionId: `workspace_${newId}`, bundle: rotatedBundle }))
        .status
    ).toBe(200);
    const stale = await act(newId, { botRuntime, bundle: cachedBundle });
    expect(stale.status).toBe(503);
    expect(await stale.json()).toEqual({ error: 'temporarily_unavailable' });
    expect((await act(newId, { botRuntime, bundle: rotatedBundle })).status).toBe(200);
  } finally {
    await owner.query(
      'UPDATE uts.runtime_delegation_pepper_generations SET generation = 1 WHERE environment = $1',
      [environment]
    );
  }
});

it.each(
  (
    [
      {
        actor: 'security-auto-analysis',
        scope: 'cloud-agent-next:security-analysis.control',
        purpose: 'security-auto-analysis',
        audience: 'security-auto-analysis',
        kind: 'run',
        principal: 'security_actor',
        root: true,
        organization: false,
      },
      {
        actor: 'kilo-code-review-worker',
        scope: 'cloud-agent-next:review-session.start',
        purpose: 'code-review',
        audience: 'code-review',
        kind: 'installation',
        principal: 'session',
        root: true,
        organization: true,
      },
      {
        actor: 'cloudflare-webhook-agent-ingest',
        scope: 'cloud-agent-next:webhook.personal.execute',
        purpose: 'webhook-trigger',
        audience: 'webhook-agent-ingest',
        kind: 'installation',
        principal: 'session',
        root: false,
        organization: false,
      },
    ] as const satisfies readonly {
      actor: string;
      scope: string;
      purpose: string;
      audience: string;
      kind: 'run' | 'installation';
      principal: 'security_actor' | 'session';
      root: boolean;
      organization: boolean;
    }[]
  ).flatMap(job => [
    { ...job, stopDuringIssue: false },
    { ...job, stopDuringIssue: true },
  ])
)('leases an exact $purpose workspace (Stop during issue: $stopDuringIssue)', async job => {
  const account = await insertAccount(owner);
  const browser = await insertBrowserSession(owner, account);
  const hash = randomHash();
  const org = job.organization ? randomUUID() : null;
  if (org) {
    authorityFixture.member(account, org, 'owner');
  }
  await owner.query(
    `UPDATE uts.browser_sessions SET handle_hash=$2, handle_issued_at=now(), handle_auth_time=now(),
      handle_amr='{oauth}' WHERE id=$1`,
    [browser, hash]
  );
  const target =
    job.kind === 'run'
      ? `finding:${randomUUID()}:${'a'.repeat(64)}`
      : job.root
        ? `review-attempt:${randomUUID()}`
        : `user/${account}/run-trigger`;
  const rootTarget =
    job.kind === 'run'
      ? `security-config:${randomUUID()}`
      : `review-installation:${randomUUID()}:1234`;
  const enrollment = await enroll({
    hash,
    purpose: job.purpose,
    actor: job.actor,
    scope: job.scope,
    org,
    kind: job.root ? 'root' : job.kind,
    audience: job.audience,
    target: job.root ? rootTarget : target,
    principal: job.principal,
  });
  const grant = job.root
    ? await workSources(db.url('uts_app_a'), context, authorityFixture.ports).derive({
        environment,
        grantId: enrollment,
        actor: job.actor,
        rule: exchangeRule(job.actor, job.kind, job.scope),
        target,
      })
    : enrollment;
  if (!grant) throw new Error('test attempt refused');
  const requestId = job.root ? undefined : randomUUID();
  const binding = AutomationRuntimeSourceSchema.parse({
    scope: job.scope,
    grantId: grant,
    subject: account,
    organizationId: org,
    target,
    ...(job.root ? { rootGrantId: enrollment } : { requestId }),
  });
  const workspace = await automationWorkspaceId(binding);
  const id = workspace.slice('workspace_'.length);
  const store = botRuntimeDelegations(db.url('uts_app_a'), context, authorityFixture.ports);
  let valid = true;
  const admissionEntered = Promise.withResolvers<void>();
  const releaseAdmission = Promise.withResolvers<void>();
  const signRuntime = vi.fn(sign);
  const publish = vi.fn<BotRuntime['publish']>().mockResolvedValue('published');
  const botRuntime: BotRuntime = {
    config,
    sign: signRuntime,
    publish,
    store,
    validateLink: async () => 'invalid',
    validateAutomation: async (source, sessionId) => {
      if (job.stopDuringIssue) {
        admissionEntered.resolve();
        await releaseAdmission.promise;
      }
      return valid &&
        source.grantId === grant &&
        source.target === target &&
        source.subject === account &&
        source.organizationId === org &&
        sessionId === workspace
        ? 'valid'
        : 'invalid';
    },
  };
  const cutoff = now + 900;
  async function register(sessionId = workspace, sessionDeadline = cutoff) {
    const launch = await new SignJWT({
      iss: config.endpoints.issuer,
      aud: 'cloud-agent-next',
      sub: account,
      sid: grant,
      client_id: 'kilo-web',
      jti: randomUUID(),
      scope: job.scope,
      target,
      workflow_grant: true,
      act: { sub: job.actor },
      req: job.actor,
      iat: now,
      exp: now + 60,
      env: environment,
      ...(job.root ? { workflow_root: enrollment } : {}),
      ...(org ? { org } : {}),
    })
      .setProtectedHeader({ alg: 'EdDSA', typ: 'at+jwt', kid })
      .sign(keyPair.privateKey);
    return issueBotRuntime(
      new Request(`${config.endpoints.issuer}${UTS_BOT_RUNTIME_ISSUE_PATH}`, {
        method: 'POST',
        headers: { Authorization: 'Bearer workspace.fixture' },
        body: JSON.stringify({
          launch_token: launch,
          session_id: sessionId,
          session_deadline: sessionDeadline,
          ...(requestId ? { request_id: requestId } : {}),
        }),
      }),
      botRuntime,
      {
        callers: async () => ({ status: 'verified', workload: actor }),
        keys: async () => ({ status: 'found', key }),
        pepper: delegationId => pepper(delegationId, cachedBundle),
        windows: newExchangeWindows(),
        now: () => now * 1000,
      }
    );
  }
  await invalidGrant(await register(`workspace_${randomUUID()}`));
  const revokeAfterRollback = () =>
    act(id, {
      operation: 'revoke',
      botRuntime: {
        config,
        sign: signRuntime,
        publish,
        store: botRuntimeDelegations(db.url('uts_app_a'), context, authorityFixture.ports),
        validateLink: async () => 'invalid',
      },
    });
  if (job.stopDuringIssue) {
    const pending = register();
    await Promise.race([
      admissionEntered.promise,
      pending.then(() => {
        throw new Error('registration finished before the admission fence');
      }),
    ]);
    try {
      expect((await revokeAfterRollback()).status).toBe(204);
    } finally {
      releaseAdmission.resolve();
    }
    await invalidGrant(await pending);
    await invalidGrant(await register());
    expect(publish).not.toHaveBeenCalled();
    await invalidGrant(await act(id, { botRuntime }));
    return;
  }
  const live = await register();
  expect(live.status).toBe(200);
  const delivery = TokenExchangeResponseSchema.parse(await live.json());
  const claims = await verify(delivery.access_token, now);
  expect(claims).toMatchObject({
    sid: id,
    target: workspace,
    sub: account,
    scope: KILO_GATEWAY_INFERENCE_SCOPE,
    workflow_root: enrollment,
  });
  expect(claims.org ?? null).toBe(org);
  expect(claims.workflow_source).toBe(job.root ? grant : undefined);
  expect((await register()).status).toBe(200);
  await invalidGrant(await register(workspace, cutoff + 1));
  valid = false;
  await invalidGrant(await act(id, { botRuntime }));
  valid = true;
  expect((await act(id, { botRuntime })).status).toBe(200);
  if (job.root) {
    const proof = await pepper(id);
    if (proof === null) throw new Error('missing test pepper');
    await owner.query('BEGIN');
    await owner.query(
      `UPDATE uts.workflow_grants SET status = 'revoked', revoked_at = now() WHERE id = $1`,
      [enrollment]
    );
    const renewal = store.issue({
      id,
      environment,
      pepper: proof,
      issuedAt: new Date(now * 1000),
    });
    try {
      await waitForAppLock('transactionid');
      await owner.query('COMMIT');
    } finally {
      await owner.query('ROLLBACK');
    }
    expect(await renewal).toBeNull();
  }
  const disabledSigner = vi.fn(sign);
  const disabledAutomation: BotRuntime = {
    config,
    sign: disabledSigner,
    publish: botRuntime.publish,
    store: botRuntimeDelegations(db.url('uts_app_a'), context, authorityFixture.ports),
    validateLink: async () => 'valid',
  };
  await invalidGrant(await act(id, { botRuntime: disabledAutomation }));
  expect(disabledSigner).not.toHaveBeenCalled();
  signRuntime.mockClear();
  expect((await revokeAfterRollback()).status).toBe(204);
  expect(publish).toHaveBeenLastCalledWith([
    expect.objectContaining({ kind: 'workflow_grant', id }),
  ]);
  await invalidGrant(await register());
  await invalidGrant(await act(id, { botRuntime }));
  expect(signRuntime).not.toHaveBeenCalled();
});

it('binds Discord tickets to the admitted run and never extends its authority', async () => {
  const subject = `oauth/test-${'x'.repeat(250 - 'oauth/test-'.length)}${randomUUID().slice(0, 5)}`;
  await owner.query('INSERT INTO uts.accounts (id, primary_email) VALUES ($1, $2)', [
    subject,
    `${randomUUID()}@example.invalid`,
  ]);
  const browser = await insertBrowserSession(owner, subject);
  const handle = randomHash();
  const installation = `installation:${randomUUID()}`;
  const scope = 'cloud-agent-next:discord.session.launch';
  await owner.query(
    `UPDATE uts.browser_sessions SET handle_hash=$2, handle_issued_at=now(), handle_auth_time=now(), handle_amr='{oauth}' WHERE id=$1`,
    [browser, handle]
  );
  const grant = await enroll({
    hash: handle,
    purpose: 'discord-bot',
    actor: 'web',
    scope,
    org: null,
    kind: 'installation',
    audience: 'kilo-api',
    target: installation,
    principal: 'session',
  });
  const runId = randomUUID();
  const launchTime = Math.floor(Date.now() / 1000);
  const absoluteDeadline =
    launchTime + runtimeAuthorizationMaximumLifetimeMs('cloud-agent-next') / 1000;
  const signedLaunch = await new SignJWT({
    iss: config.endpoints.issuer,
    aud: 'cloud-agent-next',
    sub: subject,
    sid: grant,
    client_id: 'kilo-web',
    jti: runId,
    scope,
    target: installation,
    workflow_grant: true,
    act: { sub: 'web' },
    req: 'web',
    iat: launchTime,
    exp: launchTime + 60,
    env: environment,
  })
    .setProtectedHeader({ alg: 'EdDSA', typ: 'at+jwt', kid })
    .sign(keyPair.privateKey);
  const stsKid = 'discord-stream-fixture';
  const { serviceTokens } = deployedStsCallers(config, context, () => async () => ({
    body: { keys: [{ ...publicJwk, kid: stsKid, alg: 'EdDSA', use: 'sig' }] },
    age: null,
    oldestAge: null,
  }));
  async function request(path: string, stsScope: string, workload: string, body: object) {
    const authorization = await new SignJWT({
      client_id: workload,
      req: workload,
      scope: stsScope,
      env: 'development',
    })
      .setProtectedHeader({ alg: 'EdDSA', typ: 'at+jwt', kid: stsKid })
      .setIssuer(LOCAL_STS_ISSUER)
      .setAudience('uts')
      .setSubject(`service:${workload}`)
      .setJti(randomUUID())
      .setIssuedAt()
      .setExpirationTime('1m')
      .sign(keyPair.privateKey);
    return new Request(new URL(path, config.endpoints.issuer), {
      method: 'POST',
      headers: { Authorization: `Bearer ${authorization}` },
      body: JSON.stringify(body),
    });
  }
  const runtime = botRuntimeDelegations(db.url('uts_app_a'), context, authorityFixture.ports);
  const lease = await issueBotRuntime(
    await request(UTS_BOT_RUNTIME_ISSUE_PATH, UTS_BOT_RUNTIME_ISSUE_SCOPE, actor, {
      launch_token: signedLaunch,
      session_id: `workspace_${runId}`,
      session_deadline: absoluteDeadline,
    }),
    {
      config,
      store: runtime,
      sign,
      publish: async () => 'published',
      validateLink: async link =>
        link.grantId === grant && link.subject === subject && link.target === installation
          ? 'valid'
          : 'invalid',
    },
    {
      callers: serviceTokens,
      keys: async () => ({ status: 'found', key }),
      pepper,
      windows: newExchangeWindows(),
      now: () => launchTime * 1000,
    }
  );
  expect(lease.status).toBe(200);
  const expectedLink = {
    grantId: grant,
    subject,
    target: installation,
    purpose: 'discord-bot',
    organizationId: null,
  };
  let liveLink: 'valid' | 'invalid' | 'unavailable' = 'valid';
  async function call(
    path: keyof typeof DISCORD_RUN_STREAM_PATHS,
    body: object,
    workload = 'cloud-agent-next'
  ) {
    return handleDiscordStream(
      await request(path, DISCORD_RUN_STREAM_PATHS[path], workload, body),
      path,
      config,
      db.url('uts_app_a'),
      context,
      serviceTokens,
      async link => {
        expect(link).toEqual(expectedLink);
        return liveLink;
      },
      authorityFixture.ports
    );
  }
  const register = '/internal/discord-stream/register';
  const issueTicket = '/internal/discord-stream/issue';
  const redeem = '/internal/discord-stream/redeem';
  const binding = {
    runId,
    kiloSessionId: 'ses_discord_fixture',
    subject,
    organizationId: null,
    payerId: subject,
    payerOrganizationId: null,
    rootId: grant,
    deadline: absoluteDeadline,
  };
  expect((await call(issueTicket, { reference: runId }, 'web')).status).toBe(403);
  expect((await call(register, { ...binding, payerId: 'another-payer' })).status).toBe(403);
  expect((await call(register, { ...binding, subject: 'different-owner' })).status).toBe(403);
  expect((await call(register, { ...binding, organizationId: randomUUID() })).status).toBe(403);
  const registered = await call(register, binding);
  expect(registered.status).toBe(200);
  const { reference } = discordStreamReference.parse(await registered.json());
  expect(await (await call(register, binding)).json()).toEqual({ reference });
  expect((await call(register, { ...binding, kiloSessionId: 'ses_other' })).status).toBe(403);
  expect((await call(register, { ...binding, deadline: absoluteDeadline + 1 })).status).toBe(403);
  const wrongWorkload = await call(issueTicket, { reference });
  expect(wrongWorkload.status).toBe(403);
  expect(await wrongWorkload.json()).toEqual({ error: 'insufficient_scope' });
  expect(wrongWorkload.headers.get('WWW-Authenticate')).toBe(
    'Bearer realm="uts", error="insufficient_scope"'
  );
  const first = discordStreamTicket.parse(
    await (await call(issueTicket, { reference }, 'web')).json()
  );
  expect((await call(redeem, { ...first, runId, purpose: 'terminal' })).status).toBe(400);
  expect((await call(redeem, { ...first, runId: randomUUID() })).status).toBe(403);
  const redemptions = await Promise.all([
    call(redeem, { ...first, runId }),
    call(redeem, { ...first, runId }),
  ]);
  expect(redemptions.map(result => result.status).sort()).toEqual([200, 403]);
  expect(await redemptions.find(result => result.ok)?.json()).toEqual({
    runId,
    kiloSessionId: binding.kiloSessionId,
    subject,
    organizationId: null,
  });
  const renewed = discordStreamTicket.parse(
    await (await call(issueTicket, { reference }, 'web')).json()
  );
  expect(renewed.ticket).not.toBe(first.ticket);
  expect((await call(redeem, { ...renewed, runId })).status).toBe(200);
  const superseded = discordStreamTicket.parse(
    await (await call(issueTicket, { reference }, 'web')).json()
  );
  const superseding = discordStreamTicket.parse(
    await (await call(issueTicket, { reference }, 'web')).json()
  );
  expect(superseded.ticket).not.toBe(superseding.ticket);
  expect((await call(redeem, { ...superseded, runId })).status).toBe(403);
  expect((await call(redeem, { ...superseding, runId })).status).toBe(200);
  const linked = discordStreamTicket.parse(
    await (await call(issueTicket, { reference }, 'web')).json()
  );
  liveLink = 'invalid';
  expect((await call(issueTicket, { reference }, 'web')).status).toBe(403);
  expect((await call(redeem, { ...linked, runId })).status).toBe(403);
  liveLink = 'unavailable';
  expect((await call(issueTicket, { reference }, 'web')).status).toBe(503);
  expect((await call(redeem, { ...linked, runId })).status).toBe(503);
  liveLink = 'valid';
  expect((await call(redeem, { ...linked, runId })).status).toBe(200);
  const rotated = discordStreamTicket.parse(
    await (await call(issueTicket, { reference }, 'web')).json()
  );
  try {
    await owner.query('SELECT uts.advance_runtime_delegation_pepper($1, 1)', [environment]);
    expect((await call(issueTicket, { reference }, 'web')).status).toBe(403);
    expect((await call(redeem, { ...rotated, runId })).status).toBe(403);
  } finally {
    await owner.query(
      'UPDATE uts.runtime_delegation_pepper_generations SET generation = 1 WHERE environment = $1',
      [environment]
    );
  }
  const expiring = discordStreamTicket.parse(
    await (await call(issueTicket, { reference }, 'web')).json()
  );
  await owner.query(
    `UPDATE uts.discord_run_stream_tickets SET expires_at = clock_timestamp() WHERE run_id = $1`,
    [runId]
  );
  expect((await call(redeem, { ...expiring, runId })).status).toBe(403);
  const outstanding = discordStreamTicket.parse(
    await (await call(issueTicket, { reference }, 'web')).json()
  );
  await runtime.revoke({ environment, id: runId });
  expect((await call(redeem, { ...outstanding, runId })).status).toBe(403);
  expect((await call(issueTicket, { reference }, 'web')).status).toBe(403);
});

describe('Cloud Agent runtime delegation', () => {
  it('takes the shared subject lock before the lease row, so a membership removal serializes without a deadlock', async () => {
    const { accountId, grantId, id } = await issue();
    const observer = await db.connectAsOwner();
    await owner.query('BEGIN');
    try {
      const {
        rows: [{ pid }],
      } = await owner.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      // A membership removal in progress: exclusive subject lock first, then the parent
      // grant update and the lease delete under it.
      await owner.query(
        `SELECT pg_advisory_xact_lock(hashtextextended('uts.subject:' || $1::text, 0))`,
        [accountId]
      );
      const renewal = act(id);
      await waitForLockWaiters(observer, pid, 1);
      // The removal's next steps must not wait on the queued renewal: the renewal holds
      // no lease or grant row lock while it waits for the subject lock.
      await owner.query('SELECT id FROM uts.refresh_grants WHERE id = $1 FOR UPDATE', [grantId]);
      await owner.query('DELETE FROM uts.runtime_delegations WHERE id = $1', [id]);
      await owner.query('COMMIT');
      await invalidGrant(await renewal);
    } finally {
      await owner.query('ROLLBACK');
    }
  });

  it('publishes a revoked lease as runtime_lease and republishes it on a repeated revoke', async () => {
    const { id } = await issue();
    runtimePublish.mockClear();
    expect((await act(id, { operation: 'revoke' })).status).toBe(204);
    const entry = expect.objectContaining({ kind: 'runtime_lease', id });
    expect(runtimePublish.mock.calls).toEqual([[[entry]]]);
    const reader = await db.connect('uts_app_a');
    try {
      const feed = await readFeedEntries(new IdentityStore(reader), { kind: 'all' });
      if (feed.status !== 'read') throw new Error(feed.status);
      const list = RevocationListWireSchema.parse(JSON.parse(serializeList(feed.entries).text));
      expect(list.revoked_sids).toContain(id);
    } finally {
      await reader.end();
    }
    const [first] = runtimePublish.mock.calls;
    runtimePublish.mockClear();
    expect((await act(id, { operation: 'revoke' })).status).toBe(204);
    expect(runtimePublish.mock.calls).toEqual([first]);
    await invalidGrant(await act(id));
  });

  it('answers 503 when no feed object took the revoked lease, and a retry publishes it', async () => {
    const { id } = await issue();
    const unpublished = vi.fn<BotRuntime['publish']>().mockResolvedValue('unpublished');
    const refused = await act(id, { operation: 'revoke', publish: unpublished });
    expect(refused.status).toBe(503);
    expect(unpublished).toHaveBeenCalledWith([
      expect.objectContaining({ kind: 'runtime_lease', id }),
    ]);
    runtimePublish.mockClear();
    expect((await act(id, { operation: 'revoke' })).status).toBe(204);
    expect(runtimePublish).toHaveBeenCalledWith([
      expect.objectContaining({ kind: 'runtime_lease', id }),
    ]);
  });

  it('adds no runtime_lease entry for an id the store does not hold', async () => {
    const id = randomUUID();
    runtimePublish.mockClear();
    expect((await act(id, { operation: 'revoke' })).status).toBe(204);
    expect(runtimePublish).not.toHaveBeenCalled();
    const rows = await owner.query(
      `SELECT 1 FROM uts.revocations WHERE kind = 'runtime_lease' AND subject_id = $1`,
      [id]
    );
    expect(rows.rowCount).toBe(0);
  });

  it.each([false, true])(
    'renews after the subject token expires, organization-bound: %s',
    async bound => {
      const orgId = bound ? randomUUID() : undefined;
      const { accountId, grantId, id, issued } = await issue(orgId);
      const row = await owner.query(
        'SELECT actor, account_id, grant_id, org_id, deadline FROM uts.runtime_delegations WHERE id = $1',
        [id]
      );
      expect(row.rows).toEqual([
        {
          actor,
          account_id: accountId,
          grant_id: grantId,
          org_id: orgId ?? null,
          deadline: new Date(deadline * 1000),
        },
      ]);
      const exchanged = await verify(issued.access_token, now);
      expect(exchanged).toMatchObject({
        sub: accountId,
        client_id: 'kilo-extension',
        sid: grantId,
        act: { sub: actor },
      });
      expect(exchanged.org).toBe(orgId);
      expect(exchanged.req).toBeUndefined();
      expect(exchanged.exp).toBe(now + 60);

      const response = await act(id);
      expect(response.status).toBe(200);
      const renewal = TokenExchangeResponseSchema.parse(await response.json());
      const renewed = await verify(renewal.access_token, now + 90);
      expect(renewal).toMatchObject({ scope: KILO_GATEWAY_INFERENCE_SCOPE, expires_in: 30 });
      expect(renewed).toMatchObject({
        sub: accountId,
        client_id: 'kilo-extension',
        sid: grantId,
        act: { sub: actor },
        exp: deadline,
      });
      expect(renewed.org).toBe(orgId);
      expect(renewed.req).toBeUndefined();
      expect(renewed.jti).not.toBe(exchanged.jti);
    }
  );

  it('B4-38: emits dlg on the initial and renewed personal gateway tokens, with sid the parent grant', async () => {
    const { grantId, id, issued } = await issue();
    const exchanged = await verify(issued.access_token, now);
    expect(exchanged.dlg).toBe(id);
    expect(exchanged.sid).toBe(grantId);
    const response = await act(id.toUpperCase());
    expect(response.status).toBe(200);
    const renewal = TokenExchangeResponseSchema.parse(await response.json());
    const renewed = await verify(renewal.access_token, now + 90);
    expect(renewed.dlg).toBe(id);
    expect(renewed.sid).toBe(grantId);
    await invalidGrant(await act(randomUUID()));
  });

  it.each(['none', 'matching'] as const)(
    'exchanges and renews a silent mobile org subject with %s SSO proof',
    async sso => {
      const { accountId, grantId, orgId, subject } = await mobileSubject(sso);
      const { id, issued } = await issuedLease((await exchangeSubject(subject)).response);
      const expected = {
        org: orgId,
        sub: accountId,
        sid: grantId,
        dlg: id,
        client_id: KILO_MOBILE_CLIENT_ID,
        scope: KILO_GATEWAY_INFERENCE_SCOPE,
        act: { sub: actor },
      };
      const initial = await verify(issued.access_token, now);
      expect(initial).toMatchObject(expected);
      expect((await act(id, { bundle: rotatedBundle })).status).toBe(503);
      const response = await act(id);
      expect(response.status).toBe(200);
      const renewed = TokenExchangeResponseSchema.parse(await response.json());
      const claims = await verify(renewed.access_token, now + 90);
      expect(claims).toMatchObject(expected);
      expect(claims.jti).not.toBe(initial.jti);
    }
  );

  it.each([
    'membership removed',
    'SSO newly required',
    'other organization proof',
    'missing SSO AMR',
    'original connection disabled',
    'write scope removed',
    'profile scope removed',
    'grant revoked',
    'personal domain SSO required',
  ] as const)('rejects silent mobile exchange and renewal after %s', async change => {
    const sso =
      change === 'missing SSO AMR'
        ? 'matching'
        : change === 'other organization proof' || change === 'original connection disabled'
          ? 'other'
          : 'none';
    const { accountId, sessionId, grantId, orgId, originalOrgId, subject } =
      await mobileSubject(sso);
    const runtimeStore = runtimeDelegations(db.url('uts_app_a'), context, authorityFixture.ports, {
      personalDomainSsoMode: 'enforce',
    });
    const { id } = await issuedLease((await exchangeSubject(subject, { runtimeStore })).response);
    switch (change) {
      case 'membership removed':
        authorityFixture.removeMember(accountId, orgId);
        break;
      case 'SSO newly required':
      case 'other organization proof':
        await selectedSso(accountId, orgId);
        authorityFixture.policy(orgId, 'required');
        break;
      case 'missing SSO AMR':
        await owner.query(`UPDATE uts.device_sessions SET amr = '{passkey}' WHERE id = $1`, [
          sessionId,
        ]);
        break;
      case 'original connection disabled':
        authorityFixture.disconnect(originalOrgId);
        break;
      case 'write scope removed':
      case 'profile scope removed':
        await owner.query('UPDATE uts.refresh_grants SET allowed_scopes = $2 WHERE id = $1', [
          grantId,
          [change === 'write scope removed' ? KILO_API_PROFILE_READ_SCOPE : subjectScope],
        ]);
        break;
      case 'grant revoked':
        await owner.query(
          `UPDATE uts.refresh_grants SET status = 'revoked', revoked_at = now(),
             revoke_reason = 'user_revoke' WHERE id = $1`,
          [grantId]
        );
        break;
      case 'personal domain SSO required': {
        const domainOrg = randomUUID();
        await selectedSso(accountId, domainOrg);
        authorityFixture.policy(domainOrg, 'required');
        await owner.query('UPDATE uts.accounts SET primary_email = $2 WHERE id = $1', [
          accountId,
          `member@${domainOrg}.example.test`,
        ]);
        break;
      }
    }
    const { response } = await exchangeSubject(subject, { runtimeStore });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: 'invalid_grant' });
    await invalidGrant(await act(id, { store: runtimeStore }));
    await invalidGrant(await act(id, { store: runtimeStore, bundle: rotatedBundle }));
  });

  it.each(['widget child', 'kilo-extension'] as const)(
    'does not accept an org token backed by a personal %s grant',
    async kind => {
      const { grantId, claims } = await mobileSubject();
      const sid = randomUUID();
      const child = kind === 'widget child';
      const clientId = child ? KILO_MOBILE_CLIENT_ID : 'kilo-extension';
      await owner.query(
        `INSERT INTO uts.refresh_grants (
           id, account_id, device_session_id, client_id, client_class, token_hash, dpop_jkt,
           allowed_scopes, idle_expires_at, expires_at, parent_grant_id, audit_environment
         ) SELECT $2, account_id, device_session_id, $3, $4, $5, dpop_jkt, $6,
             idle_expires_at, expires_at, $7, $8 FROM uts.refresh_grants WHERE id = $1`,
        [
          grantId,
          sid,
          clientId,
          child ? 'mobile' : 'desktop',
          randomHash(),
          child ? [KILO_API_HOME_WIDGET_SCOPE] : [subjectScope, KILO_API_PROFILE_READ_SCOPE],
          child ? grantId : null,
          child ? environment : null,
        ]
      );
      const signed = await sign(sid, [{ ...claims, sid, client_id: clientId }]);
      if (signed.status !== 'signed') throw new Error('missing test subject');
      const { response } = await exchangeSubject(signed.tokens[0]);
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: 'invalid_grant' });
      const leases = await owner.query(
        'SELECT 1 FROM uts.runtime_delegations WHERE grant_id = $1',
        [sid]
      );
      expect(leases.rowCount).toBe(0);
    }
  );

  it('refuses an organization-bound grant without an active membership', async () => {
    const orgId = randomUUID();
    const { response } = await exchange(subjectScope, orgId, kid, cachedBundle, true, {
      provenance: false,
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: 'invalid_grant' });
    const row = await owner.query('SELECT 1 FROM uts.runtime_delegations WHERE org_id = $1', [
      orgId,
    ]);
    expect(row.rowCount).toBe(0);
  });

  it('ends a non-SSO delegation when its membership is removed', async () => {
    const orgId = randomUUID();
    const { id } = await issue(orgId);
    expect((await act(id)).status).toBe(200);
    authorityFixture.removeOrganizationMembers(orgId);
    await invalidGrant(await act(id));
  });

  it('re-checks every organization-bound renewal authority, not only the extension', async () => {
    const accountId = await insertAccount(owner);
    const orgId = randomUUID();
    const authority = await authorityFixture.orgAuthority(accountId, orgId);
    expect(authority).toEqual({ kind: 'not_member' });
    const grant = {
      boundOrg: orgId,
      parentId: null,
      scopes: [subjectScope],
      deviceAmr: ['passkey'],
      connection: null,
      organization: null,
    };
    const lease = { orgId, grantId: randomUUID(), subjectScope };
    expect(selectedOrgCurrent(authority, lease, grant, noPersonalGrantSso)).toBe(false);
    expect(selectedOrgCurrent(authority, lease, undefined, noPersonalGrantSso)).toBe(false);
    // A personal lease reads no organization authority.
    expect(
      selectedOrgCurrent(authority, { ...lease, orgId: null }, grant, noPersonalGrantSso)
    ).toBe(true);
  });

  it('refuses a read-scope subject and stores no delegation', async () => {
    const { grantId, response } = await exchange(readScope);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: 'invalid_scope' });
    const stored = await owner.query('SELECT 1 FROM uts.runtime_delegations WHERE grant_id = $1', [
      grantId,
    ]);
    expect(stored.rowCount).toBe(0);
  });

  it('does not mint without a delegation, including for another workload', async () => {
    await invalidGrant(await act(randomUUID()));
    const { id } = await issue();
    const denied = await act(id, { workload: 'kilo-mcp' });
    expect(denied.status).toBe(401);
    expect(await denied.json()).toEqual({ error: 'invalid_client' });
    const proof = await pepper(id);
    if (proof === null) throw new Error('missing test pepper');
    expect(
      await store.renew({
        id,
        actor: 'kilo-mcp',
        environment,
        pepper: proof,
        issuedAt: new Date((now + 90) * 1000),
        maxLifetimeSeconds: 300,
      })
    ).toBeNull();
  });

  it('refuses expired and ended delegations', async () => {
    const { id } = await issue();
    await invalidGrant(await act(id, { time: deadline }));
    expect((await act(id, { operation: 'revoke' })).status).toBe(204);
    expect((await act(id, { operation: 'revoke' })).status).toBe(204);
    await invalidGrant(await act(id));
  });

  it('does not renew a personal lease deleted while renewal waits for its row', async () => {
    const { id } = await issue();
    const proof = await pepper(id);
    if (proof === null) throw new Error('missing test pepper');
    await owner.query('BEGIN');
    await owner.query('DELETE FROM uts.runtime_delegations WHERE id = $1', [id]);
    const renewal = store.renew({
      id,
      environment,
      actor,
      pepper: proof,
      issuedAt: new Date(now * 1000),
      maxLifetimeSeconds: 300,
    });
    try {
      await waitForAppLock('transactionid');
      await owner.query('COMMIT');
    } finally {
      await owner.query('ROLLBACK');
    }
    expect(await renewal).toBeNull();
  });

  it('refuses renewal after a signing-key revocation has left the feed', async () => {
    const subjectKid = kid.replace('uts-token-05-', 'uts-token-04-');
    const { id } = await issue(undefined, subjectKid);
    await owner.query('ALTER TABLE uts.revocations DISABLE TRIGGER revocations_stamp');
    await owner.query(
      `INSERT INTO uts.revocations (kind, subject_id, revoked_at, feed_expires_at)
       VALUES ('kid', $1, now() - interval '20 minutes', now() - interval '1 minute')`,
      [subjectKid]
    );
    await owner.query('ALTER TABLE uts.revocations ENABLE TRIGGER revocations_stamp');
    await invalidGrant(await act(id));
    await withIdentityStore(db.url('uts_app_a'), context, store =>
      maintainRows(store, 'oauth_rows')
    );
    const remaining = await owner.query(
      "SELECT 1 FROM uts.revocations WHERE kind = 'kid' AND subject_id = $1",
      [subjectKid]
    );
    expect(remaining.rowCount).toBe(0);
    await invalidGrant(await act(id));
  });

  it('retries a valid delegation on a mismatched isolate before and after activation', async () => {
    const { id } = await issue();
    expect((await act(id, { bundle: cachedBundle })).status).toBe(200);
    const early = await act(id, { bundle: rotatedBundle });
    expect(early.status).toBe(503);
    expect(early.headers.get('Retry-After')).toBe('2');
    expect(await early.json()).toEqual({ error: 'temporarily_unavailable' });
    try {
      const advance = 'SELECT uts.advance_runtime_delegation_pepper($1, 1) AS generation';
      expect((await owner.query(advance, [environment])).rows).toEqual([{ generation: 2 }]);
      expect((await owner.query(advance, [environment])).rows).toEqual([{ generation: null }]);
      await invalidGrant(await act(id, { bundle: cachedBundle }));
      await invalidGrant(await act(id, { bundle: rotatedBundle }));
      const fresh = await issue(undefined, kid, rotatedBundle);
      const late = await act(fresh.id, { bundle: cachedBundle });
      expect(late.status).toBe(503);
      expect(late.headers.get('Retry-After')).toBe('2');
      expect(await late.json()).toEqual({ error: 'temporarily_unavailable' });
      expect((await act(fresh.id, { bundle: rotatedBundle })).status).toBe(200);
    } finally {
      await owner.query(
        'UPDATE uts.runtime_delegation_pepper_generations SET generation = 1 WHERE environment = $1',
        [environment]
      );
    }
  });

  it('ends an SSO-required delegation whose selected-organization SSO changed on either isolate', async () => {
    const orgId = randomUUID();
    const { id } = await issue(orgId);
    expect((await act(id, { bundle: rotatedBundle })).status).toBe(503);
    authorityFixture.policy(orgId, 'required');
    expect((await act(id)).status).toBe(200);
    // The organization now serves a different WorkOS connection, so the delegation's stored proof
    // no longer names its live authority on either isolate.
    authorityFixture.replaceConnection(orgId, `conn_${randomUUID()}`);
    await invalidGrant(await act(id, { bundle: cachedBundle }));
    await invalidGrant(await act(id, { bundle: rotatedBundle }));
  });

  it.each(['delegation', 'caller'] as const)(
    'bounds %s attempts before database work',
    async limit => {
      const renew = vi.fn<RuntimeDelegations['renew']>().mockResolvedValue(null);
      const windows = newExchangeWindows();
      const options = { windows, store: { ...store, renew } };
      const sharedId = randomUUID();
      for (let attempt = 0; attempt < UTS_RUNTIME_DELEGATION_LIMITS[limit]; attempt++) {
        const id = limit === 'caller' ? randomUUID() : sharedId;
        await invalidGrant(await act(id, options));
      }
      const denied = await act(sharedId, options);
      expect(denied.status).toBe(429);
      expect(denied.headers.get('Retry-After')).toBe('60');
      expect(RuntimeDelegationSlowDownSchema.parse(await denied.json())).toEqual({
        error: 'slow_down',
        limit,
      });
      expect(renew).toHaveBeenCalledTimes(UTS_RUNTIME_DELEGATION_LIMITS[limit]);
    }
  );

  it.each([
    'UPDATE uts.accounts SET revoked_before = now() WHERE id = $1',
    "UPDATE uts.accounts SET status = 'blocked', blocked_at = now() WHERE id = $1",
  ])('refuses renewal after subject authority changes: %s', async sql => {
    const { id, accountId } = await issue();
    await owner.query(sql, [accountId]);
    await invalidGrant(await act(id));
  });

  it.each([
    { source: 'feed', relation: 'equal', expected: false },
    { source: 'feed', relation: 'before', expected: true },
    { source: 'account', relation: 'equal', expected: false },
    { source: 'account', relation: 'before', expected: true },
  ] as const)(
    'fences lease authority for a $source revocation cutoff $relation to issuance',
    async ({ source, relation, expected }) => {
      const accountId = await insertAccount(owner);
      const issuedAt = new Date(Date.now() - 60_000);
      const cutoff = relation === 'equal' ? issuedAt : new Date(issuedAt.getTime() - 1000);
      await fenceSubject(accountId, cutoff, source);
      if (source === 'feed') {
        const account = await owner.query('SELECT revoked_before FROM uts.accounts WHERE id = $1', [
          accountId,
        ]);
        expect(account.rows).toEqual([{ revoked_before: null }]);
      }
      const allowed = await withIdentityStore(db.url('uts_app_a'), context, store =>
        store.transaction(tx =>
          leaseAuthority(
            tx,
            accountId,
            issuedAt.toISOString(),
            kid,
            new Date(Date.now() + 60_000).toISOString()
          )
        )
      );
      expect(allowed).toBe(expected);
    }
  );

  it.each(['feed', 'account'] as const)(
    'allows renewal when the %s subject revocation cutoff is strictly before issuance',
    async source => {
      const { accountId, id } = await issue();
      const issuedAt = await subjectIssuedAt(id);
      await fenceSubject(accountId, new Date(issuedAt.getTime() - 1000), source);
      const mismatched = await act(id, { bundle: rotatedBundle });
      expect(mismatched.status).toBe(503);
      expect((await act(id)).status).toBe(200);
    }
  );

  it.each(['feed', 'account'] as const)(
    'refuses renewal when the %s subject revocation cutoff equals issuance',
    async source => {
      const { accountId, id } = await issue();
      const issuedAt = await subjectIssuedAt(id);
      await fenceSubject(accountId, issuedAt, source);
      await invalidGrant(await act(id));
      await invalidGrant(await act(id, { bundle: rotatedBundle }));
    }
  );

  it('maintains expired delegations', async () => {
    const { id } = await issue();
    await owner.query(
      "UPDATE uts.runtime_delegations SET deadline = now() - interval '1 second' WHERE id = $1",
      [id]
    );
    const proof = randomHash();
    await owner.query(
      "INSERT INTO uts.dpop_proofs (jkt, jti, expires_at) VALUES ($1, $2, now() - interval '1 second')",
      [proof, id]
    );
    await withIdentityStore(db.url('uts_app_a'), context, store => runMaintenance(store));
    const left = await owner.query('SELECT 1 FROM uts.runtime_delegations WHERE id = $1', [id]);
    expect(left.rowCount).toBe(0);
    const proofs = await owner.query('SELECT 1 FROM uts.dpop_proofs WHERE jti = $1', [id]);
    expect(proofs.rowCount).toBe(0);
  });

  it('deletes the eligible expired lease and skips one that is locked', async () => {
    await owner.query('DELETE FROM uts.runtime_delegations WHERE deadline <= now()');
    const app = await db.connect('uts_app_b');
    for (let round = 0; round < 3; round += 1) {
      const [held, eligible] = [await issue(), await issue()];
      const ids = [held.id, eligible.id];
      await owner.query('UPDATE uts.runtime_delegations SET deadline = now() WHERE id = ANY($1)', [
        ids,
      ]);
      await owner.query('BEGIN');
      try {
        await owner.query('SELECT 1 FROM uts.runtime_delegations WHERE id = $1 FOR UPDATE', [
          held.id,
        ]);
        const steps = await maintainRows(new IdentityStore(app), 'runtime_delegations');
        expect(steps).toEqual([{ kind: 'runtime_delegations', deleted: 1 }]);
        const { rows } = await owner.query(
          'SELECT id FROM uts.runtime_delegations WHERE id = ANY($1)',
          [ids]
        );
        expect(rows).toEqual([{ id: held.id }]);
      } finally {
        await owner.query('ROLLBACK');
        await owner.query('DELETE FROM uts.runtime_delegations WHERE id = ANY($1)', [ids]);
      }
    }
  });

  it('serves no Cloud Agent delegation surface and runs no SQL while the selector is off', async () => {
    const off = await exchange(subjectScope, undefined, kid, cachedBundle, false);
    expect(off.response.status).toBe(400);
    expect(await off.response.json()).toEqual({ error: 'unsupported_grant_type' });
    expect(off.grantCalls).toBe(0);
    const offRows = await owner.query(
      'SELECT 1 FROM uts.runtime_delegations WHERE account_id = $1',
      [off.accountId]
    );
    expect(offRows.rowCount).toBe(0);

    const { id } = await issue();
    const spied: RuntimeDelegations = {
      create: vi.fn(store.create),
      renew: vi.fn(store.renew),
      revoke: vi.fn(store.revoke),
      discard: vi.fn(store.discard),
    };
    for (const operation of ['renew', 'revoke'] as const) {
      const response = await act(id, { operation, store: spied, disabled: true });
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: 'not_found' });
    }
    expect(spied.renew).not.toHaveBeenCalled();
    expect(spied.revoke).not.toHaveBeenCalled();
    const kept = await owner.query('SELECT 1 FROM uts.runtime_delegations WHERE id = $1', [id]);
    expect(kept.rowCount).toBe(1);

    expect((await act(id, { store: spied })).status).toBe(200);
    expect((await act(id, { operation: 'revoke', store: spied })).status).toBe(204);
    expect(spied.renew).toHaveBeenCalledTimes(1);
    expect(spied.revoke).toHaveBeenCalledTimes(1);
    const gone = await owner.query('SELECT 1 FROM uts.runtime_delegations WHERE id = $1', [id]);
    expect(gone.rowCount).toBe(0);
  });

  describe('stored deadline', () => {
    const storedDeadline = async (accountId: string) =>
      (
        await owner.query<{ deadline: Date }>(
          'SELECT deadline FROM uts.runtime_delegations WHERE account_id = $1',
          [accountId]
        )
      ).rows.map(row => row.deadline.getTime() / 1000);

    it('caps a far-future session_deadline at 24 hours', async () => {
      const far = await exchange(subjectScope, undefined, kid, cachedBundle, true, {
        sessionDeadline: now + 30 * 24 * 60 * 60,
      });
      expect(far.response.status).toBe(200);
      expect(await storedDeadline(far.accountId)).toEqual([
        now + UTS_RUNTIME_DELEGATION_MAX_SECONDS,
      ]);
    });

    it('caps a far-future session_deadline at the live refresh grant expiry', async () => {
      const bound = await exchange(subjectScope, undefined, kid, cachedBundle, true, {
        sessionDeadline: now + 30 * 24 * 60 * 60,
        grantExpiresIn: '1 hour',
      });
      expect(bound.response.status).toBe(200);
      const expiry = await owner.query<{ expires_at: Date }>(
        'SELECT expires_at FROM uts.refresh_grants WHERE id = $1',
        [bound.grantId]
      );
      expect(await storedDeadline(bound.accountId)).toEqual([
        expiry.rows[0].expires_at.getTime() / 1000,
      ]);
    });

    it('accepts a session_deadline exactly equal to the first token exp', async () => {
      const exact = await exchange(subjectScope, undefined, kid, cachedBundle, true, {
        sessionDeadline: now + 60,
      });
      expect(exact.response.status).toBe(200);
      const issued = TokenExchangeResponseSchema.parse(await exact.response.json());
      expect((await verify(issued.access_token, now)).exp).toBe(now + 60);
      expect(await storedDeadline(exact.accountId)).toEqual([now + 60]);
    });

    it.each([
      ['ends before the first token would', "now() + interval '5 seconds'", 'active', 'active'],
      ['has expired', "now() - interval '1 second'", 'active', 'active'],
      ['was revoked', "now() + interval '1 hour'", 'revoked', 'active'],
      ['has a revoked device session', "now() + interval '1 hour'", 'active', 'revoked'],
    ])('refuses a refresh grant that %s', async (_case, expiresAt, grantStatus, sessionStatus) => {
      const accountId = await insertAccount(owner);
      const sessionId = await insertDeviceSession(owner, accountId, 'desktop');
      if (sessionStatus === 'revoked') {
        await owner.query(
          `UPDATE uts.device_sessions SET status = 'revoked', revoked_at = now(),
             revoke_reason = 'user_revoke' WHERE id = $1`,
          [sessionId]
        );
      }
      const grantId = randomUUID();
      await owner.query(
        `INSERT INTO uts.refresh_grants (
           id, account_id, device_session_id, client_id, client_class, token_hash, dpop_jkt,
           allowed_scopes, created_at, last_used_at, idle_expires_at, expires_at, status,
           revoked_at, revoke_reason
         ) VALUES ($1, $2, $3, 'kilo-extension', 'desktop', $4, $5, $6,
           now() - interval '1 hour', now() - interval '1 hour', ${expiresAt}, ${expiresAt},
           $7::uts.grant_status,
           CASE WHEN $7 = 'revoked' THEN now() END,
           CASE WHEN $7 = 'revoked' THEN 'user_revoke'::uts.revoke_reason END)`,
        [grantId, accountId, sessionId, randomHash(), randomHash(), [subjectScope], grantStatus]
      );
      const proof = await pepper(randomUUID());
      if (proof === null) throw new Error('missing test pepper');
      expect(
        await store.create({
          environment,
          clientKind: 'first_party',
          accountId,
          clientId: 'kilo-extension',
          grantId,
          orgId: null,
          subjectScope,
          subjectIssuedAt: new Date(),
          subjectTokenId: randomUUID(),
          subjectKid: kid,
          scope: KILO_GATEWAY_INFERENCE_SCOPE,
          actor,
          lifetimeSeconds: 60,
          id: randomUUID(),
          deadline: new Date((now + 3600) * 1000),
          pepper: proof,
          tokenExpiresAt: new Date(Date.now() + 60_000),
        })
      ).toEqual({ outcome: 'invalid_grant' });
      expect(await storedDeadline(accountId)).toEqual([]);
    });

    it('refuses a past session_deadline before any SQL', async () => {
      const past = await exchange(subjectScope, undefined, kid, cachedBundle, true, {
        sessionDeadline: now - 1,
      });
      expect(past.response.status).toBe(400);
      expect(await past.response.json()).toMatchObject({ error: 'invalid_request' });
      expect(past.grantCalls).toBe(0);
      expect(await storedDeadline(past.accountId)).toEqual([]);
    });
  });
});
