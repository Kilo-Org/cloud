import { randomUUID } from 'node:crypto';
import {
  DISCORD_RUN_STREAM_PATHS,
  discordStreamReference,
  discordStreamTicket,
  KILO_GATEWAY_AUDIENCE,
  KILO_GATEWAY_INFERENCE_SCOPE,
  TokenExchangeResponseSchema,
  UTS_ACCESS_TOKEN_TYPE_URN,
  UTS_BOT_RUNTIME_ISSUE_PATH,
  UTS_BOT_RUNTIME_ISSUE_SCOPE,
  UTS_ENDPOINTS,
  UTS_RUNTIME_DELEGATION_ACTOR,
  RuntimeDelegationSlowDownSchema,
  UTS_RUNTIME_DELEGATION_LIMITS,
  UTS_RUNTIME_DELEGATION_PATHS,
  UTS_RUNTIME_DELEGATION_STS_SCOPE,
  UTS_TOKEN_EXCHANGE_STS_SCOPE,
  UtsAccessTokenClaimsSchema,
  UtsPublicJwkSchema,
  resourceOriginOf,
  utsScopeEntry,
} from '@kilocode/uts-contracts';
import { runtimeAuthorizationMaximumLifetimeMs } from '@kilocode/worker-utils/runtime-authorization-contract';
import { SignJWT, calculateJwkThumbprint, exportJWK, generateKeyPair, jwtVerify } from 'jose';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  botRuntimeDelegations,
  issueBotRuntime,
  type BotRuntime,
} from '../../src/exchange/bot-runtime';
import { handleRuntimeDelegation } from '../../src/exchange/delegation-route';
import {
  delegationPepper,
  runtimeDelegations,
  type RuntimeDelegations,
} from '../../src/exchange/delegations';
import { handleTokenExchange } from '../../src/exchange/endpoint';
import { type ExchangeWindows, newExchangeWindows } from '../../src/exchange/limits';
import { grantsAccess } from '../../src/grants/binding';
import { paramsOf } from '../../src/oauth/params';
import type { SignerAccess } from '../../src/token/mint';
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
  randomHash,
} from './harness';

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
const config: UtsConfig = {
  environment,
  endpoints: UTS_ENDPOINTS[environment],
  jurisdiction: 'none',
  relyingParty: { rpId: 'localhost', origins: ['http://localhost:8800'] },
  extensionReleaseClient: false,
  managerBaseUrl: null,
  loginRotation: { status: 'off' },
};
const subjectScope = 'kilo-api:cloud-agent.sessions.read';
const now = Math.floor(Date.now() / 1000);
const deadline = now + 120;
const keyPair = await generateKeyPair('EdDSA', { extractable: true });
const publicJwk = await exportJWK(keyPair.publicKey);
const kid = `uts-token-05-${await calculateJwkThumbprint(publicJwk, 'sha256')}`;
const key = UtsPublicJwkSchema.parse({ ...publicJwk, kid, alg: 'EdDSA', use: 'sig' });
const sign: SignerAccess = async (_, claims) => ({
  status: 'signed',
  tokens: await Promise.all(
    claims.map(payload =>
      new SignJWT(payload)
        .setProtectedHeader({ alg: 'EdDSA', typ: 'at+jwt', kid })
        .sign(keyPair.privateKey)
    )
  ),
});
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

beforeAll(async () => {
  db = await TestDatabase.create();
  owner = await db.connectAsOwner();
  store = runtimeDelegations(db.url('uts_app_a'), context);
});
afterAll(async () => {
  await Promise.all(waits);
  await db.drop();
});

async function issue(orgId?: string, subjectKid = kid, bundle = cachedBundle) {
  const accountId = await insertAccount(owner);
  const sessionId = await insertDeviceSession(owner, accountId, 'mobile');
  const grantId = randomUUID();
  await owner.query(
    `INSERT INTO uts.refresh_grants (
       id, account_id, device_session_id, client_id, client_class, token_hash, dpop_jkt,
       allowed_scopes, org_id, idle_expires_at, expires_at
     ) VALUES ($1, $2, $3, 'kilo-mobile', 'mobile', $4, $5, $6, $7,
       now() + interval '1 day', now() + interval '2 days')`,
    [grantId, accountId, sessionId, randomHash(), randomHash(), [subjectScope], orgId ?? null]
  );
  const subject = await new SignJWT({
    iss: config.endpoints.issuer,
    aud: 'kilo-api',
    sub: accountId,
    sid: grantId,
    client_id: 'kilo-mobile',
    jti: randomUUID(),
    scope: subjectScope,
    ...(orgId === undefined ? {} : { org: orgId }),
    iat: now,
    exp: now + 60,
    env: environment,
  })
    .setProtectedHeader({ alg: 'EdDSA', typ: 'at+jwt', kid: subjectKid })
    .sign(keyPair.privateKey);
  const resource = resourceOriginOf(environment, KILO_GATEWAY_AUDIENCE);
  if (resource === undefined || resource === null)
    throw new Error('missing gateway fixture origin');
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
        session_deadline: String(deadline),
      })
    ),
    {
      config,
      grants: grantsAccess(db.url('uts_app_a'), context),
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
        runtime: { store, pepper: id => pepper(id, bundle) },
      },
    }
  );
  expect(response.status).toBe(200);
  const issued = TokenExchangeResponseSchema.parse(await response.json());
  if (issued.delegation_id === undefined) throw new Error('missing delegation id');
  return { accountId, grantId, id: issued.delegation_id, issued };
}

async function act(
  id: string,
  options: {
    workload?: string;
    time?: number;
    bundle?: UtsSecrets;
    windows?: ExchangeWindows;
    store?: RuntimeDelegations;
    operation?: 'renew' | 'revoke';
    botRuntime?: BotRuntime;
    botRenewalEnabled?: boolean;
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
      runtime: { store: options.store ?? store, pepper: id => pepper(id, options.bundle) },
      ...(options.botRuntime === undefined ? {} : { botRuntime: options.botRuntime }),
      botRenewalEnabled: options.botRenewalEnabled ?? true,
      sign,
      now: () => (options.time ?? now + 90) * 1000,
      windows: options.windows ?? newExchangeWindows(),
    }
  );
}

async function verify(token: string, time: number) {
  const { payload } = await jwtVerify(token, keyPair.publicKey, {
    issuer: config.endpoints.issuer,
    audience: KILO_GATEWAY_AUDIENCE,
    currentDate: new Date(time * 1000),
  });
  return UtsAccessTokenClaimsSchema.parse(payload);
}

async function invalidGrant(response: Response) {
  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({ error: 'invalid_grant' });
}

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
  const created = await app.query<{ grant_id: string }>(
    `SELECT grant_id FROM uts.create_work_source('development', $1, $2, $3,
      now()+interval '1 minute', 'slack-bot', 'web', $4, NULL, 'installation', 'kilo-api', $5, 'session')`,
    [hash, randomHash(), randomUUID(), [launchScope], target]
  );
  const grant = created.rows[0]?.grant_id;
  if (!grant) throw new Error('Missing consent fixture grant');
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
    store: botRuntimeDelegations(db.url('uts_app_a'), context),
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
  await invalidGrant(await act(id, { botRuntime, botRenewalEnabled: false }));
  expect(
    (await act(id, { operation: 'revoke', botRuntime, botRenewalEnabled: false })).status
  ).toBe(204);
  expect(publish).toHaveBeenCalledWith([expect.objectContaining({ kind: 'workflow_grant', id })]);
  const initialFeedBatch = publish.mock.calls[0];
  publish.mockClear();
  expect((await act(id, { operation: 'revoke', botRuntime })).status).toBe(204);
  expect(publish.mock.calls).toEqual([initialFeedBatch]);
  await invalidGrant(await act(id, { botRuntime }));
  await invalidGrant(await register());

  const stoppedId = randomUUID();
  publish.mockClear();
  const ordinary = await issue();
  expect((await act(ordinary.id, { operation: 'revoke', botRuntime })).status).toBe(204);
  expect((await act(grant, { operation: 'revoke', botRuntime })).status).toBe(204);
  const otherEnvId = randomUUID();
  expect(await botRuntime.store.revoke({ environment: 'production', id: otherEnvId })).toEqual({
    entries: [],
  });
  expect((await register({ jti: otherEnvId, sessionId: `workspace_${otherEnvId}` })).status).toBe(
    200
  );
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
  await invalidGrant(await register({ jti: stoppedId, sessionId: `workspace_${stoppedId}` }));
  await owner.query('UPDATE uts.bot_runtime_stops SET expires_at = now() WHERE id = $1', [
    stoppedId,
  ]);
  expect(
    (await app.query('SELECT * FROM uts.maintain_bot_runtime_delegations()')).rows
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

it('binds Discord tickets to the admitted run and never extends its authority', async () => {
  const subject = `oauth/test-${'x'.repeat(250 - 'oauth/test-'.length)}${randomUUID().slice(0, 5)}`;
  await owner.query('INSERT INTO uts.accounts (id, primary_email) VALUES ($1, $2)', [
    subject,
    `${randomUUID()}@example.invalid`,
  ]);
  const browser = await insertBrowserSession(owner, subject);
  const app = await db.connect('uts_app_a');
  const handle = randomHash();
  const installation = `installation:${randomUUID()}`;
  const scope = 'cloud-agent-next:discord.session.launch';
  await owner.query(
    `UPDATE uts.browser_sessions SET handle_hash=$2, handle_issued_at=now(), handle_auth_time=now(), handle_amr='{oauth}' WHERE id=$1`,
    [browser, handle]
  );
  const grant = (
    await app.query<{ grant_id: string }>(
      `SELECT grant_id FROM uts.create_work_source('development', $1, $2, $3,
       now()+interval '1 minute', 'discord-bot', 'web', $4, NULL, 'installation', 'kilo-api', $5, 'session')`,
      [handle, randomHash(), randomUUID(), [scope], installation]
    )
  ).rows[0]?.grant_id;
  if (!grant) throw new Error('Missing Discord consent');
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
  const { serviceTokens } = deployedStsCallers(
    config,
    { ...context, props: undefined, passThroughOnException() {} },
    () => async () => ({
      body: { keys: [{ ...publicJwk, kid: stsKid, alg: 'EdDSA', use: 'sig' }] },
      age: null,
      oldestAge: null,
    })
  );
  async function request(path: string, stsScope: string, workload: string, body: object) {
    const authorization = await new SignJWT({
      client_id: workload,
      req: workload,
      scope: stsScope,
      env: 'staging',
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
  const runtime = botRuntimeDelegations(db.url('uts_app_a'), context);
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
      }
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
  expect((await call(issueTicket, { reference })).status).toBe(401);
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
        client_id: 'kilo-mobile',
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
        client_id: 'kilo-mobile',
        sid: grantId,
        act: { sub: actor },
        exp: deadline,
      });
      expect(renewed.org).toBe(orgId);
      expect(renewed.req).toBeUndefined();
      expect(renewed.jti).not.toBe(exchanged.jti);
    }
  );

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
    await owner.query('SELECT * FROM uts.maintain_oauth_rows()');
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

  it('does not retry a revoked parent grant on a mismatched isolate', async () => {
    const { accountId, grantId, id } = await issue();
    await owner.query("SELECT uts.end_grant('first_party', $1, 'user_revoke')", [grantId]);
    await invalidGrant(await act(id, { bundle: rotatedBundle }));
    const audit = await owner.query(
      "SELECT id FROM uts.audit_events WHERE account_id = $1 AND event_type = 'ai.kilo.uts.token.exchanged'",
      [accountId]
    );
    expect(audit.rowCount).toBe(1);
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
});
