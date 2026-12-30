import { runInDurableObject } from 'cloudflare:test';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ACCESS_TOKEN_ALGORITHM,
  STS_SECRET_CRUD,
  STS_SECRET_CRUD_DEV_LIST_PATH,
  STS_SECRET_CRUD_DEV_WRITE_PATH,
  STS_SECRET_CRUD_EXECUTE_DELETE_PATH,
  STS_SECRET_CRUD_EXECUTE_WRITE_PATH,
  STS_SECRET_CRUD_LIST_METADATA_PATH,
  STS_SECRET_CRUD_LIST_REQUESTS_PATH,
  STS_SECRET_CRUD_SUBMIT_REQUEST_PATH,
} from '@kilocode/sts-contracts';
import { UTS_ENDPOINTS } from '@kilocode/uts-contracts';
import { FEED_HEAD_TYPE, UTS_FEED_KID_PREFIX, UTS_TOKEN_KID_PREFIX } from '@kilocode/verify';
import { SignJWT, base64url, exportJWK, generateKeyPair } from 'jose';
import { AuditLog } from '../../src/audit/log';
import type { Env } from '../../src/env';
import { InfisicalClient } from '../../src/infisical/client';
import { SecretCrudDO } from '../../src/dos/SecretCrudDO';
import { getSecretCrudStub } from '../../src/dos/stubs';
import { loadPolicies } from '../../src/policy/load';
import { handleSecretCrudRequest } from '../../src/secret-crud/http';
import { serveSecretCrud, type SecretCrudDeps } from '../../src/secret-crud/serve';
import type { TokenJwk } from '../../src/tokens/key-ring';
import { resetSecretCrudObject } from './reset';
import {
  createSecretCrudHarness,
  ledgerWith,
  makeSigner,
  signToken,
  type TestSigner,
} from './secret-crud-support';
import { config, env } from './test-env';

/**
 * Deterministic fault-injection tests for the STS secret-CRUD control plane. Every fault is
 * injected into an isolated in-memory Durable Object stub or an in-process capability: no live
 * service is contacted and no production telemetry is recorded.
 */

let NOW = Date.now();
const POLICIES_INDEX = loadPolicies({});
const POLICIES = POLICIES_INDEX.forEnvironment('production');
const WRITE_POLICIES_INDEX = loadPolicies({
  'write-race-app.yaml': `
workload: write-race-app
environments: [production]
identity:
  kind: fly-oidc
  org: acme
  orgId: '1111'
  app: write-race-app
  appId: '2222'
secrets: [RACE_WRITE_KEY]
`,
});
const WRITE_FOLDER = '/workloads/write-race-app';
const WRITE_KEY = 'RACE_WRITE_KEY';
type LedgerStub = ReturnType<typeof getSecretCrudStub>;

const { staff, executeWriteStaff, approvedDelete, stubAxiomOk } = createSecretCrudHarness({
  jtiPrefix: 'resilience-',
  now: () => NOW,
  ticketRef: 'PR#9001',
  throwOnChallengeFailure: true,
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

/**
 * A local stand-in for a delayed manager response: it answers only after `delayMs` or when the
 * caller's fetch deadline aborts the signal. The abort path mirrors a real fetch timeout, so the
 * client's elapsed-time budget is exercised without any network or wall-clock sleep dependency.
 */
function delayedFetchResponse(
  signal: AbortSignal | null | undefined,
  delayMs: number,
  respond: () => Response,
  onAbort?: () => void
): Promise<Response> {
  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined = undefined;
    const abort = () => {
      if (timer !== undefined) clearTimeout(timer);
      onAbort?.();
      reject(signal?.reason ?? new DOMException('request aborted', 'AbortError'));
    };
    if (signal?.aborted) {
      abort();
      return;
    }
    timer = setTimeout(() => {
      signal?.removeEventListener('abort', abort);
      resolve(respond());
    }, delayMs);
    signal?.addEventListener('abort', abort, { once: true });
  });
}

/**
 * A local delayed manager stub for metadata listing: the recursive read overflows the metadata
 * byte ceiling, folder enumeration consumes most of the route budget before the second wave, and
 * each later folder list is deliberately slower than the remaining budget but faster than the
 * per-request timeout. It records whether the wave was aborted and whether any per-folder reads
 * were issued after the deadline.
 */
function slowMetadataManagerFetch(
  clock: { value: number },
  base: number
): { folderLists: string[]; folderReads: string[]; abortedRequests: number } {
  const observed = { folderLists: [] as string[], folderReads: [] as string[], abortedRequests: 0 };
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname === '/api/v1/auth/jwt-auth/login') {
      return Response.json({ accessToken: 'synthetic-crud-token', expiresIn: 600 });
    }
    if (url.pathname === '/api/v4/secrets') {
      if (url.searchParams.get('recursive') === 'true') {
        // A body above the 4 MiB metadata ceiling forces the bounded folder-enumeration fallback.
        return new Response(new Uint8Array(4 * 1024 * 1024 + 1), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      const folder = url.searchParams.get('secretPath') ?? '/';
      observed.folderReads.push(folder);
      return Response.json({
        secrets: [
          {
            id: `synthetic-secret-${folder}`,
            secretKey: 'SLOW_LIST_KEY',
            secretPath: folder,
            version: 1,
            type: 'shared',
            secretValueHidden: false,
            updatedAt: '2026-01-01T00:00:00.000Z',
          },
        ],
      });
    }
    if (url.pathname === '/api/v1/folders') {
      const path = url.searchParams.get('path') ?? '/';
      observed.folderLists.push(path);
      if (path === '/') {
        // Root listing spends 14.8 s of the 15 s route budget; the next wave has ~200 ms left.
        clock.value = base + 14_800;
        return Response.json({ folders: [{ name: 'a' }, { name: 'b' }] });
      }
      if (path === '/a' || path === '/b' || path === '/a/a1') {
        return await delayedFetchResponse(
          init?.signal,
          400,
          () => Response.json({ folders: path === '/a' ? [{ name: 'a1' }] : [] }),
          () => {
            observed.abortedRequests += 1;
          }
        );
      }
      return Response.json({ folders: [] });
    }
    return new Response(null, { status: 502 });
  });
  return observed;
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
    sid: '00000000-0000-4000-8000-000000000007',
    jti: '00000000-0000-4000-8000-000000000008',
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

async function submitRequest(
  stub: LedgerStub,
  params: {
    id: string;
    operation: 'update' | 'delete';
    folder: string;
    key: string;
    requesterSub: string;
    now?: number;
  }
): Promise<string> {
  const now = params.now ?? Date.now();
  const submitted = await stub.submit({
    id: params.id,
    operation: params.operation,
    folder: params.folder,
    key: params.key,
    reasonCode: params.operation === 'delete' ? 'decommission' : 'key_rotation',
    ticketRef: 'PR#9001',
    requesterSub: params.requesterSub,
    now,
  });
  if (!submitted.ok) throw new Error(`submit failed: ${JSON.stringify(submitted)}`);
  return params.id;
}

async function approveRequest(stub: LedgerStub, requestId: string): Promise<void> {
  const now = Date.now();
  const nonceHash = `nonce-${requestId}`;
  const challenged = await stub.issueChallenge({
    requestId,
    approverSub: 'admin-1',
    decision: 'approve',
    nonceHash,
    now,
  });
  if (!challenged.ok) throw new Error(`challenge failed: ${JSON.stringify(challenged)}`);
  const approved = await stub.approve({
    requestId,
    approverSub: 'admin-1',
    nonceHash,
    staffJti: `jti-${requestId}`,
    now,
  });
  if (!approved.ok) throw new Error(`approve failed: ${JSON.stringify(approved)}`);
}

async function approvedDeleteRequest(stub: LedgerStub, key: string): Promise<string> {
  const id = crypto.randomUUID();
  await submitRequest(stub, {
    id,
    operation: 'delete',
    folder: '/workloads/write-race-app',
    key,
    requesterSub: 'requester-delete',
  });
  await approveRequest(stub, id);
  return id;
}

async function approvedWriteWithSlot(stub: LedgerStub, slotTokenHash: string): Promise<string> {
  const id = crypto.randomUUID();
  await submitRequest(stub, {
    id,
    operation: 'update',
    folder: WRITE_FOLDER,
    key: WRITE_KEY,
    requesterSub: 'requester-serve',
  });
  await approveRequest(stub, id);
  const opened = await stub.openSlot({
    requestId: id,
    requesterSub: 'requester-serve',
    slotTokenHash,
    now: Date.now(),
  });
  if (!opened.ok) throw new Error(`openSlot failed: ${JSON.stringify(opened)}`);
  return id;
}

async function raceLedgerCalls<T>(
  stub: LedgerStub,
  first: (instance: SecretCrudDO) => Promise<T>,
  second: (instance: SecretCrudDO) => Promise<T>
): Promise<{ first: T; second: T }> {
  const firstEntered = Promise.withResolvers<void>();
  const secondEntered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const original = AuditLog.prototype.prepareAppend;
  let calls = 0;
  const spy = vi.spyOn(AuditLog.prototype, 'prepareAppend').mockImplementation(async function (
    this: AuditLog,
    ...args
  ) {
    calls += 1;
    if (calls === 1) {
      firstEntered.resolve();
      await release.promise;
    } else if (calls === 2) {
      secondEntered.resolve();
    }
    return await original.apply(this, args);
  });
  try {
    return await runInDurableObject(stub, async instance => {
      const firstPromise = first(instance);
      await firstEntered.promise;
      const secondPromise = second(instance);
      // Under the serialized ledger the second call cannot reach audit preparation while
      // the first is paused; without it the race lands well inside this window.
      const timeout = Promise.withResolvers<void>();
      const timer = setTimeout(timeout.resolve, 200);
      try {
        await Promise.race([secondEntered.promise, timeout.promise]);
      } finally {
        clearTimeout(timer);
      }
      release.resolve();
      const firstResult = await firstPromise;
      const secondResult = await secondPromise;
      return { first: firstResult, second: secondResult };
    });
  } finally {
    release.resolve();
    spy.mockRestore();
  }
}

async function storedStatus(stub: LedgerStub, requestId: string): Promise<string | undefined> {
  const rows = await runInDurableObject(stub, (_instance, state) =>
    state.storage.sql
      .exec<{ status: string }>('SELECT status FROM secret_change_requests WHERE id = ?', requestId)
      .toArray()
  );
  return rows[0]?.status;
}

async function auditTypes(stub: LedgerStub, requestId: string): Promise<string[]> {
  const rows = await runInDurableObject(stub, (_instance, state) =>
    state.storage.sql
      .exec<{ event: string }>('SELECT event FROM audit_event ORDER BY seq')
      .toArray()
  );
  return rows
    .map(
      row =>
        JSON.parse(row.event) as {
          type: string;
          data: { attributes: { requestId?: string } };
        }
    )
    .filter(row => row.data.attributes.requestId === requestId)
    .map(row => row.type);
}

async function auditRows(
  stub: LedgerStub
): Promise<Array<{ type: string; attributes: Record<string, unknown> }>> {
  const rows = await runInDurableObject(stub, (_instance, state) =>
    state.storage.sql
      .exec<{ event: string }>('SELECT event FROM audit_event ORDER BY seq')
      .toArray()
  );
  return rows.map(row => {
    const parsed = JSON.parse(row.event) as {
      type: string;
      data: { attributes: Record<string, unknown> };
    };
    return { type: parsed.type, attributes: parsed.data.attributes };
  });
}

async function activeRequestCount(stub: LedgerStub, requesterSub: string): Promise<number> {
  const rows = await runInDurableObject(stub, (_instance, state) =>
    state.storage.sql
      .exec<{ count: number }>(
        `SELECT COUNT(*) AS count FROM secret_change_requests
         WHERE requester_sub = ? AND status IN ('pending_approvals', 'approved_awaiting_write', 'executing')`,
        requesterSub
      )
      .toArray()
  );
  return rows[0]?.count ?? 0;
}

async function setSlotExpiry(
  stub: LedgerStub,
  requestId: string,
  expiresAt: number
): Promise<void> {
  await runInDurableObject(stub, (_instance, state) => {
    state.storage.sql.exec(
      'UPDATE secret_change_requests SET slot_expires_at = ? WHERE id = ?',
      expiresAt,
      requestId
    );
  });
}

async function runQueuedAfterClockAdvances<T>(
  stub: LedgerStub,
  hold: (instance: SecretCrudDO) => Promise<unknown>,
  queued: (instance: SecretCrudDO) => Promise<T>,
  advanceClock: () => void
): Promise<T> {
  const firstEntered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const original = AuditLog.prototype.prepareAppend;
  let calls = 0;
  const spy = vi.spyOn(AuditLog.prototype, 'prepareAppend').mockImplementation(async function (
    this: AuditLog,
    ...args
  ) {
    calls += 1;
    if (calls === 1) {
      firstEntered.resolve();
      await release.promise;
    }
    return await original.apply(this, args);
  });
  try {
    return await runInDurableObject(stub, async instance => {
      const holdPromise = hold(instance);
      await firstEntered.promise;
      const queuedPromise = queued(instance);
      // Let the queued call pass its capability check and reach the ledger queue before
      // the clock moves past the slot deadline.
      await new Promise(resolve => setTimeout(resolve, 0));
      advanceClock();
      release.resolve();
      await holdPromise;
      return await queuedPromise;
    });
  } finally {
    release.resolve();
    spy.mockRestore();
  }
}

describe('secret-crud distributed resilience', () => {
  beforeEach(async () => {
    NOW = Date.now();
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
    ).resolves.toMatchObject({ status: 'approved_awaiting_write' });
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

  it('serializes concurrent consumeSlot claims so a single-use slot is consumed once', async () => {
    SecretCrudDO.policyIndexOverride = WRITE_POLICIES_INDEX;
    const stub = getSecretCrudStub(env, config);
    const slotTokenHash = 'race-slot-hash';
    const requestId = await approvedWriteWithSlot(stub, slotTokenHash);
    const consume = (instance: SecretCrudDO) =>
      instance.consumeSlot({
        requestId,
        requesterSub: 'requester-serve',
        slotTokenHash,
        protocolVersion: 2,
        now: Date.now(),
      });

    const { first, second } = await raceLedgerCalls(stub, consume, consume);

    expect(first).toMatchObject({ ok: true });
    expect(second).toEqual({ ok: false, reason: 'already_executing' });
    expect(
      (await auditTypes(stub, requestId)).filter(
        type => type === 'ai.kilo.sts.secret_crud.production_write_claimed'
      )
    ).toHaveLength(1);
  });

  it('serializes concurrent claimDelete calls so a single-use delete approval is claimed once', async () => {
    const stub = getSecretCrudStub(env, config);
    const requestId = await approvedDeleteRequest(stub, 'RACE_DELETE_KEY');
    const claim = (attemptId: string) => (instance: SecretCrudDO) =>
      instance.claimDelete({
        requestId,
        requesterSub: 'requester-delete',
        attemptId,
        deadlineMs: Date.now() + 60_000,
        now: Date.now(),
      });

    const { first, second } = await raceLedgerCalls(
      stub,
      claim('race-attempt-a'),
      claim('race-attempt-b')
    );

    expect(first).toMatchObject({ ok: true });
    expect(second).toEqual({ ok: false, reason: 'already_executing' });
    expect(await storedStatus(stub, requestId)).toBe('executing');
    expect(
      (await auditTypes(stub, requestId)).filter(
        type => type === 'ai.kilo.sts.secret_crud.production_delete_claimed'
      )
    ).toHaveLength(1);
  });

  it('serializes reject against consumeSlot so a committed rejection is never overwritten', async () => {
    SecretCrudDO.policyIndexOverride = WRITE_POLICIES_INDEX;
    const stub = getSecretCrudStub(env, config);
    const slotTokenHash = 'race-reject-slot-hash';
    const requestId = await approvedWriteWithSlot(stub, slotTokenHash);
    const rejectNonce = `reject-nonce-${requestId}`;
    const challenged = await stub.issueChallenge({
      requestId,
      approverSub: 'admin-2',
      decision: 'reject',
      nonceHash: rejectNonce,
      now: Date.now(),
    });
    expect(challenged).toMatchObject({ ok: true });
    const reject = (instance: SecretCrudDO) =>
      instance.reject({
        requestId,
        approverSub: 'admin-2',
        nonceHash: rejectNonce,
        staffJti: `reject-jti-${requestId}`,
        now: Date.now(),
      });
    const consume = (instance: SecretCrudDO) =>
      instance.consumeSlot({
        requestId,
        requesterSub: 'requester-serve',
        slotTokenHash,
        now: Date.now(),
      });

    const { first, second } = await raceLedgerCalls(stub, reject, consume);

    expect(first).toMatchObject({ ok: true });
    expect(second).toEqual({ ok: false, reason: 'request_not_awaiting_write' });
    expect(await storedStatus(stub, requestId)).toBe('rejected');
  });

  it('serializes duplicate concurrent submit calls for the same key', async () => {
    const stub = getSecretCrudStub(env, config);
    const key = 'RACE_DUPLICATE_KEY';
    const submit = (id: string) => (instance: SecretCrudDO) =>
      instance.submit({
        id,
        operation: 'update',
        folder: WRITE_FOLDER,
        key,
        reasonCode: 'key_rotation',
        ticketRef: 'PR#9001',
        requesterSub: 'requester',
        now: Date.now(),
      });

    const { first, second } = await raceLedgerCalls(
      stub,
      submit(crypto.randomUUID()),
      submit(crypto.randomUUID())
    );

    expect(first).toMatchObject({ ok: true });
    expect(second).toEqual({ ok: false, reason: 'duplicate_pending_request' });
    const rows = await runInDurableObject(stub, (_instance, state) =>
      state.storage.sql
        .exec<{ count: number }>(
          `SELECT COUNT(*) AS count FROM secret_change_requests
           WHERE folder = ? AND key = ?
             AND status IN ('pending_approvals', 'approved_awaiting_write', 'executing')`,
          WRITE_FOLDER,
          key
        )
        .toArray()
    );
    expect(rows[0]?.count).toBe(1);
  });

  it('serializes concurrent submit calls at the per-requester active limit', async () => {
    const stub = getSecretCrudStub(env, config);
    const requesterSub = 'requester-replay';
    for (let index = 0; index < 4; index += 1) {
      await submitRequest(stub, {
        id: crypto.randomUUID(),
        operation: 'update',
        folder: WRITE_FOLDER,
        key: `CAP_FILL_${index}`,
        requesterSub,
      });
    }
    const submit = (key: string) => (instance: SecretCrudDO) =>
      instance.submit({
        id: crypto.randomUUID(),
        operation: 'update',
        folder: WRITE_FOLDER,
        key,
        reasonCode: 'key_rotation',
        ticketRef: 'PR#9001',
        requesterSub,
        now: Date.now(),
      });

    const { first, second } = await raceLedgerCalls(
      stub,
      submit('CAP_RACE_A'),
      submit('CAP_RACE_B')
    );

    expect(first).toMatchObject({ ok: true });
    expect(second).toEqual({ ok: false, reason: 'requester_limit_reached' });
    expect(await activeRequestCount(stub, requesterSub)).toBe(5);
  });

  it('serializes markExecuted against markFailed so a terminal execution is not overwritten', async () => {
    const stub = getSecretCrudStub(env, config);
    const requestId = await approvedDeleteRequest(stub, 'RACE_SETTLE_KEY');
    const claimed = await stub.claimDelete({
      requestId,
      requesterSub: 'requester-delete',
      attemptId: 'race-settle-attempt',
      deadlineMs: Date.now() + 60_000,
      now: Date.now(),
    });
    expect(claimed).toMatchObject({ ok: true });
    const markExecuted = (instance: SecretCrudDO) =>
      instance.markExecuted({
        requestId,
        requesterSub: 'requester-delete',
        infisicalVersion: 7,
        now: Date.now(),
      });
    const markFailed = (instance: SecretCrudDO) =>
      instance.markFailed({
        requestId,
        requesterSub: 'requester-delete',
        failureCode: 'execution_error',
        now: Date.now(),
      });

    const { first, second } = await raceLedgerCalls(stub, markExecuted, markFailed);

    expect(first).toMatchObject({ ok: true });
    expect(second).toEqual({ ok: false, reason: 'request_not_awaiting_write' });
    expect(await storedStatus(stub, requestId)).toBe('executed');
  });

  it('refuses a queued consumeSlot once the object clock passes slot expiry while it waits', async () => {
    SecretCrudDO.policyIndexOverride = WRITE_POLICIES_INDEX;
    const stub = getSecretCrudStub(env, config);
    const slotTokenHash = 'race-clock-consuming-slot';
    const requestId = await approvedWriteWithSlot(stub, slotTokenHash);
    const baseNow = Date.now();
    const expiry = baseNow + 1_000;
    await setSlotExpiry(stub, requestId, expiry);
    let clock = baseNow;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => clock);
    try {
      const result = await runQueuedAfterClockAdvances(
        stub,
        instance =>
          instance.submit({
            id: crypto.randomUUID(),
            operation: 'update',
            folder: WRITE_FOLDER,
            key: 'RACE_CLOCK_HOLD_KEY',
            reasonCode: 'key_rotation',
            ticketRef: 'PR#9001',
            requesterSub: 'requester-serve',
            now: clock,
          }),
        instance =>
          instance.consumeSlot({
            requestId,
            requesterSub: 'requester-serve',
            slotTokenHash,
            protocolVersion: 2,
            now: clock,
          }),
        () => {
          clock = expiry + 1_000;
        }
      );

      expect(result).toEqual({ ok: false, reason: 'slot_expired' });
      expect(await storedStatus(stub, requestId)).toBe('expired');
      expect(
        (await auditTypes(stub, requestId)).filter(
          type => type === 'ai.kilo.sts.secret_crud.production_write_claimed'
        )
      ).toHaveLength(0);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('refuses a queued consumeSlot once the object clock passes its dispatch deadline', async () => {
    SecretCrudDO.policyIndexOverride = WRITE_POLICIES_INDEX;
    const stub = getSecretCrudStub(env, config);
    const slotTokenHash = 'queued-deadline-consuming-slot';
    const requestId = await approvedWriteWithSlot(stub, slotTokenHash);
    const baseNow = Date.now();
    const deadlineMs = baseNow + 1_000;
    let clock = baseNow;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => clock);
    try {
      const result = await runQueuedAfterClockAdvances(
        stub,
        instance =>
          instance.submit({
            id: crypto.randomUUID(),
            operation: 'update',
            folder: WRITE_FOLDER,
            key: 'QUEUED_DEADLINE_HOLD_KEY',
            reasonCode: 'key_rotation',
            ticketRef: 'PR#9001',
            requesterSub: 'requester-serve',
            now: clock,
          }),
        instance =>
          instance.consumeSlot({
            requestId,
            requesterSub: 'requester-serve',
            slotTokenHash,
            protocolVersion: 2,
            attemptId: 'queued-deadline-attempt',
            deadlineMs,
            // The caller timestamp stays before dispatch, but the object clock moves past the
            // deadline while this RPC is queued behind the held ledger call.
            now: baseNow,
          }),
        () => {
          clock = deadlineMs;
        }
      );

      expect(result).toEqual({ ok: false, deadlineExceeded: true });
      expect(await storedStatus(stub, requestId)).toBe('approved_awaiting_write');
      expect(
        (await auditTypes(stub, requestId)).filter(
          type => type === 'ai.kilo.sts.secret_crud.production_write_claimed'
        )
      ).toHaveLength(0);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('refuses a queued openSlot once the object clock passes slot expiry while it waits', async () => {
    SecretCrudDO.policyIndexOverride = WRITE_POLICIES_INDEX;
    const stub = getSecretCrudStub(env, config);
    const requestId = crypto.randomUUID();
    await submitRequest(stub, {
      id: requestId,
      operation: 'update',
      folder: WRITE_FOLDER,
      key: WRITE_KEY,
      requesterSub: 'requester-serve',
    });
    await approveRequest(stub, requestId);
    const baseNow = Date.now();
    const expiry = baseNow + 1_000;
    await setSlotExpiry(stub, requestId, expiry);
    let clock = baseNow;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => clock);
    try {
      const result = await runQueuedAfterClockAdvances(
        stub,
        instance =>
          instance.submit({
            id: crypto.randomUUID(),
            operation: 'update',
            folder: WRITE_FOLDER,
            key: 'RACE_CLOCK_OPEN_HOLD_KEY',
            reasonCode: 'key_rotation',
            ticketRef: 'PR#9001',
            requesterSub: 'requester-serve',
            now: clock,
          }),
        instance =>
          instance.openSlot({
            requestId,
            requesterSub: 'requester-serve',
            slotTokenHash: 'race-clock-open-slot',
            now: clock,
          }),
        () => {
          clock = expiry + 1_000;
        }
      );

      expect(result).toEqual({ ok: false, reason: 'slot_expired' });
      expect(await storedStatus(stub, requestId)).toBe('expired');
      expect(
        (await auditTypes(stub, requestId)).filter(
          type => type === 'ai.kilo.sts.secret_crud.slot_opened'
        )
      ).toHaveLength(0);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('releases the ledger queue when audit preparation fails before a commit', async () => {
    const stub = getSecretCrudStub(env, config);
    const spy = vi
      .spyOn(AuditLog.prototype, 'prepareAppend')
      .mockRejectedValueOnce(new Error('audit prepare failed'));
    const key = 'RACE_RECOVERY_KEY';
    const secondId = crypto.randomUUID();
    try {
      await runInDurableObject(stub, async instance => {
        await expect(
          instance.submit({
            id: crypto.randomUUID(),
            operation: 'update',
            folder: WRITE_FOLDER,
            key,
            reasonCode: 'key_rotation',
            ticketRef: 'PR#9001',
            requesterSub: 'requester',
            now: Date.now(),
          })
        ).rejects.toThrow('audit prepare failed');
        const recovered = await instance.submit({
          id: secondId,
          operation: 'update',
          folder: WRITE_FOLDER,
          key,
          reasonCode: 'key_rotation',
          ticketRef: 'PR#9001',
          requesterSub: 'requester',
          now: Date.now(),
        });
        expect(recovered).toMatchObject({ ok: true });
      });
    } finally {
      spy.mockRestore();
    }
    expect(await storedStatus(stub, secondId)).toBe('pending_approvals');
  });

  it('stops settlement retries once the delete route deadline is exhausted', async () => {
    const real = getSecretCrudStub(env, config);
    stubAxiomOk();
    let clock = Date.now();
    const d = deps({ now: () => clock });
    const requestId = await approvedDelete(d, '/workloads/fly-app', 'SETTLE_DEADLINE_KEY');
    if (d.client === null) throw new Error('missing CRUD client');
    const deleted = vi.spyOn(d.client, 'deleteSecretForCrud');
    let markCalls = 0;
    let targetCalls = 0;
    const sleeps: number[] = [];
    const makeLedger = () =>
      ledgerWith(real, {
        markExecuted: async () => {
          markCalls += 1;
          clock += 33_251;
          throw new Error('markExecuted past route deadline');
        },
        target: async params => {
          targetCalls += 1;
          return real.target(params);
        },
      });
    d.ledger = makeLedger();
    d.freshLedger = makeLedger;
    d.sleep = async ms => {
      sleeps.push(ms);
    };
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
    expect(deleted).toHaveBeenCalledOnce();
    expect(markCalls).toBe(1);
    expect(targetCalls).toBe(0);
    expect(sleeps).toEqual([]);
    expect(await storedStatus(real, requestId)).toBe('executing');
    expect(await auditTypes(real, requestId)).not.toContain('ai.kilo.sts.secret_crud.failed');
  });

  it('stops settlement retries once the execute-write route deadline is exhausted', async () => {
    SecretCrudDO.policyIndexOverride = WRITE_POLICIES_INDEX;
    const real = getSecretCrudStub(env, config);
    let clock = Date.now();
    const d = deps({
      now: () => clock,
      policies: WRITE_POLICIES_INDEX.forEnvironment('production'),
    });
    const requestId = crypto.randomUUID();
    await submitRequest(real, {
      id: requestId,
      operation: 'update',
      folder: WRITE_FOLDER,
      key: WRITE_KEY,
      requesterSub: 'requester-serve',
    });
    await approveRequest(real, requestId);
    if (d.client === null) throw new Error('missing CRUD client');
    const written = vi.spyOn(d.client, 'writeSecretForCrud');
    let markCalls = 0;
    let targetCalls = 0;
    const sleeps: number[] = [];
    const makeLedger = () =>
      ledgerWith(real, {
        markExecuted: async () => {
          markCalls += 1;
          clock += 23_251;
          throw new Error('markExecuted past route deadline');
        },
        target: async params => {
          targetCalls += 1;
          return real.target(params);
        },
      });
    d.ledger = makeLedger();
    d.freshLedger = makeLedger;
    d.sleep = async ms => {
      sleeps.push(ms);
    };
    try {
      await expect(
        serveSecretCrud(
          STS_SECRET_CRUD_EXECUTE_WRITE_PATH,
          {
            requestId,
            value: 'deadline-bounded-value',
            acknowledgeDuplicateOfShared: false,
          },
          await executeWriteStaff('requester-serve', requestId, 'deadline-bounded-value'),
          d
        )
      ).resolves.toEqual({ status: 'unavailable', retryAfterSeconds: 30 });
    } finally {
      vi.unstubAllGlobals();
    }
    expect(written).toHaveBeenCalledOnce();
    expect(markCalls).toBe(1);
    expect(targetCalls).toBe(0);
    expect(sleeps).toEqual([]);
    expect(await storedStatus(real, requestId)).toBe('executing');
    expect(await auditTypes(real, requestId)).not.toContain('ai.kilo.sts.secret_crud.failed');
  });

  it('backs off and retries settlement after consecutive markExecuted and readback transport failures', async () => {
    const real = getSecretCrudStub(env, config);
    stubAxiomOk();
    const d = deps();
    const requestId = await approvedDelete(d, '/workloads/fly-app', 'SETTLE_TRANSPORT_RETRY_KEY');
    if (d.client === null) throw new Error('missing CRUD client');
    const deleted = vi.spyOn(d.client, 'deleteSecretForCrud');
    let freshCalls = 0;
    let markCalls = 0;
    let targetCalls = 0;
    const sleeps: number[] = [];
    const makeLedger = () =>
      ledgerWith(real, {
        markExecuted: async params => {
          markCalls += 1;
          if (markCalls === 1) throw new Error('markExecuted transport failed');
          return real.markExecuted(params);
        },
        target: async params => {
          targetCalls += 1;
          if (targetCalls === 1) throw new Error('target transport failed');
          return real.target(params);
        },
      });
    d.ledger = makeLedger();
    d.freshLedger = () => {
      freshCalls += 1;
      return makeLedger();
    };
    d.sleep = async ms => {
      sleeps.push(ms);
    };
    try {
      await expect(
        serveSecretCrud(
          STS_SECRET_CRUD_EXECUTE_DELETE_PATH,
          { requestId },
          staff('requester-delete'),
          d
        )
      ).resolves.toMatchObject({ status: 'ok', request: { status: 'executed' } });
    } finally {
      vi.unstubAllGlobals();
    }
    expect(deleted).toHaveBeenCalledOnce();
    expect(freshCalls).toBeGreaterThanOrEqual(2);
    expect(sleeps.length).toBeGreaterThanOrEqual(2);
    expect(sleeps[0]).toBeGreaterThan(0);
    expect(sleeps[1]).toBeGreaterThan(sleeps[0]);
    expect(
      (await auditTypes(real, requestId)).filter(
        type => type === 'ai.kilo.sts.secret_crud.executed'
      )
    ).toHaveLength(1);
  });

  it.each(['not_staff', 'not_configured'] as const)(
    'keeps retrying markExecuted when readback returns a live %s refusal',
    async reason => {
      const real = getSecretCrudStub(env, config);
      stubAxiomOk();
      const d = deps();
      const requestId = await approvedDelete(d, '/workloads/fly-app', 'SETTLE_LIVE_REFUSAL_KEY');
      if (d.client === null) throw new Error('missing CRUD client');
      const deleted = vi.spyOn(d.client, 'deleteSecretForCrud');
      let markCalls = 0;
      const makeLedger = () =>
        ledgerWith(real, {
          markExecuted: async params => {
            markCalls += 1;
            if (markCalls === 1) throw new Error('markExecuted transport failed');
            return real.markExecuted(params);
          },
          target: async () => ({ reason }),
        });
      d.ledger = makeLedger();
      d.freshLedger = makeLedger;
      d.sleep = async () => {};
      try {
        await expect(
          serveSecretCrud(
            STS_SECRET_CRUD_EXECUTE_DELETE_PATH,
            { requestId },
            staff('requester-delete'),
            d
          )
        ).resolves.toMatchObject({ status: 'ok', request: { status: 'executed' } });
      } finally {
        vi.unstubAllGlobals();
      }
      expect(deleted).toHaveBeenCalledOnce();
      expect(
        (await auditTypes(real, requestId)).filter(
          type => type === 'ai.kilo.sts.secret_crud.executed'
        )
      ).toHaveLength(1);
    }
  );

  it.each(['not_staff', 'not_configured'] as const)(
    'recovers a lost markExecuted reply through idempotent retry when readback refuses with %s',
    async reason => {
      const real = getSecretCrudStub(env, config);
      stubAxiomOk();
      const d = deps();
      const requestId = await approvedDelete(d, '/workloads/fly-app', 'SETTLE_LOST_REPLY_KEY');
      if (d.client === null) throw new Error('missing CRUD client');
      const deleted = vi.spyOn(d.client, 'deleteSecretForCrud');
      let markCalls = 0;
      const makeLedger = () =>
        ledgerWith(real, {
          markExecuted: async params => {
            markCalls += 1;
            if (markCalls === 1) {
              await real.markExecuted(params);
              throw new Error('lost markExecuted reply');
            }
            return real.markExecuted(params);
          },
          target: async () => ({ reason }),
        });
      d.ledger = makeLedger();
      d.freshLedger = makeLedger;
      d.sleep = async () => {};
      try {
        await expect(
          serveSecretCrud(
            STS_SECRET_CRUD_EXECUTE_DELETE_PATH,
            { requestId },
            staff('requester-delete'),
            d
          )
        ).resolves.toMatchObject({ status: 'ok', request: { status: 'executed' } });
      } finally {
        vi.unstubAllGlobals();
      }
      expect(deleted).toHaveBeenCalledOnce();
      expect(
        (await auditTypes(real, requestId)).filter(
          type => type === 'ai.kilo.sts.secret_crud.executed'
        )
      ).toHaveLength(1);
    }
  );

  it('audits a settlement refusal through the refreshed ledger stub', async () => {
    const real = getSecretCrudStub(env, config);
    stubAxiomOk();
    const d = deps();
    const requestId = await approvedDelete(d, '/workloads/fly-app', 'SETTLE_REFRESH_AUDIT_KEY');
    let freshTargetCalls = 0;
    d.ledger = ledgerWith(real, {
      markExecuted: async () => {
        throw new Error('old wedged markExecuted');
      },
      target: async () => {
        throw new Error('old wedged target');
      },
      recordAudit: async () => {
        throw new Error('old wedged recordAudit');
      },
    });
    d.freshLedger = () =>
      ledgerWith(real, {
        markExecuted: async () => ({ ok: false, reason: 'not_found' }),
        target: async params => {
          freshTargetCalls += 1;
          if (freshTargetCalls === 1) return { reason: 'not_configured' };
          return real.target(params);
        },
      });
    d.sleep = async () => {};
    try {
      await expect(
        serveSecretCrud(
          STS_SECRET_CRUD_EXECUTE_DELETE_PATH,
          { requestId },
          staff('requester-delete'),
          d
        )
      ).resolves.toEqual({ status: 'refused', reason: 'not_found' });
    } finally {
      vi.unstubAllGlobals();
    }
    expect(freshTargetCalls).toBeGreaterThanOrEqual(2);
    expect(
      (await auditTypes(real, requestId)).filter(type => type === 'ai.kilo.sts.secret_crud.denied')
    ).toHaveLength(1);
  });

  it('stops settlement on a genuine missing row without marking it failed', async () => {
    const real = getSecretCrudStub(env, config);
    stubAxiomOk();
    const d = deps();
    const requestId = await approvedDelete(d, '/workloads/fly-app', 'SETTLE_MISSING_ROW_KEY');
    if (d.client === null) throw new Error('missing CRUD client');
    const deleted = vi.spyOn(d.client, 'deleteSecretForCrud');
    const makeLedger = () =>
      ledgerWith(real, {
        markExecuted: async () => {
          throw new Error('markExecuted transport failed');
        },
        target: async () => null,
      });
    d.ledger = makeLedger();
    d.freshLedger = makeLedger;
    d.sleep = async () => {};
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
    expect(deleted).toHaveBeenCalledOnce();
    expect(await storedStatus(real, requestId)).toBe('executing');
    expect(await auditTypes(real, requestId)).not.toContain('ai.kilo.sts.secret_crud.failed');
  });

  it('makes SecretCrudDO.markExecuted idempotent only for the owning requester and matching version', async () => {
    const stub = getSecretCrudStub(env, config);
    const requestId = await approvedDeleteRequest(stub, 'IDEMPOTENT_SETTLE_KEY');
    const now = Date.now();
    await expect(
      stub.claimDelete({
        requestId,
        requesterSub: 'requester-delete',
        protocolVersion: 2,
        attemptId: 'idempotent-settle',
        deadlineMs: now + 10_000,
        now,
      })
    ).resolves.toMatchObject({ ok: true, request: { status: 'executing' } });
    const params = {
      requestId,
      requesterSub: 'requester-delete',
      infisicalVersion: 7,
      now,
    };
    const first = await stub.markExecuted(params);
    if (!first.ok) throw new Error('first markExecuted failed');
    const updatedAt = await runInDurableObject(stub, (_instance, state) =>
      state.storage.sql
        .exec<{ updated_at: number }>(
          'SELECT updated_at FROM secret_change_requests WHERE id = ?',
          requestId
        )
        .one()
    );
    const retry = await stub.markExecuted({ ...params, now: now + 1_000 });
    expect(retry).toEqual({ ok: true, request: first.request });
    expect(
      await runInDurableObject(stub, (_instance, state) =>
        state.storage.sql
          .exec<{ updated_at: number }>(
            'SELECT updated_at FROM secret_change_requests WHERE id = ?',
            requestId
          )
          .one()
      )
    ).toEqual(updatedAt);
    expect(
      (await auditTypes(stub, requestId)).filter(
        type => type === 'ai.kilo.sts.secret_crud.executed'
      )
    ).toHaveLength(1);
    await expect(stub.markExecuted({ ...params, infisicalVersion: 8 })).resolves.toEqual({
      ok: false,
      reason: 'request_not_awaiting_write',
    });
    await expect(
      stub.markExecuted({ ...params, requesterSub: 'requester-serve' })
    ).resolves.toEqual({ ok: false, reason: 'not_requester' });
    await runInDurableObject(stub, async instance => {
      await expect(
        Reflect.apply(instance.markExecuted, instance, [{ requestId, now, infisicalVersion: 7 }])
      ).resolves.toEqual({ ok: false, reason: 'not_requester' });
    });
  });

  it('execute-write refuses a delayed shared read past the pre-mutation budget without writing', async () => {
    SecretCrudDO.policyIndexOverride = WRITE_POLICIES_INDEX;
    const real = getSecretCrudStub(env, config);
    const base = Date.now();
    let clock = base;
    const d = deps({
      now: () => clock,
      policies: WRITE_POLICIES_INDEX.forEnvironment('production'),
    });
    const requestId = crypto.randomUUID();
    await submitRequest(real, {
      id: requestId,
      operation: 'update',
      folder: WRITE_FOLDER,
      key: WRITE_KEY,
      requesterSub: 'requester-serve',
      now: base,
    });
    await approveRequest(real, requestId);
    if (d.client === null) throw new Error('missing CRUD client');
    let observedDeadline: number | undefined;
    d.client.readFolderForCrud = async (_env, _folder, deadlineMs) => {
      observedDeadline = deadlineMs;
      // Delayed `/shared` read: still before the route deadline, past the reserved budget.
      clock = base + 15_000;
      return { status: 'fresh', entries: [], hidden: 0 };
    };
    const written = vi.spyOn(d.client, 'writeSecretForCrud');

    await expect(
      serveSecretCrud(
        STS_SECRET_CRUD_EXECUTE_WRITE_PATH,
        {
          requestId,
          value: 'pre-mutation-deadline-value',
          acknowledgeDuplicateOfShared: false,
        },
        await executeWriteStaff('requester-serve', requestId, 'pre-mutation-deadline-value'),
        d
      )
    ).resolves.toEqual({ status: 'unavailable', retryAfterSeconds: 30 });
    expect(observedDeadline).toBeDefined();
    expect(observedDeadline!).toBeLessThan(base + 18_000);
    expect(written).not.toHaveBeenCalled();
    expect(await storedStatus(real, requestId)).toBe('failed');
  });

  it('does not write when the entitlement recheck returns after the pre-mutation budget', async () => {
    SecretCrudDO.policyIndexOverride = WRITE_POLICIES_INDEX;
    const real = getSecretCrudStub(env, config);
    const base = Date.now();
    let clock = base;
    const d = deps({
      now: () => clock,
      policies: WRITE_POLICIES_INDEX.forEnvironment('production'),
    });
    const requestId = crypto.randomUUID();
    await submitRequest(real, {
      id: requestId,
      operation: 'update',
      folder: WRITE_FOLDER,
      key: WRITE_KEY,
      requesterSub: 'requester-serve',
      now: base,
    });
    await approveRequest(real, requestId);
    d.ledger = ledgerWith(real, {
      stillEntitled: async params => {
        const entitled = await real.stillEntitled(params);
        // The live recheck resolves only after the pre-mutation budget is spent.
        clock = base + 13_001;
        return entitled;
      },
    });
    if (d.client === null) throw new Error('missing CRUD client');
    const written = vi.spyOn(d.client, 'writeSecretForCrud');

    await expect(
      serveSecretCrud(
        STS_SECRET_CRUD_EXECUTE_WRITE_PATH,
        {
          requestId,
          value: 'entitlement-overrun-value',
          acknowledgeDuplicateOfShared: false,
        },
        await executeWriteStaff('requester-serve', requestId, 'entitlement-overrun-value'),
        d
      )
    ).resolves.toEqual({ status: 'unavailable', retryAfterSeconds: 30 });
    expect(written).not.toHaveBeenCalled();
    expect(await storedStatus(real, requestId)).toBe('failed');
    expect(await activeRequestCount(real, 'requester-serve')).toBe(0);
  });

  it('bounds the execute-write entitlement recheck by the reserved pre-mutation budget', async () => {
    SecretCrudDO.policyIndexOverride = WRITE_POLICIES_INDEX;
    const real = getSecretCrudStub(env, config);
    const base = Date.now();
    let clock = base;
    const d = deps({
      now: () => clock,
      policies: WRITE_POLICIES_INDEX.forEnvironment('production'),
    });
    const requestId = crypto.randomUUID();
    await submitRequest(real, {
      id: requestId,
      operation: 'update',
      folder: WRITE_FOLDER,
      key: WRITE_KEY,
      requesterSub: 'requester-serve',
      now: base,
    });
    await approveRequest(real, requestId);
    if (d.client === null) throw new Error('missing CRUD client');
    d.client.readFolderForCrud = async () => {
      // Leave only 1 ms of the pre-mutation budget for the live recheck.
      clock = base + 12_999;
      return { status: 'fresh', entries: [], hidden: 0 };
    };
    d.ledger = ledgerWith(real, {
      stillEntitled: () => new Promise<never>(() => {}),
    });
    const written = vi.spyOn(d.client, 'writeSecretForCrud');

    await expect(
      serveSecretCrud(
        STS_SECRET_CRUD_EXECUTE_WRITE_PATH,
        {
          requestId,
          value: 'entitlement-timeout-value',
          acknowledgeDuplicateOfShared: false,
        },
        await executeWriteStaff('requester-serve', requestId, 'entitlement-timeout-value'),
        d
      )
    ).resolves.toEqual({ status: 'unavailable', retryAfterSeconds: 30 });
    expect(written).not.toHaveBeenCalled();
    expect(await storedStatus(real, requestId)).toBe('failed');
  }, 3_000);

  it.each(['failed', 'timed_out'] as const)(
    'releases only its own claim and returns unavailable when the write-slot claim RPC %s after commit',
    async mode => {
      SecretCrudDO.policyIndexOverride = WRITE_POLICIES_INDEX;
      const real = getSecretCrudStub(env, config);
      const base = Date.now();
      const d = deps({
        now: () => base,
        policies: WRITE_POLICIES_INDEX.forEnvironment('production'),
      });
      const requestId = crypto.randomUUID();
      await submitRequest(real, {
        id: requestId,
        operation: 'update',
        folder: WRITE_FOLDER,
        key: WRITE_KEY,
        requesterSub: 'requester-serve',
        now: base,
      });
      await approveRequest(real, requestId);
      let observed: Parameters<SecretCrudDeps['ledger']['consumeSlot']>[0] | undefined;
      let freshCalls = 0;
      d.ledger = ledgerWith(real, {
        consumeSlot: async params => {
          observed = params;
          const claimed = await real.consumeSlot(params);
          if (!claimed.ok) return claimed;
          if (mode === 'failed') throw new Error('consumeSlot reply lost after commit');
          return await new Promise<never>(() => {});
        },
      });
      if (mode === 'timed_out') d.ledgerDeadlineMs = 1_000;
      d.freshLedger = () => {
        freshCalls += 1;
        return real;
      };
      if (d.client === null) throw new Error('missing CRUD client');
      const written = vi.spyOn(d.client, 'writeSecretForCrud');

      await expect(
        serveSecretCrud(
          STS_SECRET_CRUD_EXECUTE_WRITE_PATH,
          {
            requestId,
            value: 'claim-rpc-failure-value',
            acknowledgeDuplicateOfShared: false,
          },
          await executeWriteStaff('requester-serve', requestId, 'claim-rpc-failure-value'),
          d
        )
      ).resolves.toEqual({ status: 'unavailable', retryAfterSeconds: 30 });
      expect(observed?.attemptId).toEqual(expect.any(String));
      expect(observed!.attemptId).not.toBe('');
      expect(observed?.deadlineMs).toEqual(expect.any(Number));
      expect(observed!.deadlineMs!).toBeLessThan(base + 18_000);
      expect(freshCalls).toBeGreaterThan(0);
      expect(written).not.toHaveBeenCalled();
      expect(await storedStatus(real, requestId)).toBe('failed');
      expect(await activeRequestCount(real, 'requester-serve')).toBe(0);
    }
  );

  it('markFailed with a mismatched attemptId leaves the executing claim and quota intact', async () => {
    SecretCrudDO.policyIndexOverride = WRITE_POLICIES_INDEX;
    const stub = getSecretCrudStub(env, config);
    const requestId = crypto.randomUUID();
    await submitRequest(stub, {
      id: requestId,
      operation: 'update',
      folder: WRITE_FOLDER,
      key: WRITE_KEY,
      requesterSub: 'requester-serve',
      now: Date.now(),
    });
    await approveRequest(stub, requestId);
    const now = Date.now();
    await expect(
      stub.consumeSlot({
        requestId,
        requesterSub: 'requester-serve',
        protocolVersion: 2,
        attemptId: 'owner-attempt',
        now,
      })
    ).resolves.toMatchObject({ ok: true, request: { status: 'executing' } });

    await expect(
      stub.markFailed({
        requestId,
        requesterSub: 'requester-serve',
        failureCode: 'execution_error',
        attemptId: 'stale-attempt',
        now,
      })
    ).resolves.toEqual({ ok: false, reason: 'request_not_awaiting_write' });
    expect(await storedStatus(stub, requestId)).toBe('executing');
    expect(await activeRequestCount(stub, 'requester-serve')).toBe(1);

    await expect(
      stub.markFailed({
        requestId,
        requesterSub: 'requester-serve',
        failureCode: 'execution_error',
        attemptId: 'owner-attempt',
        now,
      })
    ).resolves.toMatchObject({ ok: true, request: { status: 'failed' } });
    expect(await storedStatus(stub, requestId)).toBe('failed');
    expect(await activeRequestCount(stub, 'requester-serve')).toBe(0);
  });

  it('settles an applied write through a bounded window after the mutation overruns the execute-write deadline', async () => {
    SecretCrudDO.policyIndexOverride = WRITE_POLICIES_INDEX;
    const real = getSecretCrudStub(env, config);
    const base = Date.now();
    let clock = base;
    const d = deps({
      now: () => clock,
      policies: WRITE_POLICIES_INDEX.forEnvironment('production'),
    });
    const requestId = crypto.randomUUID();
    await submitRequest(real, {
      id: requestId,
      operation: 'update',
      folder: WRITE_FOLDER,
      key: WRITE_KEY,
      requesterSub: 'requester-serve',
      now: base,
    });
    await approveRequest(real, requestId);
    if (d.client === null) throw new Error('missing CRUD client');
    let observedWriteDeadline: number | undefined;
    const written = vi.spyOn(d.client, 'writeSecretForCrud').mockImplementation(async params => {
      observedWriteDeadline = params.deadlineMs;
      // The irreversible mutation returns after the route deadline.
      clock = base + 23_251;
      return { status: 'ok', version: 9 };
    });

    await expect(
      serveSecretCrud(
        STS_SECRET_CRUD_EXECUTE_WRITE_PATH,
        {
          requestId,
          value: 'settlement-window-write-value',
          acknowledgeDuplicateOfShared: false,
        },
        await executeWriteStaff('requester-serve', requestId, 'settlement-window-write-value'),
        d
      )
    ).resolves.toMatchObject({
      status: 'ok',
      request: { status: 'executed' },
      version: 9,
    });
    expect(written).toHaveBeenCalledOnce();
    expect(observedWriteDeadline).toBeDefined();
    expect(observedWriteDeadline!).toBeLessThan(base + 18_000);
    expect(await storedStatus(real, requestId)).toBe('executed');
  });

  it('settles an applied delete through a bounded window after the mutation overruns the delete deadline', async () => {
    const real = getSecretCrudStub(env, config);
    stubAxiomOk();
    const base = Date.now();
    let clock = base;
    const d = deps({ now: () => clock });
    const requestId = await approvedDelete(d, '/workloads/fly-app', 'SETTLE_DELETE_OVERRUN_KEY');
    if (d.client === null) throw new Error('missing CRUD client');
    const deleted = vi.spyOn(d.client, 'deleteSecretForCrud').mockImplementation(async () => {
      clock = base + 33_251;
      return { status: 'ok', version: 1 };
    });
    try {
      await expect(
        serveSecretCrud(
          STS_SECRET_CRUD_EXECUTE_DELETE_PATH,
          { requestId },
          staff('requester-delete'),
          d
        )
      ).resolves.toMatchObject({ status: 'ok', request: { status: 'executed' } });
    } finally {
      vi.unstubAllGlobals();
    }
    expect(deleted).toHaveBeenCalledOnce();
    expect(await storedStatus(real, requestId)).toBe('executed');
  });

  it('retries a post-mutation dev audit on a fresh ledger stub after a cached stub transport failure', async () => {
    const real = getSecretCrudStub(env, config);
    const d = deps();
    if (d.client === null) throw new Error('missing CRUD client');
    d.client.hasSecretForCrud = async () => ({ status: 'fresh', exists: true });
    const devWrite = vi.fn(async () => ({ status: 'ok' as const, version: 4 }));
    d.devClient = {
      readFolderForCrud: async () => ({ status: 'fresh', entries: [], hidden: 0 }),
      listMetadataForCrud: async () => ({ status: 'fresh', secrets: [], hidden: 0 }),
      writeSecretForCrud: devWrite,
      deleteSecretForCrud: async () => ({ status: 'ok', version: 1 }),
      ensureFolderForCrud: async () => ({ status: 'ok' }),
    };
    let freshCalls = 0;
    d.ledger = ledgerWith(real, {
      recordAudit: async (record, reportRefusal, capability) => {
        if (record.action === 'dev_write') throw new Error('cached audit stub failed');
        return real.recordAudit(record, reportRefusal, capability);
      },
    });
    d.freshLedger = () => {
      freshCalls += 1;
      return real;
    };

    await expect(
      serveSecretCrud(
        STS_SECRET_CRUD_DEV_WRITE_PATH,
        {
          environment: 'dev',
          folder: WRITE_FOLDER,
          key: WRITE_KEY,
          value: 'dev-resilience-value',
          operation: 'update',
        },
        staff('requester-serve'),
        d
      )
    ).resolves.toEqual({ status: 'ok', version: 4 });
    expect(devWrite).toHaveBeenCalledOnce();
    expect(freshCalls).toBeGreaterThan(0);
    const rows = await auditRows(real);
    expect(
      rows.some(
        row => row.type === 'ai.kilo.sts.secret_crud.dev_write' && row.attributes.key === WRITE_KEY
      )
    ).toBe(true);
  });

  it('returns unavailable when a ledger RPC failure escapes a secret-crud route', async () => {
    const real = getSecretCrudStub(env, config);
    const d = deps();
    d.ledger = ledgerWith(real, {
      submit: async () => {
        throw new Error('ledger submit transport failed');
      },
    });
    await expect(
      serveSecretCrud(
        STS_SECRET_CRUD_SUBMIT_REQUEST_PATH,
        {
          environment: 'production',
          operation: 'delete',
          folder: '/workloads/fly-app',
          key: 'LEDGER_RPC_FAILURE_KEY',
          reasonCode: 'decommission',
          ticketRef: 'PR#9001',
        },
        staff('requester-delete'),
        d
      )
    ).resolves.toEqual({ status: 'unavailable', retryAfterSeconds: 30 });
  });

  it('retries audit target calls on a fresh stub and fails closed when the audit still fails', async () => {
    const real = getSecretCrudStub(env, config);
    const requestId = crypto.randomUUID();
    const base = Date.now();
    const d = deps({ now: () => base });
    let freshCalls = 0;
    d.ledger = ledgerWith(real, {
      target: async () => {
        throw new Error('cached target transport failed');
      },
      recordAudit: async () => {
        throw new Error('cached audit transport failed');
      },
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
    ).resolves.toEqual({ status: 'refused', reason: 'not_found' });
    expect(freshCalls).toBeGreaterThan(0);
    const rows = await auditRows(real);
    expect(
      rows.some(
        row =>
          row.type === 'ai.kilo.sts.secret_crud.denied' && row.attributes.requestId === requestId
      )
    ).toBe(true);

    const dStuck = deps({ now: () => Date.now() });
    const poisonedFresh = ledgerWith(real, {
      target: params => real.target(params),
      recordAudit: async () => {
        throw new Error('fresh audit transport failed');
      },
    });
    dStuck.ledger = ledgerWith(real, {
      target: async () => {
        throw new Error('cached target transport failed');
      },
      recordAudit: async () => {
        throw new Error('cached audit transport failed');
      },
    });
    dStuck.freshLedger = () => poisonedFresh;
    await expect(
      serveSecretCrud(
        STS_SECRET_CRUD_EXECUTE_DELETE_PATH,
        { requestId: crypto.randomUUID() },
        staff('requester-delete'),
        dStuck
      )
    ).resolves.toEqual({ status: 'unavailable', retryAfterSeconds: 30 });
  });

  it('bounds an execute-write shared read through InfisicalClient by the reserved deadline', async () => {
    SecretCrudDO.policyIndexOverride = WRITE_POLICIES_INDEX;
    const real = getSecretCrudStub(env, config);
    const base = Date.now();
    let clock = base;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => clock);
    const d = deps({
      now: () => clock,
      policies: WRITE_POLICIES_INDEX.forEnvironment('production'),
    });
    const requestId = crypto.randomUUID();
    await submitRequest(real, {
      id: requestId,
      operation: 'update',
      folder: WRITE_FOLDER,
      key: WRITE_KEY,
      requesterSub: 'requester-serve',
      now: base,
    });
    await approveRequest(real, requestId);
    const manager = d.crud;
    if (manager === null) throw new Error('missing CRUD manager config');
    let readStarted = false;
    let readAborted = false;
    let writeRequests = 0;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname === '/api/v1/auth/jwt-auth/login') {
        // Leave only the final 100 ms of the reserved pre-mutation budget for the folder read.
        clock = base + 12_900;
        return Response.json({ accessToken: 'synthetic-crud-token', expiresIn: 600 });
      }
      if (url.pathname === '/api/v4/secrets') {
        readStarted = true;
        return await delayedFetchResponse(
          init?.signal,
          500,
          () => Response.json({ secrets: [] }),
          () => {
            readAborted = true;
          }
        );
      }
      if (url.pathname.startsWith('/api/v4/secrets/')) {
        writeRequests += 1;
        return Response.json({ secret: { id: 'synthetic-secret-id', version: 9 } });
      }
      return new Response(null, { status: 502 });
    });
    const client = new InfisicalClient(manager, async () => 'login-jwt', {
      sharePendingLogin: false,
    });
    d.client = client;
    const written = vi.spyOn(client, 'writeSecretForCrud');
    try {
      await expect(
        serveSecretCrud(
          STS_SECRET_CRUD_EXECUTE_WRITE_PATH,
          {
            requestId,
            value: 'delayed-shared-read-value',
            acknowledgeDuplicateOfShared: false,
          },
          await executeWriteStaff('requester-serve', requestId, 'delayed-shared-read-value'),
          d
        )
      ).resolves.toEqual({ status: 'unavailable', retryAfterSeconds: 30 });
      expect(readStarted).toBe(true);
      expect(readAborted).toBe(true);
      expect(written).not.toHaveBeenCalled();
      expect(writeRequests).toBe(0);
      expect(await storedStatus(real, requestId)).toBe('failed');
    } finally {
      nowSpy.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('bounds an execute-write mutation through InfisicalClient by the reserved deadline', async () => {
    SecretCrudDO.policyIndexOverride = WRITE_POLICIES_INDEX;
    const real = getSecretCrudStub(env, config);
    const base = Date.now();
    let clock = base;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => clock);
    const d = deps({
      now: () => clock,
      policies: WRITE_POLICIES_INDEX.forEnvironment('production'),
    });
    const requestId = crypto.randomUUID();
    await submitRequest(real, {
      id: requestId,
      operation: 'update',
      folder: WRITE_FOLDER,
      key: WRITE_KEY,
      requesterSub: 'requester-serve',
      now: base,
    });
    await approveRequest(real, requestId);
    const manager = d.crud;
    if (manager === null) throw new Error('missing CRUD manager config');
    let writeStarted = false;
    let writeAborted = false;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname === '/api/v1/auth/jwt-auth/login') {
        return Response.json({ accessToken: 'synthetic-crud-token', expiresIn: 600 });
      }
      if (url.pathname === '/api/v4/secrets') {
        return Response.json({ secrets: [] });
      }
      if (url.pathname.startsWith('/api/v4/secrets/')) {
        writeStarted = true;
        return await delayedFetchResponse(
          init?.signal,
          500,
          () => Response.json({ secret: { id: 'synthetic-secret-id', version: 9 } }),
          () => {
            writeAborted = true;
          }
        );
      }
      return new Response(null, { status: 502 });
    });
    d.ledger = ledgerWith(real, {
      stillEntitled: async params => {
        const entitled = await real.stillEntitled(params);
        // The mutation gets only the final 100 ms of the reserved pre-mutation budget.
        clock = base + 12_900;
        return entitled;
      },
    });
    const client = new InfisicalClient(manager, async () => 'login-jwt', {
      sharePendingLogin: false,
    });
    d.client = client;
    try {
      await expect(
        serveSecretCrud(
          STS_SECRET_CRUD_EXECUTE_WRITE_PATH,
          {
            requestId,
            value: 'delayed-mutation-value',
            acknowledgeDuplicateOfShared: false,
          },
          await executeWriteStaff('requester-serve', requestId, 'delayed-mutation-value'),
          d
        )
      ).resolves.toEqual({ status: 'unavailable', retryAfterSeconds: 30 });
      expect(writeStarted).toBe(true);
      expect(writeAborted).toBe(true);
      expect(await storedStatus(real, requestId)).toBe('failed');
      expect(await activeRequestCount(real, 'requester-serve')).toBe(0);
    } finally {
      nowSpy.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('releases a delete claim when the pre-mutation budget expires before the DELETE', async () => {
    const real = getSecretCrudStub(env, config);
    const base = Date.now();
    let clock = base;
    const d = deps({ now: () => clock });
    const requestId = await approvedDelete(d, '/workloads/fly-app', 'DELETE_DEADLINE_RELEASE_KEY');
    if (d.client === null) throw new Error('missing CRUD client');
    const deleted = vi.fn(async () => ({ status: 'ok' as const, version: 1 }));
    d.client.deleteSecretForCrud = deleted;
    d.ledger = ledgerWith(real, {
      stillEntitled: async params => {
        const entitled = await real.stillEntitled(params);
        // DELETE_GATE_DEADLINE_MS (33.25 s) minus SETTLEMENT_RESERVE_MS (10.25 s).
        clock = base + 23_000;
        return entitled;
      },
    });
    stubAxiomOk();
    try {
      await expect(
        serveSecretCrud(
          STS_SECRET_CRUD_EXECUTE_DELETE_PATH,
          { requestId },
          staff('requester-delete'),
          d
        )
      ).resolves.toEqual({ status: 'unavailable', retryAfterSeconds: 30 });
      expect(deleted).not.toHaveBeenCalled();
      expect(await storedStatus(real, requestId)).toBe('approved_awaiting_write');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('settles a claimed write failed through a fresh ledger when stillEntitled fails on the cached stub', async () => {
    SecretCrudDO.policyIndexOverride = WRITE_POLICIES_INDEX;
    const real = getSecretCrudStub(env, config);
    const base = Date.now();
    const d = deps({
      now: () => base,
      policies: WRITE_POLICIES_INDEX.forEnvironment('production'),
    });
    const requestId = crypto.randomUUID();
    await submitRequest(real, {
      id: requestId,
      operation: 'update',
      folder: WRITE_FOLDER,
      key: WRITE_KEY,
      requesterSub: 'requester-serve',
      now: base,
    });
    await approveRequest(real, requestId);
    if (d.client === null) throw new Error('missing CRUD client');
    const written = vi.spyOn(d.client, 'writeSecretForCrud');
    let freshCalls = 0;
    d.ledger = ledgerWith(real, {
      stillEntitled: async () => {
        throw new Error('cached stillEntitled transport failed');
      },
      markFailed: async () => {
        throw new Error('cached markFailed must not be used');
      },
    });
    d.freshLedger = () => {
      freshCalls += 1;
      return real;
    };

    await expect(
      serveSecretCrud(
        STS_SECRET_CRUD_EXECUTE_WRITE_PATH,
        {
          requestId,
          value: 'still-entitled-cleanup-value',
          acknowledgeDuplicateOfShared: false,
        },
        await executeWriteStaff('requester-serve', requestId, 'still-entitled-cleanup-value'),
        d
      )
    ).resolves.toEqual({ status: 'unavailable', retryAfterSeconds: 30 });
    expect(freshCalls).toBeGreaterThan(0);
    expect(written).not.toHaveBeenCalled();
    expect(await storedStatus(real, requestId)).toBe('failed');
    expect(await activeRequestCount(real, 'requester-serve')).toBe(0);
  });

  it('passes the pre-mutation deadline to claimDelete', async () => {
    const real = getSecretCrudStub(env, config);
    stubAxiomOk();
    const base = Date.now();
    const d = deps({ now: () => base });
    const requestId = await approvedDelete(d, '/workloads/fly-app', 'CLAIM_DEADLINE_KEY');
    let observedDeadline: number | undefined;
    d.ledger = ledgerWith(real, {
      claimDelete: async params => {
        observedDeadline = params.deadlineMs;
        return real.claimDelete(params);
      },
    });
    try {
      await expect(
        serveSecretCrud(
          STS_SECRET_CRUD_EXECUTE_DELETE_PATH,
          { requestId },
          staff('requester-delete'),
          d
        )
      ).resolves.toMatchObject({ status: 'ok', request: { status: 'executed' } });
    } finally {
      vi.unstubAllGlobals();
    }
    // DELETE_GATE_DEADLINE_MS (33.25 s) minus SETTLEMENT_RESERVE_MS (10.25 s).
    expect(observedDeadline).toBe(base + 23_000);
  });

  it('releases a delete claim when the pre-mutation budget times out during stillEntitled', async () => {
    const real = getSecretCrudStub(env, config);
    const base = Date.now();
    let clock = base;
    const d = deps({ now: () => clock, ledgerDeadlineMs: 60_000 });
    const requestId = await approvedDelete(d, '/workloads/fly-app', 'PRE_MUTATION_TIMEOUT_KEY');
    if (d.client === null) throw new Error('missing CRUD client');
    const deleted = vi.spyOn(d.client, 'deleteSecretForCrud');
    d.ledger = ledgerWith(real, {
      stillEntitled: () => new Promise<never>(() => {}),
    });
    d.freshLedger = () => real;
    stubAxiomOk({}, () => {
      // Leave 10 ms of the pre-mutation budget so the deadline timer fires for real.
      clock = base + 22_990;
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
    expect(deleted).not.toHaveBeenCalled();
    await expect(
      real.target({ requestId, staffSub: 'requester-delete', now: clock })
    ).resolves.toMatchObject({ status: 'approved_awaiting_write' });
  }, 3_000);

  it('releases a delete claim when the pre-mutation budget times out during knownWorkloads', async () => {
    const real = getSecretCrudStub(env, config);
    const base = Date.now();
    let clock = base;
    const d = deps({ now: () => clock, ledgerDeadlineMs: 60_000 });
    const requestId = await approvedDelete(d, '/workloads/fly-app', 'KNOWN_WORKLOADS_TIMEOUT_KEY');
    if (d.client === null) throw new Error('missing CRUD client');
    const deleted = vi.spyOn(d.client, 'deleteSecretForCrud');
    d.client.scanForDelete = async () => {
      // Leave 10 ms of the pre-mutation budget so the deadline timer fires for real.
      clock = base + 22_990;
      return { status: 'fresh', referenced: false, imported: false, hidden: 0 };
    };
    d.knownWorkloads = () => new Promise<never>(() => {});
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
    expect(deleted).not.toHaveBeenCalled();
    await expect(
      real.target({ requestId, staffSub: 'requester-delete', now: clock })
    ).resolves.toMatchObject({ status: 'approved_awaiting_write' });
  }, 3_000);

  it('does not dispatch delivery tails once the pre-mutation budget is exactly spent', async () => {
    const real = getSecretCrudStub(env, config);
    const base = Date.now();
    let clock = base;
    const d = deps({ now: () => clock });
    const requestId = await approvedDelete(d, '/workloads/fly-app', 'TAIL_BOUNDARY_KEY');
    const deliveryTail = vi.fn(d.deliveryTail);
    d.deliveryTail = deliveryTail;
    stubAxiomOk({}, () => {
      clock = base + 23_000;
    });
    try {
      await expect(
        serveSecretCrud(
          STS_SECRET_CRUD_EXECUTE_DELETE_PATH,
          { requestId },
          staff('requester-delete'),
          d
        )
      ).resolves.toEqual({ status: 'refused', reason: 'axiom_unavailable' });
    } finally {
      vi.unstubAllGlobals();
    }
    expect(deliveryTail).not.toHaveBeenCalled();
    await expect(
      real.target({ requestId, staffSub: 'requester-delete', now: clock })
    ).resolves.toMatchObject({ status: 'approved_awaiting_write' });
  });

  it('retries settlement after a timed-out markExecuted inside the reserved window', async () => {
    const real = getSecretCrudStub(env, config);
    stubAxiomOk();
    const base = Date.now();
    let clock = base;
    const d = deps({ now: () => clock });
    const requestId = await approvedDelete(d, '/workloads/fly-app', 'SETTLE_RESERVE_KEY');
    if (d.client === null) throw new Error('missing CRUD client');
    d.client.deleteSecretForCrud = async () => {
      // The mutation finishes exactly at the reserve boundary: only the settlement window remains.
      clock = base + 23_000;
      return { status: 'ok', version: 1 };
    };
    let markCalls = 0;
    let targetCalls = 0;
    const makeLedger = () =>
      ledgerWith(real, {
        markExecuted: async params => {
          markCalls += 1;
          if (markCalls === 1) {
            // A full 5 s ledger RPC timeout leaves retry/readback time inside the reserve.
            clock += 5_000;
            throw new Error('markExecuted timed out');
          }
          return real.markExecuted(params);
        },
        target: async params => {
          targetCalls += 1;
          return real.target(params);
        },
      });
    d.ledger = makeLedger();
    d.freshLedger = makeLedger;
    d.sleep = async ms => {
      clock += ms;
    };
    try {
      await expect(
        serveSecretCrud(
          STS_SECRET_CRUD_EXECUTE_DELETE_PATH,
          { requestId },
          staff('requester-delete'),
          d
        )
      ).resolves.toMatchObject({ status: 'ok', request: { status: 'executed' } });
    } finally {
      vi.unstubAllGlobals();
    }
    expect(markCalls).toBeGreaterThanOrEqual(2);
    expect(targetCalls).toBeGreaterThanOrEqual(1);
    expect(await storedStatus(real, requestId)).toBe('executed');
  });

  it('does not duplicate a denied audit row when a lost recordAudit reply is retried', async () => {
    const real = getSecretCrudStub(env, config);
    const d = deps();
    const requestId = crypto.randomUUID();
    let recordCalls = 0;
    let freshCalls = 0;
    d.ledger = ledgerWith(real, {
      recordAudit: async (record, reportRefusal, capability) => {
        recordCalls += 1;
        await real.recordAudit(record, reportRefusal, capability);
        throw new Error('recordAudit reply lost after commit');
      },
    });
    d.freshLedger = () => {
      freshCalls += 1;
      return ledgerWith(real, {
        recordAudit: async (...args) => {
          recordCalls += 1;
          return await real.recordAudit(...args);
        },
      });
    };

    await expect(
      serveSecretCrud(
        STS_SECRET_CRUD_EXECUTE_DELETE_PATH,
        { requestId },
        staff('requester-delete'),
        d
      )
    ).resolves.toEqual({ status: 'refused', reason: 'not_found' });
    expect(freshCalls).toBeGreaterThan(0);
    expect(recordCalls).toBe(2);
    const denied = (await auditRows(real)).filter(
      row => row.type === 'ai.kilo.sts.secret_crud.denied' && row.attributes.requestId === requestId
    );
    expect(denied).toHaveLength(1);
  });

  it('falls back to the cached ledger when fresh stub creation fails during cleanup', async () => {
    SecretCrudDO.policyIndexOverride = WRITE_POLICIES_INDEX;
    const real = getSecretCrudStub(env, config);
    const base = Date.now();
    const d = deps({
      now: () => base,
      policies: WRITE_POLICIES_INDEX.forEnvironment('production'),
    });
    const requestId = crypto.randomUUID();
    await submitRequest(real, {
      id: requestId,
      operation: 'update',
      folder: WRITE_FOLDER,
      key: WRITE_KEY,
      requesterSub: 'requester-serve',
      now: base,
    });
    await approveRequest(real, requestId);
    d.ledger = ledgerWith(real, {
      stillEntitled: async () => {
        throw new Error('cached stillEntitled transport failed');
      },
    });
    d.freshLedger = () => {
      throw new Error('fresh stub provisioning failed');
    };

    await expect(
      serveSecretCrud(
        STS_SECRET_CRUD_EXECUTE_WRITE_PATH,
        {
          requestId,
          value: 'cleanup-fallback-value',
          acknowledgeDuplicateOfShared: false,
        },
        await executeWriteStaff('requester-serve', requestId, 'cleanup-fallback-value'),
        d
      )
    ).resolves.toEqual({ status: 'unavailable', retryAfterSeconds: 30 });
    expect(await storedStatus(real, requestId)).toBe('failed');
    expect(await activeRequestCount(real, 'requester-serve')).toBe(0);
  });

  it('audits a dev route failure through a fresh stub after an uncaught ledger RPC error', async () => {
    const real = getSecretCrudStub(env, config);
    const d = deps();
    if (d.client === null) throw new Error('missing CRUD client');
    d.client.hasSecretForCrud = async () => ({ status: 'fresh', exists: true });
    d.devClient = {
      readFolderForCrud: async () => ({ status: 'fresh', entries: [], hidden: 0 }),
      listMetadataForCrud: async () => ({ status: 'fresh', secrets: [], hidden: 0 }),
      writeSecretForCrud: async () => ({ status: 'ok', version: 4 }),
      deleteSecretForCrud: async () => ({ status: 'ok', version: 1 }),
      ensureFolderForCrud: async () => ({ status: 'ok' }),
    };
    let freshCalls = 0;
    d.ledger = ledgerWith(real, {
      authorizeDev: async () => {
        throw new Error('cached authorizeDev transport failed');
      },
      recordAudit: async () => {
        throw new Error('cached recordAudit transport failed');
      },
    });
    d.freshLedger = () => {
      freshCalls += 1;
      return real;
    };

    await expect(
      serveSecretCrud(
        STS_SECRET_CRUD_DEV_WRITE_PATH,
        {
          environment: 'dev',
          folder: WRITE_FOLDER,
          key: WRITE_KEY,
          value: 'dev-audit-failure-value',
          operation: 'update',
        },
        staff('requester-serve'),
        d
      )
    ).resolves.toEqual({ status: 'unavailable', retryAfterSeconds: 30 });
    expect(freshCalls).toBeGreaterThan(0);
    const rows = await auditRows(real);
    expect(
      rows.some(
        row =>
          row.type === 'ai.kilo.sts.secret_crud.dev_write' &&
          row.attributes.key === WRITE_KEY &&
          row.attributes.refusalReason === 'unavailable'
      )
    ).toBe(true);
  });

  it('logs a structured route failure without the raw error message', async () => {
    const real = getSecretCrudStub(env, config);
    const d = deps();
    const sentinel = 'sensitive-route-transport-detail';
    d.ledger = ledgerWith(real, {
      submit: async () => {
        throw new Error(sentinel);
      },
    });
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(
        serveSecretCrud(
          STS_SECRET_CRUD_SUBMIT_REQUEST_PATH,
          {
            environment: 'production',
            operation: 'delete',
            folder: '/workloads/fly-app',
            key: 'ROUTE_FAILURE_KEY',
            reasonCode: 'decommission',
            ticketRef: 'PR#9001',
          },
          staff('requester-delete'),
          d
        )
      ).resolves.toEqual({ status: 'unavailable', retryAfterSeconds: 30 });
      expect(spy).toHaveBeenCalledWith('sts: secret-crud route failed', {
        action: 'submit_request',
        targetEnvironment: 'production',
        reason: 'Error',
      });
      expect(JSON.stringify(spy.mock.calls)).not.toContain(sentinel);
    } finally {
      spy.mockRestore();
    }
  });

  it('logs a structured primary audit failure without the raw error message', async () => {
    const real = getSecretCrudStub(env, config);
    const d = deps();
    const sentinel = 'sensitive-primary-audit-detail';
    d.ledger = ledgerWith(real, {
      recordAudit: async () => {
        throw new Error(sentinel);
      },
    });
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(
        serveSecretCrud(
          STS_SECRET_CRUD_SUBMIT_REQUEST_PATH,
          {
            environment: 'production',
            operation: 'delete',
            folder: '/workloads/fly-app',
            key: 'PRIMARY_AUDIT_FAILURE_KEY',
            reasonCode: 'decommission',
            ticketRef: 'PR#9002',
          },
          staff('requester-delete', 'wrong-scope'),
          d
        )
      ).resolves.toEqual({ status: 'unavailable', retryAfterSeconds: 30 });
      expect(spy).toHaveBeenCalledWith('sts: secret-crud audit failed', {
        action: 'submit_request',
        targetEnvironment: 'production',
        reason: 'Error',
        outcome: 'refused',
      });
      expect(JSON.stringify(spy.mock.calls)).not.toContain(sentinel);
    } finally {
      spy.mockRestore();
    }
  });

  it('logs a structured denial audit failure without the raw error message', async () => {
    const real = getSecretCrudStub(env, config);
    const d = deps();
    const sentinel = 'sensitive-denial-audit-detail';
    let recordCalls = 0;
    d.ledger = ledgerWith(real, {
      recordAudit: async () => {
        recordCalls += 1;
        if (recordCalls === 1) return { reason: 'not_staff' as const };
        throw new Error(sentinel);
      },
    });
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(
        serveSecretCrud(
          STS_SECRET_CRUD_SUBMIT_REQUEST_PATH,
          {
            environment: 'production',
            operation: 'delete',
            folder: '/workloads/fly-app',
            key: 'DENIAL_AUDIT_FAILURE_KEY',
            reasonCode: 'decommission',
            ticketRef: 'PR#9003',
          },
          staff('requester-delete', 'wrong-scope'),
          d
        )
      ).resolves.toEqual({ status: 'unavailable', retryAfterSeconds: 30 });
      expect(spy).toHaveBeenCalledWith('sts: secret-crud denial audit failed', {
        action: 'submit_request',
        targetEnvironment: 'production',
        reason: 'Error',
        refusalReason: 'not_staff',
      });
      expect(JSON.stringify(spy.mock.calls)).not.toContain(sentinel);
    } finally {
      spy.mockRestore();
    }
  });

  it('logs structured warnings and exhaustion errors when executed settlement fails', async () => {
    const real = getSecretCrudStub(env, config);
    stubAxiomOk();
    const d = deps();
    const requestId = await approvedDelete(d, '/workloads/fly-app', 'SETTLE_LOG_KEY');
    const namedError = (name: string, message: string): Error => {
      const error = new Error(message);
      error.name = name;
      return error;
    };
    const makeLedger = () =>
      ledgerWith(real, {
        markExecuted: async () => {
          throw namedError('MarkTransportError', 'raw-mark-executed-message');
        },
        target: async () => {
          throw namedError('ReadbackTransportError', 'raw-target-readback-message');
        },
      });
    d.ledger = makeLedger();
    d.freshLedger = makeLedger;
    d.sleep = async () => {};
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(
        serveSecretCrud(
          STS_SECRET_CRUD_EXECUTE_DELETE_PATH,
          { requestId },
          staff('requester-delete'),
          d
        )
      ).resolves.toEqual({ status: 'unavailable', retryAfterSeconds: 30 });

      const warnings = warnSpy.mock.calls.map(([message, fields]) => ({
        message,
        fields: fields as Record<string, unknown>,
      }));
      const markWarnings = warnings.filter(warning => warning.fields.stage === 'mark_executed');
      const readbackWarnings = warnings.filter(
        warning => warning.fields.stage === 'target_readback'
      );
      expect(markWarnings).toHaveLength(3);
      expect(readbackWarnings).toHaveLength(3);
      for (const warning of markWarnings) {
        expect(warning.fields).toEqual({
          requestId,
          stage: 'mark_executed',
          attempt: expect.any(Number),
          reason: 'MarkTransportError',
        });
      }
      for (const warning of readbackWarnings) {
        expect(warning.fields).toEqual({
          requestId,
          stage: 'target_readback',
          attempt: expect.any(Number),
          reason: 'ReadbackTransportError',
        });
      }
      const errors = errorSpy.mock.calls.map(([message, fields]) => ({
        message,
        fields: fields as Record<string, unknown>,
      }));
      expect(errors).toContainEqual({
        message: 'sts: secret-crud executed settlement unavailable',
        fields: { requestId, outcome: 'attempts_exhausted' },
      });
      const serialized = JSON.stringify([warnSpy.mock.calls, errorSpy.mock.calls]);
      expect(serialized).not.toContain('raw-mark-executed-message');
      expect(serialized).not.toContain('raw-target-readback-message');
    } finally {
      warnSpy.mockRestore();
      errorSpy.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('logs structured warnings and exhaustion errors when failed settlement cleanup exhausts retries', async () => {
    SecretCrudDO.policyIndexOverride = WRITE_POLICIES_INDEX;
    const real = getSecretCrudStub(env, config);
    const base = Date.now();
    const d = deps({
      now: () => base,
      policies: WRITE_POLICIES_INDEX.forEnvironment('production'),
    });
    const requestId = crypto.randomUUID();
    await submitRequest(real, {
      id: requestId,
      operation: 'update',
      folder: WRITE_FOLDER,
      key: WRITE_KEY,
      requesterSub: 'requester-serve',
      now: base,
    });
    await approveRequest(real, requestId);
    const namedError = (name: string, message: string): Error => {
      const error = new Error(message);
      error.name = name;
      return error;
    };
    d.ledger = ledgerWith(real, {
      stillEntitled: async () => {
        throw namedError('StillEntitledTransportError', 'raw-still-entitled-message');
      },
      markFailed: async () => {
        throw namedError('MarkFailedTransportError', 'raw-mark-failed-message');
      },
    });
    d.freshLedger = () => {
      throw namedError('FreshStubProvisionError', 'raw-fresh-stub-message');
    };
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(
        serveSecretCrud(
          STS_SECRET_CRUD_EXECUTE_WRITE_PATH,
          {
            requestId,
            value: 'cleanup-logging-value',
            acknowledgeDuplicateOfShared: false,
          },
          await executeWriteStaff('requester-serve', requestId, 'cleanup-logging-value'),
          d
        )
      ).resolves.toEqual({ status: 'unavailable', retryAfterSeconds: 30 });

      const warnings = warnSpy.mock.calls.map(([message, fields]) => ({
        message,
        fields: fields as Record<string, unknown>,
      }));
      expect(
        warnings.filter(warning => warning.fields.stage === 'settle_failed_fresh')
      ).toHaveLength(2);
      expect(warnings.filter(warning => warning.fields.stage === 'mark_failed')).toHaveLength(2);
      expect(
        warnings
          .filter(warning => warning.fields.stage === 'settle_failed_fresh')
          .every(warning => warning.fields.reason === 'FreshStubProvisionError')
      ).toBe(true);
      expect(
        warnings
          .filter(warning => warning.fields.stage === 'mark_failed')
          .every(warning => warning.fields.reason === 'MarkFailedTransportError')
      ).toBe(true);
      const errors = errorSpy.mock.calls.map(([message, fields]) => ({
        message,
        fields: fields as Record<string, unknown>,
      }));
      expect(errors).toContainEqual({
        message: 'sts: secret-crud failed settlement exhausted',
        fields: { requestId, outcome: 'cleanup_exhausted', mutationOutcome: 'not_applied' },
      });
      const serialized = JSON.stringify([warnSpy.mock.calls, errorSpy.mock.calls]);
      expect(serialized).not.toContain('raw-still-entitled-message');
      expect(serialized).not.toContain('raw-mark-failed-message');
      expect(serialized).not.toContain('raw-fresh-stub-message');
    } finally {
      warnSpy.mockRestore();
      errorSpy.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('logs structured warnings and exhaustion errors when delete-release cleanup exhausts retries', async () => {
    const real = getSecretCrudStub(env, config);
    stubAxiomOk();
    const base = Date.now();
    let clock = base;
    const d = deps({ now: () => clock });
    const requestId = await approvedDelete(d, '/workloads/fly-app', 'RELEASE_CLEANUP_LOG_KEY');
    const namedError = (name: string, message: string): Error => {
      const error = new Error(message);
      error.name = name;
      return error;
    };
    d.ledger = ledgerWith(real, {
      stillEntitled: async () => {
        clock = base + 23_000;
        throw namedError('StillEntitledDeadlineError', 'raw-still-entitled-deadline-message');
      },
      releaseExecution: async () => {
        throw namedError('ReleaseTransportError', 'raw-release-execution-message');
      },
    });
    d.freshLedger = () => {
      throw namedError('ReleaseFreshStubError', 'raw-release-fresh-stub-message');
    };
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(
        serveSecretCrud(
          STS_SECRET_CRUD_EXECUTE_DELETE_PATH,
          { requestId },
          staff('requester-delete'),
          d
        )
      ).resolves.toEqual({ status: 'unavailable', retryAfterSeconds: 30 });

      const warnings = warnSpy.mock.calls.map(([message, fields]) => ({
        message,
        fields: fields as Record<string, unknown>,
      }));
      expect(
        warnings.filter(warning => warning.fields.stage === 'release_failed_fresh')
      ).toHaveLength(2);
      expect(warnings.filter(warning => warning.fields.stage === 'release_execution')).toHaveLength(
        2
      );
      expect(
        warnings
          .filter(warning => warning.fields.stage === 'release_failed_fresh')
          .every(warning => warning.fields.reason === 'ReleaseFreshStubError')
      ).toBe(true);
      expect(
        warnings
          .filter(warning => warning.fields.stage === 'release_execution')
          .every(warning => warning.fields.reason === 'ReleaseTransportError')
      ).toBe(true);
      const errors = errorSpy.mock.calls.map(([message, fields]) => ({
        message,
        fields: fields as Record<string, unknown>,
      }));
      expect(errors).toContainEqual({
        message: 'sts: secret-crud release cleanup exhausted',
        fields: { requestId, outcome: 'cleanup_exhausted' },
      });
      const serialized = JSON.stringify([warnSpy.mock.calls, errorSpy.mock.calls]);
      expect(serialized).not.toContain('raw-still-entitled-deadline-message');
      expect(serialized).not.toContain('raw-release-execution-message');
      expect(serialized).not.toContain('raw-release-fresh-stub-message');
    } finally {
      warnSpy.mockRestore();
      errorSpy.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('logs structured warnings when claim-timeout cleanup fails for writes and deletes', async () => {
    const real = getSecretCrudStub(env, config);
    const namedError = (name: string, message: string): Error => {
      const error = new Error(message);
      error.name = name;
      return error;
    };
    const writeRequestId = crypto.randomUUID();
    const writeDeps = deps();
    writeDeps.ledger = ledgerWith(real, {
      consumeSlot: async () => {
        throw namedError('ConsumeSlotTransportError', 'raw-consume-slot-message');
      },
      markFailed: async () => {
        throw namedError('ConsumeCleanupError', 'raw-consume-cleanup-message');
      },
    });
    const deleteRequestId = crypto.randomUUID();
    const deleteDeps = deps();
    deleteDeps.ledger = ledgerWith(real, {
      claimDelete: async () => {
        throw namedError('ClaimDeleteTransportError', 'raw-claim-delete-message');
      },
      releaseDeleteClaim: async () => {
        throw namedError('ClaimCleanupError', 'raw-claim-cleanup-message');
      },
    });
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await expect(
        serveSecretCrud(
          STS_SECRET_CRUD_EXECUTE_WRITE_PATH,
          {
            requestId: writeRequestId,
            value: 'claim-timeout-logging-value',
            acknowledgeDuplicateOfShared: false,
          },
          await executeWriteStaff('requester-serve', writeRequestId, 'claim-timeout-logging-value'),
          writeDeps
        )
      ).resolves.toEqual({ status: 'unavailable', retryAfterSeconds: 30 });
      await expect(
        serveSecretCrud(
          STS_SECRET_CRUD_EXECUTE_DELETE_PATH,
          { requestId: deleteRequestId },
          staff('requester-delete'),
          deleteDeps
        )
      ).resolves.toEqual({ status: 'unavailable', retryAfterSeconds: 30 });

      const warnings = warnSpy.mock.calls.map(([message, fields]) => ({
        message,
        fields: fields as Record<string, unknown>,
      }));
      expect(warnings).toContainEqual({
        message: 'sts: secret-crud consumeSlot failed; attempting cleanup',
        fields: {
          requestId: writeRequestId,
          stage: 'consume_slot',
          reason: 'ConsumeSlotTransportError',
        },
      });
      expect(warnings).toContainEqual({
        message: 'sts: secret-crud claim timeout cleanup failed',
        fields: {
          requestId: writeRequestId,
          stage: 'consume_slot_mark_failed',
          reason: 'ConsumeCleanupError',
        },
      });
      expect(warnings).toContainEqual({
        message: 'sts: secret-crud claimDelete failed; attempting cleanup',
        fields: {
          requestId: deleteRequestId,
          stage: 'claim_delete',
          reason: 'ClaimDeleteTransportError',
        },
      });
      expect(warnings).toContainEqual({
        message: 'sts: secret-crud claim timeout cleanup failed',
        fields: {
          requestId: deleteRequestId,
          stage: 'claim_delete_release',
          reason: 'ClaimCleanupError',
        },
      });
      const serialized = JSON.stringify(warnSpy.mock.calls);
      expect(serialized).not.toContain('raw-consume-slot-message');
      expect(serialized).not.toContain('raw-consume-cleanup-message');
      expect(serialized).not.toContain('raw-claim-delete-message');
      expect(serialized).not.toContain('raw-claim-cleanup-message');
    } finally {
      warnSpy.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  const metadataRoutes = [
    {
      name: 'production metadata listing',
      path: STS_SECRET_CRUD_LIST_METADATA_PATH,
      body: { environment: 'production' as const },
      clientKey: 'client' as const,
    },
    {
      name: 'dev metadata listing',
      path: STS_SECRET_CRUD_DEV_LIST_PATH,
      body: { environment: 'dev' as const },
      clientKey: 'devClient' as const,
    },
  ] as const;

  it.each(metadataRoutes)(
    'bounds slow $name folder enumeration by the route deadline',
    async ({ path, body, clientKey }) => {
      const real = getSecretCrudStub(env, config);
      const base = Date.now();
      const clock = { value: base };
      const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => clock.value);
      const observed = slowMetadataManagerFetch(clock, base);
      const d = deps({ now: () => clock.value });
      d.ledger = ledgerWith(real, { authorizeDev: async () => ({ ok: true }) });
      const manager = d.crud;
      if (manager === null) throw new Error('missing CRUD manager config');
      const client = new InfisicalClient(manager, async () => 'login-jwt', {
        sharePendingLogin: false,
      });
      if (clientKey === 'client') d.client = client;
      else d.devClient = client;

      try {
        await expect(serveSecretCrud(path, body, staff('requester-serve'), d)).resolves.toEqual({
          status: 'unavailable',
          retryAfterSeconds: 30,
        });
        expect(observed.abortedRequests).toBe(2);
        expect([...observed.folderLists].sort()).toEqual(['/', '/a', '/b']);
        expect(observed.folderLists).not.toContain('/a/a1');
        expect(observed.folderReads).toEqual([]);
      } finally {
        nowSpy.mockRestore();
        vi.unstubAllGlobals();
      }
    }
  );
});
