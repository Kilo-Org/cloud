import { randomUUID } from 'node:crypto';
import {
  KILO_GATEWAY_AUDIENCE,
  KILO_GATEWAY_INFERENCE_SCOPE,
  TokenExchangeResponseSchema,
  UTS_ACCESS_TOKEN_TYPE_URN,
  UTS_ENDPOINTS,
  UTS_RUNTIME_DELEGATION_ACTOR,
  UTS_RUNTIME_DELEGATION_PATHS,
  UTS_RUNTIME_DELEGATION_STS_SCOPE,
  UTS_TOKEN_EXCHANGE_STS_SCOPE,
  UtsAccessTokenClaimsSchema,
  UtsPublicJwkSchema,
  resourceOriginOf,
  utsScopeEntry,
} from '@kilocode/uts-contracts';
import { SignJWT, calculateJwkThumbprint, exportJWK, generateKeyPair, jwtVerify } from 'jose';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { handleRuntimeDelegation } from '../../src/exchange/delegation-route';
import {
  delegationPepperTag,
  runtimeDelegations,
  type RuntimeDelegations,
} from '../../src/exchange/delegations';
import { handleTokenExchange } from '../../src/exchange/endpoint';
import { newExchangeWindows } from '../../src/exchange/limits';
import { grantsAccess } from '../../src/grants/binding';
import { paramsOf } from '../../src/oauth/params';
import type { SignerAccess } from '../../src/token/mint';
import type { UtsConfig } from '../../src/env';
import { TestDatabase, insertAccount, insertDeviceSession, randomHash } from './harness';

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
const pepperTag = (id: string, rotated = false) =>
  delegationPepperTag(
    async () => ({
      status: 'read',
      values: {
        UTS_RUNTIME_DELEGATION_PEPPER: (rotated ? 'test-pepper-new-' : 'test-pepper-old-').repeat(
          3
        ),
      },
    }),
    id
  );

beforeAll(async () => {
  db = await TestDatabase.create();
  owner = await db.connectAsOwner();
  store = runtimeDelegations(db.url('uts_app_a'), context);
});
afterAll(async () => {
  await Promise.all(waits);
  await db.drop();
});

async function issue(orgId?: string) {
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
    .setProtectedHeader({ alg: 'EdDSA', typ: 'at+jwt', kid })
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
        runtime: { store, pepperTag },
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
    rotate?: boolean;
    operation?: 'renew' | 'revoke';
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
      runtime: { store, pepperTag: delegationId => pepperTag(delegationId, options.rotate) },
      sign,
      now: () => (options.time ?? now + 90) * 1000,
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
    const tag = await pepperTag(id);
    if (tag === null) throw new Error('missing test pepper');
    expect(
      await store.renew({
        id,
        actor: 'kilo-mcp',
        environment,
        pepperTag: tag,
        issuedAt: new Date((now + 90) * 1000),
        maxLifetimeSeconds: 300,
      })
    ).toBeNull();
  });

  it('refuses expired, ended, and old-pepper delegations', async () => {
    const { id } = await issue();
    await invalidGrant(await act(id, { time: deadline }));
    await invalidGrant(await act(id, { rotate: true }));
    expect((await act(id, { operation: 'revoke' })).status).toBe(204);
    expect((await act(id, { operation: 'revoke' })).status).toBe(204);
    await invalidGrant(await act(id));
  });

  it.each([
    'UPDATE uts.accounts SET revoked_before = now() WHERE id = $1',
    "UPDATE uts.accounts SET status = 'blocked', blocked_at = now() WHERE id = $1",
  ])('refuses renewal after subject authority changes: %s', async sql => {
    const { id, accountId } = await issue();
    await owner.query(sql, [accountId]);
    await invalidGrant(await act(id));
  });
});
