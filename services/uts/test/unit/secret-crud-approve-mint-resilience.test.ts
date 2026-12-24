import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import {
  STS_SECRET_CRUD_APPROVE_SCOPE,
  UTS_BROWSER_SESSION_READ_SCOPE,
  UTS_CLIENT_ASSERTION_TYPE,
  UTS_ENDPOINTS,
  resourceOriginOf,
  utsScopeEntry,
  type UtsAccessTokenClaims,
} from '@kilocode/uts-contracts';
import { SignJWT, calculateJwkThumbprint, decodeJwt, exportJWK, generateKeyPair } from 'jose';
import type { JWTPayload } from 'jose';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { webClientKeys } from '../../src/bff/client-auth';
import type { WebClientDeps } from '../../src/bff/deps';
import { handleBrowserSessionRequest } from '../../src/bff/routes';
import { identityStoreWebSessions, type WebSessionAccess } from '../../src/bff/store';
import type { IdentityStore, UtsDb } from '../../src/db/client';
import type { UtsConfig } from '../../src/env';
import type { AuthorityPorts } from '../../src/sso-authority/ports';
import type { SignOutcome, SignerAccess } from '../../src/token/mint';
import { fakeDatabase, type Query } from '../fake-database-support';

/**
 * Deterministic isolated fault injection for the confirmation-backed secret-CRUD approval mint:
 * a local stateful identity-store stub and a local signer stub inject seeded transient failures,
 * signer misconfiguration/crash, post-sign clock expiry, preflight refusals, concurrent finalize
 * races and connection-lifecycle checks. No network, live database or production system is used.
 */

const ENVIRONMENT = 'development' as const;
const FAULT_SEED = 0x5eed_2026;
const config: UtsConfig = {
  environment: ENVIRONMENT,
  endpoints: UTS_ENDPOINTS[ENVIRONMENT],
  jurisdiction: 'none',
  relyingParty: { rpId: 'app.example.test', origins: ['https://app.example.test'] },
  managerBaseUrl: null,
  loginRotation: { status: 'off' },
};
const ISSUER = config.endpoints.issuer;
const TOKEN_PATH = '/account/browser-sessions/token';
function fixtureUuid(sequence: number): string {
  return `00000000-0000-4000-8000-${String(sequence).padStart(12, '0')}`;
}
const SESSION_ID = fixtureUuid(1);
const ACCOUNT_ID = fixtureUuid(2);
const REQUEST_ID = fixtureUuid(3);
const NONCE = 'n'.repeat(43);
const HANDLE = 'H'.repeat(43);
const CONFIRMATION_CODE = 'confirmation-code-fixture-0001';
const NOW_SECONDS = 1_800_000_000;
const NOW_MS = NOW_SECONDS * 1000;
const AUTH_TIME = new Date(NOW_MS - 60_000).toISOString();
const IDLE_DEADLINE = new Date(NOW_MS + 600_000).toISOString();
const ABSOLUTE_DEADLINE = new Date(NOW_MS + 30 * 86_400_000).toISOString();
const VERIFIED_AT = new Date(NOW_MS - 30_000).toISOString();
const SIGNER_KID = 'resilience-signer-01';
const SIGNER_PRIVATE_KEY: {
  current: Awaited<ReturnType<typeof generateKeyPair>>['privateKey'] | undefined;
} = { current: undefined };
const WEB_KEY: {
  current:
    | {
        privateKey: Awaited<ReturnType<typeof generateKeyPair>>['privateKey'];
        kid: string;
        jwks: string;
        jkt: Buffer;
      }
    | undefined;
} = { current: undefined };

async function createWebKey() {
  const { publicKey, privateKey } = await generateKeyPair('EdDSA', { extractable: true });
  const jwk = await exportJWK(publicKey);
  const thumbprint = await calculateJwkThumbprint(jwk);
  const kid = `kilo-web-${thumbprint}`;
  const full = { ...jwk, alg: 'EdDSA', use: 'sig', kid };
  return {
    privateKey,
    kid,
    jwks: JSON.stringify({ keys: [full] }),
    jkt: Buffer.from(thumbprint, 'base64url'),
  };
}

beforeAll(async () => {
  WEB_KEY.current = await createWebKey();
  const signer = await generateKeyPair('EdDSA', { extractable: true });
  SIGNER_PRIVATE_KEY.current = signer.privateKey;
});

function resourceFor(scope: string): string {
  const entry = utsScopeEntry(scope);
  const origin = entry === null ? null : resourceOriginOf(ENVIRONMENT, entry.audience);
  if (origin === null) throw new Error(`no resource origin for scope ${scope}`);
  return origin;
}

async function signClaims(claims: readonly UtsAccessTokenClaims[]): Promise<SignOutcome> {
  if (SIGNER_PRIVATE_KEY.current === undefined) throw new Error('signer key is not ready');
  const token = await new SignJWT(claims[0] as unknown as JWTPayload)
    .setProtectedHeader({ alg: 'EdDSA', kid: SIGNER_KID })
    .sign(SIGNER_PRIVATE_KEY.current);
  return { status: 'signed', tokens: [token] };
}

type FaultMode = '429' | '502' | 'timeout';
/** Deterministic seeded transient signer failure order: the local stub models HTTP/DO faults. */
function seededFaults(seed: number, count: number): FaultMode[] {
  let state = seed >>> 0;
  const random = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
  const pool: FaultMode[] = ['429', '502', 'timeout'];
  const order: FaultMode[] = [];
  while (order.length < count) {
    const index = Math.floor(random() * pool.length);
    order.push(pool.splice(index, 1)[0]!);
    if (pool.length === 0) pool.push('429', '502', 'timeout');
  }
  return order;
}

type ConfirmationState = {
  status: 'pending' | 'confirmed' | 'redeemed';
  codeHash: Buffer;
  accountId: string;
  browserSessionId: string;
  action: string;
  requestId: string;
  nonce: string;
  expired: boolean;
  webauthnVerified: boolean;
  verifiedAt: string;
  consumedAt: string | null;
};

type SessionState = {
  live: boolean;
  accountActive: boolean;
  accountHeld: boolean;
  handleAmr: string[] | null;
  handleAuthTime: string | null;
  idleExpiresAt: string;
  expiresAt: string;
  needsTouch: boolean;
  freshPasskey: boolean;
};

type AuditEvent = {
  data?: { attributes?: { tokenRefs?: string[]; scopes?: string[] } };
};

type SignCall = {
  grantId: string;
  claims: readonly UtsAccessTokenClaims[];
  openConnections: number;
  openTransactions: number;
  attempt: number;
};

type Harness = {
  state: {
    session: SessionState;
    confirmation: ConfirmationState;
    dpopProofs: Set<string>;
    auditEvents: AuditEvent[];
    queries: Query[];
    transactionModes: Array<string | undefined>;
    readOnlyWrites: string[];
    openConnections: number;
    openTransactions: number;
    signCalls: SignCall[];
  };
  clock: { ms: number };
  deps: WebClientDeps;
  assertionFields: (options?: { jti?: string; atMs?: number }) => Promise<{
    jti: string;
    fields: Record<string, string>;
  }>;
  request: (options?: {
    assertion?: Record<string, string>;
    scope?: string;
    resource?: string;
    confirmationCode?: string;
  }) => Promise<Response>;
};

const txMode = new AsyncLocalStorage<'read only' | 'read write'>();

function createHarness(
  options: { sign?: (call: SignCall) => SignOutcome | Promise<SignOutcome> } = {}
): Harness {
  const state: Harness['state'] = {
    session: {
      live: true,
      accountActive: true,
      accountHeld: false,
      handleAmr: ['oauth'],
      handleAuthTime: AUTH_TIME,
      idleExpiresAt: IDLE_DEADLINE,
      expiresAt: ABSOLUTE_DEADLINE,
      needsTouch: false,
      freshPasskey: false,
    },
    confirmation: {
      status: 'confirmed',
      codeHash: createHash('sha256').update(CONFIRMATION_CODE).digest(),
      accountId: ACCOUNT_ID,
      browserSessionId: SESSION_ID,
      action: 'secret_crud_approve',
      requestId: REQUEST_ID,
      nonce: NONCE,
      expired: false,
      webauthnVerified: true,
      verifiedAt: VERIFIED_AT,
      consumedAt: null,
    },
    dpopProofs: new Set(),
    auditEvents: [],
    queries: [],
    transactionModes: [],
    readOnlyWrites: [],
    openConnections: 0,
    openTransactions: 0,
    signCalls: [],
  };
  const clock = { ms: NOW_MS };
  let assertionSequence = 0;

  const deadline = () => {
    const idle = Date.parse(state.session.idleExpiresAt);
    const absolute = Date.parse(state.session.expiresAt);
    return new Date(Math.min(idle, absolute)).toISOString();
  };

  const snapshot = (proofAccepted: boolean) => ({
    id: SESSION_ID,
    account_id: ACCOUNT_ID,
    idle_expires_at: state.session.idleExpiresAt,
    expires_at: state.session.expiresAt,
    revoked_at: null,
    revoke_reason: null,
    handle_issued_at: AUTH_TIME,
    handle_auth_time: state.session.handleAuthTime,
    handle_amr: state.session.handleAmr,
    sso_connection_id: null,
    sso_organization_id: null,
    handle_step_up_purpose: null,
    session_live: state.session.live,
    account_active: state.session.accountActive,
    account_held: state.session.accountHeld,
    at: new Date(clock.ms).toISOString(),
    needs_touch: state.session.needsTouch,
    fresh_passkey: state.session.freshPasskey,
    proof_accepted: proofAccepted,
    subject_locked: true,
  });

  const confirmationMatches = (query: Query) =>
    state.confirmation.status === 'confirmed' &&
    !state.confirmation.expired &&
    state.confirmation.webauthnVerified &&
    query.params.some(
      value => Buffer.isBuffer(value) && value.equals(state.confirmation.codeHash)
    ) &&
    query.params.includes(ACCOUNT_ID) &&
    query.params.includes(SESSION_ID);

  const confirmationRow = () => [
    state.confirmation.action,
    state.confirmation.requestId,
    state.confirmation.nonce,
    state.confirmation.verifiedAt,
  ];

  const { db } = fakeDatabase(async query => {
    state.queries.push(query);
    const normalized = query.text.replace(/\s+/g, ' ').trim().toLowerCase();
    if (txMode.getStore() === 'read only' && /\b(insert|update|delete)\b/i.test(normalized)) {
      state.readOnlyWrites.push(query.text);
    }
    if (
      normalized.includes('"browser_sessions"."account_id"') &&
      normalized.includes('"browser_sessions"."sso_connection_id"') &&
      normalized.includes('"accounts"."primary_email"')
    ) {
      return [[ACCOUNT_ID, null, null, null]];
    }
    if (normalized.includes('with state as')) {
      const writeSnapshot = normalized.includes('insert into uts.dpop_proofs');
      const jkt = query.params[3];
      const jti = query.params[4];
      if (!Buffer.isBuffer(jkt) || typeof jti !== 'string') {
        throw new Error('snapshot did not bind the assertion');
      }
      const key = `${jkt.toString('hex')}:${jti}`;
      const sessionValid =
        state.session.live &&
        state.session.accountActive &&
        state.session.handleAmr !== null &&
        state.session.handleAuthTime !== null;
      let proofAccepted = false;
      if (sessionValid) {
        const spent = state.dpopProofs.has(key);
        if (!spent) {
          if (writeSnapshot) state.dpopProofs.add(key);
          proofAccepted = true;
        }
      }
      return [snapshot(proofAccepted)];
    }
    if (normalized.startsWith('select (exists') && normalized.includes('authority_holds')) {
      return [{ fenced: false }];
    }
    if (
      normalized.startsWith('select "action", "request_id", "nonce"') &&
      normalized.includes('"secret_crud_confirmations"')
    ) {
      return confirmationMatches(query) ? [confirmationRow()] : [];
    }
    if (normalized.startsWith('update "uts"."secret_crud_confirmations"')) {
      if (!confirmationMatches(query)) return [];
      state.confirmation.status = 'redeemed';
      state.confirmation.consumedAt = new Date(clock.ms).toISOString();
      return [confirmationRow()];
    }
    if (normalized.includes('from "uts"."browser_sessions"') && normalized.includes('for share')) {
      return [[SESSION_ID, deadline(), false]];
    }
    if (normalized.startsWith('insert into "uts"."audit_events"')) {
      const event = JSON.parse(String(query.params[3])) as AuditEvent;
      state.auditEvents.push(event);
      return [];
    }
    throw new Error(`Unexpected identity-store query: ${query.text}`);
  });

  const open = async <Result>(work: () => Promise<Result> | Result): Promise<Result> => {
    state.openConnections += 1;
    try {
      return await work();
    } finally {
      state.openConnections -= 1;
    }
  };

  const identityStore = {
    drizzle: <Result>(work: (database: UtsDb) => PromiseLike<Result>) => open(async () => work(db)),
    transaction: <Result>(
      work: (tx: UtsDb) => PromiseLike<Result>,
      transactionOptions?: { accessMode?: 'read only' | 'read write' }
    ) =>
      open(async () => {
        const mode = transactionOptions?.accessMode ?? 'read write';
        state.transactionModes.push(transactionOptions?.accessMode);
        state.openTransactions += 1;
        try {
          return await txMode.run(mode, () => work(db));
        } finally {
          state.openTransactions -= 1;
        }
      }),
  } as unknown as IdentityStore;
  const ports: AuthorityPorts = {
    orgs: async () => {
      throw new Error('unexpected organization lookup');
    },
    sso: async () => {
      throw new Error('unexpected SSO lookup');
    },
  };
  const sessions: WebSessionAccess = work => work(identityStoreWebSessions(identityStore, ports));
  const sign: SignerAccess = async (grantId, claims) => {
    const call: SignCall = {
      grantId,
      claims,
      openConnections: state.openConnections,
      openTransactions: state.openTransactions,
      attempt: state.signCalls.length + 1,
    };
    state.signCalls.push(call);
    return options.sign === undefined ? await signClaims(claims) : await options.sign(call);
  };
  const deps: WebClientDeps = {
    config,
    keys: async () => {
      if (WEB_KEY.current === undefined) throw new Error('web key is not ready');
      return await webClientKeys({ KILO_WEB_CLIENT_JWKS: WEB_KEY.current.jwks });
    },
    sessions,
    sign,
    scopes: utsScopeEntry,
    publish: async () => 'published',
    windows: new Map(),
    now: () => clock.ms,
  };

  const assertionFields: Harness['assertionFields'] = async (assertionOptions = {}) => {
    if (WEB_KEY.current === undefined) throw new Error('web key is not ready');
    const atMs = assertionOptions.atMs ?? clock.ms;
    const iat = Math.floor(atMs / 1000);
    const jti =
      assertionOptions.jti ??
      `jti-${FAULT_SEED.toString(16)}-${String(++assertionSequence).padStart(12, '0')}`;
    const clientAssertion = await new SignJWT({
      iss: 'kilo-web',
      sub: 'kilo-web',
      aud: ISSUER,
      iat,
      exp: iat + 120,
      jti,
    })
      .setProtectedHeader({
        alg: 'EdDSA',
        kid: WEB_KEY.current.kid,
        typ: 'client-authentication+jwt',
      })
      .sign(WEB_KEY.current.privateKey);
    return {
      jti,
      fields: {
        client_assertion_type: UTS_CLIENT_ASSERTION_TYPE,
        client_assertion: clientAssertion,
      },
    };
  };

  const request: Harness['request'] = async (requestOptions = {}) => {
    const assertion = requestOptions.assertion ?? (await assertionFields()).fields;
    const scope = requestOptions.scope ?? STS_SECRET_CRUD_APPROVE_SCOPE;
    const body = new URLSearchParams({
      ...assertion,
      session_handle: HANDLE,
      scope,
      resource: requestOptions.resource ?? resourceFor(scope),
      include_session_deadline: 'true',
      ...(scope === STS_SECRET_CRUD_APPROVE_SCOPE
        ? { confirmation_code: requestOptions.confirmationCode ?? CONFIRMATION_CODE }
        : {}),
    });
    const response = await handleBrowserSessionRequest(
      new Request(`${ISSUER}${TOKEN_PATH}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString(),
      }),
      TOKEN_PATH,
      deps
    );
    if (response === null) throw new Error('the browser-session token path was not served');
    return response;
  };

  return {
    state,
    clock,
    deps,
    assertionFields,
    request,
  };
}

async function errorCode(response: Response): Promise<string | undefined> {
  const body = (await response.json()) as { error?: string };
  return body.error;
}

describe('secret-CRUD approve mint signer fault resilience', () => {
  it.each(seededFaults(FAULT_SEED, 3))(
    'keeps the confirmation and assertion reusable after a seeded transient signer %s, then retries 200',
    async fault => {
      expect(['429', '502', 'timeout']).toContain(fault);
      let attempts = 0;
      const h = createHarness({
        sign: async call => {
          attempts += 1;
          if (attempts === 1) return { status: 'unavailable' };
          return await signClaims(call.claims);
        },
      });
      const assertion = await h.assertionFields();

      const failed = await h.request({ assertion: assertion.fields });
      expect(failed.status).toBe(503);
      expect(failed.headers.get('Retry-After')).toBe('2');
      expect(await errorCode(failed)).toBe('temporarily_unavailable');
      expect(h.state.confirmation.status).toBe('confirmed');
      expect(h.state.dpopProofs.size).toBe(0);
      expect(h.state.auditEvents).toEqual([]);
      expect(h.state.readOnlyWrites).toEqual([]);
      expect(h.state.signCalls).toHaveLength(1);
      expect(h.state.signCalls[0]).toMatchObject({ openConnections: 0, openTransactions: 0 });

      const retried = await h.request({ assertion: assertion.fields });
      expect(retried.status).toBe(200);
      const body = (await retried.json()) as { access_token: string };
      const claims = decodeJwt(body.access_token);
      expect(h.state.confirmation.status).toBe('redeemed');
      expect(h.state.dpopProofs.size).toBe(1);
      expect(h.state.auditEvents).toHaveLength(1);
      expect(h.state.auditEvents[0]?.data?.attributes?.tokenRefs).toEqual([claims.jti]);
      expect(h.state.signCalls).toHaveLength(2);
      for (const call of h.state.signCalls) {
        expect(call.openConnections).toBe(0);
        expect(call.openTransactions).toBe(0);
      }
    }
  );

  it('does not consume the confirmation, assertion or audit on a misconfigured signer 500', async () => {
    let attempts = 0;
    const h = createHarness({
      sign: async call => {
        attempts += 1;
        return attempts === 1 ? { status: 'misconfigured' } : await signClaims(call.claims);
      },
    });
    const assertion = await h.assertionFields();

    const failed = await h.request({ assertion: assertion.fields });
    expect(failed.status).toBe(500);
    expect(await errorCode(failed)).toBe('server_error');
    expect(h.state.confirmation.status).toBe('confirmed');
    expect(h.state.dpopProofs.size).toBe(0);
    expect(h.state.auditEvents).toEqual([]);

    const retried = await h.request({ assertion: assertion.fields });
    expect(retried.status).toBe(200);
    expect(h.state.confirmation.status).toBe('redeemed');
    expect(h.state.auditEvents).toHaveLength(1);
  });

  it('does not consume the confirmation, assertion or audit when the signer RPC throws', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    let attempts = 0;
    const h = createHarness({
      sign: async call => {
        attempts += 1;
        if (attempts === 1) throw new Error('signer RPC crashed');
        return await signClaims(call.claims);
      },
    });
    const assertion = await h.assertionFields();
    try {
      const failed = await h.request({ assertion: assertion.fields });
      expect(failed.status).toBe(500);
      expect(await errorCode(failed)).toBe('server_error');
      expect(h.state.confirmation.status).toBe('confirmed');
      expect(h.state.dpopProofs.size).toBe(0);
      expect(h.state.auditEvents).toEqual([]);

      const retried = await h.request({ assertion: assertion.fields });
      expect(retried.status).toBe(200);
      expect(h.state.confirmation.status).toBe('redeemed');
      expect(h.state.auditEvents).toHaveLength(1);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('does not consume state when the token expires during signing, then retries 200', async () => {
    let attempts = 0;
    const h = createHarness({
      sign: async call => {
        attempts += 1;
        if (attempts === 1) {
          // The 300-second approval token is already past response time after the signer call.
          h.clock.ms = NOW_MS + 400_000;
        }
        return await signClaims(call.claims);
      },
    });
    const assertion = await h.assertionFields();

    const failed = await h.request({ assertion: assertion.fields });
    expect(failed.status).toBe(503);
    expect(await errorCode(failed)).toBe('temporarily_unavailable');
    expect(h.state.confirmation.status).toBe('confirmed');
    expect(h.state.dpopProofs.size).toBe(0);
    expect(h.state.auditEvents).toEqual([]);

    h.clock.ms = NOW_MS;
    const retried = await h.request({ assertion: assertion.fields });
    expect(retried.status).toBe(200);
    const body = (await retried.json()) as { access_token: string };
    const claims = decodeJwt(body.access_token);
    expect(h.state.auditEvents[0]?.data?.attributes?.tokenRefs).toEqual([claims.jti]);
  });
});

describe('secret-CRUD approve mint read-only preflight refusals', () => {
  it.each([
    ['invalid code', (_h: Harness) => ({ confirmationCode: 'wrong-code-fixture' })],
    [
      'expired confirmation',
      (h: Harness) => {
        h.state.confirmation.expired = true;
        return {};
      },
    ],
    [
      'already redeemed confirmation',
      (h: Harness) => {
        h.state.confirmation.status = 'redeemed';
        h.state.confirmation.consumedAt = new Date(NOW_MS - 1_000).toISOString();
        return {};
      },
    ],
  ] as const)('refuses a %s before invoking the signer', async (_label, arrange) => {
    const h = createHarness();
    const assertion = await h.assertionFields();
    const extra = arrange(h);

    const response = await h.request({ assertion: assertion.fields, ...extra });

    expect(response.status).toBe(401);
    expect(await errorCode(response)).toBe('insufficient_user_authentication');
    expect(h.state.signCalls).toEqual([]);
    expect(h.state.dpopProofs.size).toBe(0);
    expect(h.state.auditEvents).toEqual([]);
    expect(h.state.readOnlyWrites).toEqual([]);
    expect(h.state.transactionModes).toContain('read only');
  });

  it('refuses an invalid session before invoking the signer', async () => {
    const h = createHarness();
    h.state.session.live = false;
    const assertion = await h.assertionFields();

    const response = await h.request({ assertion: assertion.fields });

    expect(response.status).toBe(401);
    expect(await errorCode(response)).toBe('invalid_session');
    expect(h.state.signCalls).toEqual([]);
    expect(h.state.auditEvents).toEqual([]);
    expect(h.state.readOnlyWrites).toEqual([]);
  });

  it('refuses a held account with retryable account_held before invoking the signer', async () => {
    const h = createHarness();
    h.state.session.accountActive = false;
    h.state.session.accountHeld = true;
    const assertion = await h.assertionFields();

    const response = await h.request({ assertion: assertion.fields });

    expect(response.status).toBe(503);
    expect(await errorCode(response)).toBe('account_held');
    expect(response.headers.get('Retry-After')).toBe('2');
    expect(h.state.signCalls).toEqual([]);
    expect(h.state.dpopProofs.size).toBe(0);
    expect(h.state.auditEvents).toEqual([]);
    expect(h.state.readOnlyWrites).toEqual([]);
  });

  it('refuses a replayed client assertion during read-only preflight before the signer', async () => {
    const h = createHarness();
    if (WEB_KEY.current === undefined) throw new Error('web key is not ready');
    const assertion = await h.assertionFields();
    h.state.dpopProofs.add(`${WEB_KEY.current.jkt.toString('hex')}:${assertion.jti}`);

    const response = await h.request({ assertion: assertion.fields });

    expect(response.status).toBe(401);
    expect(await errorCode(response)).toBe('invalid_client');
    expect(h.state.signCalls).toEqual([]);
    expect(h.state.readOnlyWrites).toEqual([]);
    expect(h.state.confirmation.status).toBe('confirmed');
    expect(h.state.auditEvents).toEqual([]);
  });
});

describe('secret-CRUD approve mint concurrency and audit binding', () => {
  it('delivers at most one token for one confirmation code under concurrent mints', async () => {
    const bothSigned = Promise.withResolvers<void>();
    const anyFinished = Promise.withResolvers<void>();
    let signCalls = 0;
    const h = createHarness({
      sign: async call => {
        signCalls += 1;
        if (signCalls >= 2) bothSigned.resolve();
        // Let both preflights reach signing before either finalizes; on a broken single-phase
        // path the losing request finishes early and releases the winner here instead.
        await Promise.race([bothSigned.promise, anyFinished.promise]);
        return await signClaims(call.claims);
      },
    });
    const firstAssertion = await h.assertionFields();
    const secondAssertion = await h.assertionFields();

    const first = h.request({ assertion: firstAssertion.fields }).then(response => {
      anyFinished.resolve();
      return response;
    });
    const second = h.request({ assertion: secondAssertion.fields }).then(response => {
      anyFinished.resolve();
      return response;
    });
    const [firstResponse, secondResponse] = await Promise.all([first, second]);

    const responses = [firstResponse, secondResponse].sort((a, b) => a.status - b.status);
    expect(responses.map(response => response.status)).toEqual([200, 403]);
    expect(await errorCode(responses[1]!)).toBe('insufficient_user_authentication');
    expect(signCalls).toBe(2);
    expect(h.state.confirmation.status).toBe('redeemed');
    expect(h.state.auditEvents).toHaveLength(1);
    const winnerBody = (await responses[0]!.json()) as { access_token: string };
    const winnerClaims = decodeJwt(winnerBody.access_token);
    expect(h.state.auditEvents[0]?.data?.attributes?.tokenRefs).toEqual([winnerClaims.jti]);
  });

  it('keeps the single-phase mint path for non-confirmation browser-session scopes', async () => {
    const h = createHarness();
    const assertion = await h.assertionFields();

    const response = await h.request({
      assertion: assertion.fields,
      scope: UTS_BROWSER_SESSION_READ_SCOPE,
      resource: resourceFor(UTS_BROWSER_SESSION_READ_SCOPE),
    });

    expect(response.status).toBe(200);
    const body = (await response.json()) as { access_token: string };
    const claims = decodeJwt(body.access_token);
    expect(claims.scope).toBe(UTS_BROWSER_SESSION_READ_SCOPE);
    expect(h.state.transactionModes).not.toContain('read only');
    expect(h.state.signCalls).toHaveLength(1);
    expect(h.state.signCalls[0]).toMatchObject({ openConnections: 0, openTransactions: 0 });
    expect(h.state.auditEvents).toHaveLength(1);
    expect(h.state.auditEvents[0]?.data?.attributes?.tokenRefs).toEqual([claims.jti]);
    expect(h.state.dpopProofs.size).toBe(1);
  });
});
