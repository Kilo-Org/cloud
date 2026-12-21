import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ACCESS_TOKEN_ALGORITHM,
  ACCESS_TOKEN_TYPE,
  STS_SECRET_CRUD,
  STS_SECRET_CRUD_APPROVAL_CHALLENGE_PATH,
  STS_SECRET_CRUD_APPROVE,
  STS_SECRET_CRUD_APPROVE_PATH,
  STS_SECRET_CRUD_EXECUTE_DELETE_PATH,
  STS_SECRET_CRUD_LIST_REQUESTS_PATH,
  STS_SECRET_CRUD_SUBMIT_REQUEST_PATH,
} from '@kilocode/sts-contracts';
import { UTS_ENDPOINTS } from '@kilocode/uts-contracts';
import { FEED_HEAD_TYPE, UTS_FEED_KID_PREFIX, UTS_TOKEN_KID_PREFIX } from '@kilocode/verify';
import { SignJWT, base64url, exportJWK, generateKeyPair, type JWK } from 'jose';
import type { Env } from '../../src/env';
import { SecretCrudDO } from '../../src/dos/SecretCrudDO';
import { getSecretCrudStub } from '../../src/dos/stubs';
import { loadPolicies } from '../../src/policy/load';
import { handleSecretCrudRequest } from '../../src/secret-crud/http';
import { serveSecretCrud, type SecretCrudDeps } from '../../src/secret-crud/serve';
import type { StaffIdentity } from '../../src/secret-crud/staff-token';
import type { TokenJwk } from '../../src/tokens/key-ring';
import { resetSecretCrudObject } from './reset';
import { config, env } from './test-env';

/**
 * Deterministic fault-injection tests for the STS secret-CRUD control plane. Every fault is
 * injected into an isolated in-memory Durable Object stub or an in-process capability: no live
 * service is contacted and no production telemetry is recorded.
 */

const NOW = Date.now();
const POLICIES_INDEX = loadPolicies({});
const POLICIES = POLICIES_INDEX.forEnvironment('production');

let jtiCounter = 0;
const staff = (sub: string, scope: string = STS_SECRET_CRUD.scope): StaffIdentity => ({
  sub,
  jti: `resilience-jti-${++jtiCounter}`,
  sid: `resilience-session-${jtiCounter}`,
  scope,
  authTimeSeconds: Math.floor(NOW / 1000) - 30,
  amr: ['passkey'],
});

function deps(overrides: Partial<SecretCrudDeps> = {}): SecretCrudDeps {
  return {
    crud: {
      baseUrl: 'https://manager.test',
      projectId: 'project',
      environmentSlug: 'production',
      identityId: 'crud-identity',
      login: { issuer: 'i', audience: 'a', subject: 's' },
    },
    client: {
      scanForDelete: async () => ({
        status: 'fresh',
        referenced: false,
        imported: false,
        hidden: 0,
      }),
      readFolderForCrud: async () => ({ status: 'fresh', entries: [], hidden: 0 }),
      listMetadataForCrud: async () => ({ status: 'fresh', secrets: [], hidden: 0 }),
      writeSecretForCrud: async () => ({ status: 'ok', version: 1 }),
      deleteSecretForCrud: async () => ({ status: 'ok', version: 1 }),
      hasSecretForCrud: async () => ({ status: 'fresh', exists: false }),
    },
    devClient: null,
    deliveryTail: async () => ({
      deliveriesNamingKey: 0,
      unrelayedCount: 0,
      scannedAll: true,
      producerHighSeq: 0,
      producerLastEventAt: null,
      scannedFromSeq: 1,
      scannedMaxSeq: 0,
    }),
    knownWorkloads: async () => ({
      workloads: [],
      indexedSinceMs: NOW - 2 * 24 * 60 * 60 * 1000,
    }),
    ledger: getSecretCrudStub(env, config),
    policies: POLICIES,
    superAdmins: ['admin-1', 'admin-2'],
    staff: ['requester-delete', 'requester-serve'],
    axiomToken: 'fixture',
    axiomEdgeUrl: 'https://axiom.test/v1/query/_apl',
    stsEnvironment: 'production',
    now: () => NOW,
    ...overrides,
  };
}

function ledgerWith(
  real: SecretCrudDeps['ledger'],
  overrides: Partial<SecretCrudDeps['ledger']>
): SecretCrudDeps['ledger'] {
  return {
    submit: (params: Parameters<SecretCrudDeps['ledger']['submit']>[0]) => real.submit(params),
    list: (params: Parameters<SecretCrudDeps['ledger']['list']>[0]) => real.list(params),
    issueChallenge: (params: Parameters<SecretCrudDeps['ledger']['issueChallenge']>[0]) =>
      real.issueChallenge(params),
    approve: (params: Parameters<SecretCrudDeps['ledger']['approve']>[0]) => real.approve(params),
    reject: (params: Parameters<SecretCrudDeps['ledger']['reject']>[0]) => real.reject(params),
    openSlot: (params: Parameters<SecretCrudDeps['ledger']['openSlot']>[0]) =>
      real.openSlot(params),
    consumeSlot: (params: Parameters<SecretCrudDeps['ledger']['consumeSlot']>[0]) =>
      real.consumeSlot(params),
    claimDelete: (params: Parameters<SecretCrudDeps['ledger']['claimDelete']>[0]) =>
      real.claimDelete(params),
    stillEntitled: (params: Parameters<SecretCrudDeps['ledger']['stillEntitled']>[0]) =>
      real.stillEntitled(params),
    releaseDeleteClaim: (params: Parameters<SecretCrudDeps['ledger']['releaseDeleteClaim']>[0]) =>
      real.releaseDeleteClaim(params),
    releaseExecution: (params: Parameters<SecretCrudDeps['ledger']['releaseExecution']>[0]) =>
      real.releaseExecution(params),
    target: (params: Parameters<SecretCrudDeps['ledger']['target']>[0]) => real.target(params),
    markExecuted: (params: Parameters<SecretCrudDeps['ledger']['markExecuted']>[0]) =>
      real.markExecuted(params),
    markFailed: (params: Parameters<SecretCrudDeps['ledger']['markFailed']>[0]) =>
      real.markFailed(params),
    recordAudit: (...params: Parameters<SecretCrudDO['recordAudit']>) =>
      real.recordAudit(...params),
    authorizeDev: (params: Parameters<SecretCrudDeps['ledger']['authorizeDev']>[0]) =>
      real.authorizeDev(params),
    ...overrides,
  } as unknown as SecretCrudDeps['ledger'];
}

async function approveVia(d: SecretCrudDeps, sub: string, requestId: string) {
  const who = staff(sub, STS_SECRET_CRUD_APPROVE.scope);
  const challenge = await serveSecretCrud(
    STS_SECRET_CRUD_APPROVAL_CHALLENGE_PATH,
    { requestId, decision: 'approve' },
    { ...who, scope: STS_SECRET_CRUD.scope, decisionBinding: undefined },
    d
  );
  if (challenge.status !== 'ok' || challenge.approvalNonce === undefined) {
    throw new Error(`challenge failed: ${JSON.stringify(challenge)}`);
  }
  return serveSecretCrud(
    STS_SECRET_CRUD_APPROVE_PATH,
    { requestId, approvalNonce: challenge.approvalNonce },
    {
      ...who,
      decisionBinding: {
        action: 'secret_crud_approve',
        request_id: requestId,
        nonce: challenge.approvalNonce,
      },
    },
    d
  );
}

async function approvedDelete(d: SecretCrudDeps, folder: string, key: string): Promise<string> {
  const submitted = await serveSecretCrud(
    STS_SECRET_CRUD_SUBMIT_REQUEST_PATH,
    {
      environment: 'production',
      operation: 'delete',
      folder,
      key,
      reasonCode: 'decommission',
      ticketRef: 'PR#9001',
    },
    staff('requester-delete'),
    d
  );
  if (submitted.status !== 'ok' || submitted.request === undefined) {
    throw new Error(`delete submit failed: ${JSON.stringify(submitted)}`);
  }
  await approveVia(d, 'admin-1', submitted.request.id);
  return submitted.request.id;
}

function stubAxiomOk(maxSeqByWorkload: Record<string, number> = {}, onQuery?: () => void): void {
  const tabular = (field: string, value: unknown) =>
    JSON.stringify({
      status: { isPartial: false },
      tables: [{ name: '0', fields: [{ name: field }], columns: [[value]] }],
    });
  vi.stubGlobal('fetch', async (_url: string, init?: RequestInit) => {
    onQuery?.();
    const parsedBody: unknown = JSON.parse(typeof init?.body === 'string' ? init.body : '{}');
    const apl =
      typeof parsedBody === 'object' && parsedBody !== null && 'apl' in parsedBody
        ? String(parsedBody.apl)
        : '';
    if (apl.includes('axiom_max_seq')) {
      const workloads = Object.keys(maxSeqByWorkload);
      return new Response(
        JSON.stringify({
          status: { isPartial: false },
          tables: [
            {
              name: '0',
              fields: [{ name: 'workload' }, { name: 'axiom_max_seq' }],
              columns: [workloads, workloads.map(w => maxSeqByWorkload[w])],
            },
          ],
        }),
        { status: 200 }
      );
    }
    return new Response(
      apl.includes('fresh_clean_sweeps')
        ? tabular('fresh_clean_sweeps', 1)
        : apl.includes('summarize signals')
          ? tabular('signals', 0)
          : apl.includes('summarize reads')
            ? tabular('reads', 0)
            : tabular('latest', new Date(NOW - 60_000).toISOString()),
      { status: 200 }
    );
  });
}

type TestSigner = { kid: string; privateKey: CryptoKey; jwk: JWK };

async function makeSigner(kid: string): Promise<TestSigner> {
  const { publicKey, privateKey } = await generateKeyPair('Ed25519', { extractable: true });
  const jwk = { ...(await exportJWK(publicKey)), kid, alg: ACCESS_TOKEN_ALGORITHM, use: 'sig' };
  return { kid, privateKey, jwk };
}

async function signToken(signer: TestSigner, claims: Record<string, unknown>): Promise<string> {
  return new SignJWT(claims)
    .setProtectedHeader({
      alg: ACCESS_TOKEN_ALGORITHM,
      typ: ACCESS_TOKEN_TYPE,
      kid: signer.kid,
    })
    .sign(signer.privateKey);
}

function envWithSecretCrud(feed: unknown, recordAudit: SecretCrudDO['recordAudit']): Env {
  const stub = { recordAudit } as unknown as SecretCrudDO;
  const namespace = {
    getByName: () => stub,
    jurisdiction: () => namespace,
  } as unknown as Env['STS_SECRET_CRUD_DO'];
  return { ...env, UTS_FEED: feed, STS_SECRET_CRUD_DO: namespace } as unknown as Env;
}

async function makeHttpContext() {
  const { publicKey, privateKey } = await generateKeyPair('Ed25519', { extractable: true });
  const exported = await exportJWK(publicKey);
  if (exported.x === undefined) throw new Error('workload key has no x');
  const workloadKid = 'resilience-http-workload-1';
  const workloadJwk: TokenJwk = {
    kty: 'OKP',
    crv: 'Ed25519',
    x: exported.x,
    kid: workloadKid,
    alg: ACCESS_TOKEN_ALGORITHM,
    use: 'sig',
  };
  const workloadSigner: TestSigner = {
    kid: workloadKid,
    privateKey,
    jwk: { ...exported, kid: workloadKid, alg: ACCESS_TOKEN_ALGORITHM, use: 'sig' },
  };
  const utsTokenSigner = await makeSigner(`${UTS_TOKEN_KID_PREFIX}resilience-1`);
  const utsFeedSigner = await makeSigner(`${UTS_FEED_KID_PREFIX}resilience-1`);
  const listBytes = new TextEncoder().encode(
    JSON.stringify({
      revoked_before: {},
      revoked_sids: [],
      revoked_kids: [],
      revoked_pat_ids: [],
      blocked_accounts: [],
    })
  );
  const nowSeconds = Math.floor(Date.now() / 1000);
  const listHash = base64url.encode(
    new Uint8Array(await crypto.subtle.digest('SHA-256', listBytes))
  );
  const head = await new SignJWT({ iat: nowSeconds, list_hash: listHash })
    .setProtectedHeader({
      alg: ACCESS_TOKEN_ALGORITHM,
      typ: FEED_HEAD_TYPE,
      kid: utsFeedSigner.kid,
    })
    .sign(utsFeedSigner.privateKey);
  const utsKeys = { keys: [utsTokenSigner.jwk, utsFeedSigner.jwk] };
  const feed = {
    head: async () => ({ status: 'ok' as const, head }),
    list: async () => ({ status: 'ok' as const, list: listBytes }),
    bootstrap: async () => ({
      status: 'ok' as const,
      jwks: utsKeys,
      keyAges: { newest: 0, oldest: 0 },
      head,
      list: listBytes,
    }),
    jwks: async () => ({
      status: 'ok' as const,
      jwks: utsKeys,
      keyAges: { newest: 0, oldest: 0 },
    }),
  };
  const workloadToken = await signToken(workloadSigner, {
    iss: config.issuer,
    aud: STS_SECRET_CRUD.audience,
    sub: 'service:web',
    client_id: 'web',
    req: 'web',
    scope: STS_SECRET_CRUD.scope,
    env: config.environment,
    iat: nowSeconds,
    exp: nowSeconds + 120,
    jti: 'resilience-http-workload',
  });
  const staffToken = await signToken(utsTokenSigner, {
    iss: UTS_ENDPOINTS[config.environment].issuer,
    aud: STS_SECRET_CRUD.audience,
    sub: 'requester-serve',
    client_id: 'kilo-web',
    scope: STS_SECRET_CRUD.scope,
    sid: 'resilience-http-session-1',
    jti: 'resilience-http-staff-1',
    iat: nowSeconds,
    exp: nowSeconds + 300,
    env: config.environment,
    auth_time: nowSeconds - 60,
    amr: ['passkey'],
  });
  return (recordAudit: SecretCrudDO['recordAudit'], text: string) =>
    handleSecretCrudRequest({
      request: new Request(`${config.issuer}${STS_SECRET_CRUD_LIST_REQUESTS_PATH}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${workloadToken}`,
          'x-uts-staff-authorization': `Bearer ${staffToken}`,
        },
        body: '{}',
      }),
      env: envWithSecretCrud(feed, recordAudit),
      config,
      policies: POLICIES_INDEX,
      loadTokenJwks: async () => [workloadJwk],
      readBody: async () => ({ status: 'ok', text }),
      waitUntil: () => undefined,
    });
}

describe('secret-crud distributed resilience', () => {
  beforeEach(async () => {
    SecretCrudDO.policyIndexOverride = POLICIES_INDEX;
    await resetSecretCrudObject(getSecretCrudStub(env, config));
  });

  it('awaits releaseExecution on a refused delete and settles through a fresh ledger on transport failure', async () => {
    const d = deps();
    const real = getSecretCrudStub(env, config);
    const requestId = await approvedDelete(d, '/workloads/fly-app', 'RELEASE_FAIL_KEY');
    if (d.client === null) throw new Error('missing CRUD client');
    d.client.scanForDelete = async () => ({
      status: 'fresh',
      referenced: true,
      imported: false,
      hidden: 0,
    });
    d.ledger = ledgerWith(real, {
      releaseExecution: async () => {
        throw new Error('release transport failed');
      },
    });
    d.freshLedger = () => real;

    await expect(
      serveSecretCrud(
        STS_SECRET_CRUD_EXECUTE_DELETE_PATH,
        { requestId },
        staff('requester-delete'),
        d
      )
    ).resolves.toEqual({ status: 'unavailable', retryAfterSeconds: 30 });
    await expect(
      real.target({ requestId, staffSub: 'requester-delete', now: NOW })
    ).resolves.toMatchObject({ status: 'failed', failureCode: 'execution_error' });
  });

  it.each(['not_found', 'conflict'] as const)(
    'resets mutationOutcome before release on a definitive delete %s response',
    async status => {
      const d = deps();
      const real = getSecretCrudStub(env, config);
      stubAxiomOk();
      try {
        const requestId = await approvedDelete(d, '/shared', 'DEFINITIVE_KEY');
        if (d.client === null) throw new Error('missing CRUD client');
        d.client.deleteSecretForCrud = async () =>
          status === 'not_found'
            ? ({ status: 'not_found' } as const)
            : ({ status: 'conflict' } as const);
        d.ledger = ledgerWith(real, {
          releaseExecution: async () => {
            throw new Error('release transport failed');
          },
        });
        d.freshLedger = () => real;

        await expect(
          serveSecretCrud(
            STS_SECRET_CRUD_EXECUTE_DELETE_PATH,
            { requestId },
            staff('requester-delete'),
            d
          )
        ).resolves.toEqual({ status: 'unavailable', retryAfterSeconds: 30 });
        await expect(
          real.target({ requestId, staffSub: 'requester-delete', now: NOW })
        ).resolves.toMatchObject({ status: 'failed', failureCode: 'execution_error' });
      } finally {
        vi.unstubAllGlobals();
      }
    }
  );

  it('times out a hanging cached ledger markExecuted and settles executed through freshLedger', async () => {
    const d = deps();
    const real = getSecretCrudStub(env, config);
    stubAxiomOk();
    try {
      const requestId = await approvedDelete(d, '/workloads/fly-app', 'SETTLE_HANG_KEY');
      let freshCalls = 0;
      d.ledgerDeadlineMs = 1_000;
      d.ledger = ledgerWith(real, {
        markExecuted: () => new Promise<never>(() => {}),
      });
      d.freshLedger = () => {
        freshCalls += 1;
        return real;
      };

      await expect(
        serveSecretCrud(
          STS_SECRET_CRUD_EXECUTE_DELETE_PATH,
          { requestId },
          staff('requester-delete'),
          d
        )
      ).resolves.toMatchObject({ status: 'ok', request: { status: 'executed' } });
      expect(freshCalls).toBeGreaterThan(0);
      await expect(
        real.target({ requestId, staffSub: 'requester-delete', now: NOW })
      ).resolves.toMatchObject({ status: 'executed' });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('bounds a hanging stillEntitled check by the delete gate deadline and releases the claim', async () => {
    const real = getSecretCrudStub(env, config);
    let clock = NOW;
    const d = deps({ now: () => clock, ledgerDeadlineMs: 60_000 });
    const requestId = await approvedDelete(d, '/shared', 'STILL_ENTITLED_KEY');
    d.ledger = ledgerWith(real, {
      stillEntitled: () => new Promise<never>(() => {}),
    });
    d.freshLedger = () => real;
    stubAxiomOk({}, () => {
      clock = NOW + 29_000;
    });
    try {
      await expect(
        serveSecretCrud(
          STS_SECRET_CRUD_EXECUTE_DELETE_PATH,
          { requestId },
          staff('requester-delete'),
          d
        )
      ).resolves.toEqual({ status: 'unavailable', retryAfterSeconds: 30 });
    } finally {
      vi.unstubAllGlobals();
    }
    await expect(
      real.target({ requestId, staffSub: 'requester-delete', now: NOW + 29_000 })
    ).resolves.toMatchObject({ status: 'failed' });
  });

  it('fails closed with 503 when the invalid-request audit RPC hangs or fails', async () => {
    const call = await makeHttpContext();
    let audits = 0;
    const ok = await call(async () => {
      audits += 1;
    }, '{broken');
    expect(ok.status).toBe(400);
    await expect(ok.json()).resolves.toEqual({ status: 'invalid_request' });
    expect(audits).toBe(1);

    const rejected = await call(async () => {
      audits += 1;
      throw new Error('audit transport failed');
    }, '{broken');
    expect(rejected.status).toBe(503);
    expect(rejected.headers.get('retry-after')).toBe('30');
    await expect(rejected.json()).resolves.toEqual({
      status: 'unavailable',
      retryAfterSeconds: 30,
    });

    const hung = await call(() => new Promise<never>(() => {}), '{broken');
    expect(hung.status).toBe(503);
    expect(hung.headers.get('retry-after')).toBe('30');
    await expect(hung.json()).resolves.toEqual({
      status: 'unavailable',
      retryAfterSeconds: 30,
    });
    expect(audits).toBe(2);
  });
});
