import { exportJWK, generateKeyPair, type JWTPayload, SignJWT } from 'jose';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { IdentityStoreError } from '../../src/db/client';
import {
  clearOidcJwksCache,
  fetchIssuerJwksWithStatus,
  type JwksDocument,
} from '../../src/oidc-exchange/ssrf-jwks';
import type { FeedEntry } from '../../src/revocation/entries';
import { type SsfTransmitter, ssfTransmitters } from '../../src/ssf/config';
import {
  SSF_RECEIVER_METADATA_PATH,
  handleSsfEvents,
  ssfReceiverMetadata,
  type SsfDeps,
  type SubjectLookup,
} from '../../src/ssf/receiver';
import {
  CAEP_ASSURANCE_LEVEL_CHANGE,
  CAEP_CREDENTIAL_CHANGE,
  CAEP_DEVICE_COMPLIANCE_CHANGE,
  CAEP_SESSION_REVOKED,
  CAEP_TOKEN_CLAIMS_CHANGE,
  RISC_ACCOUNT_CREDENTIAL_CHANGE_REQUIRED,
  RISC_ACCOUNT_DISABLED,
  RISC_ACCOUNT_PURGED,
  RISC_IDENTIFIER_CHANGED,
  RISC_SESSIONS_REVOKED,
  SSF_VERIFICATION,
} from '../../src/ssf/set';
import type { OperationInput, OperationRow } from '../../src/subjects/store';

const ISSUER = 'https://idp.example.com';
const AUDIENCE = 'https://uts.example.com';
const NOW = 1_800_000_000;

let signingKey: CryptoKey;
let strangerKey: CryptoKey;
let jwks: JwksDocument;

beforeAll(async () => {
  const pair = await generateKeyPair('ES256', { extractable: true });
  signingKey = pair.privateKey;
  strangerKey = (await generateKeyPair('ES256')).privateKey;
  const jwk = await exportJWK(pair.publicKey);
  jwks = { keys: [{ kty: 'EC', crv: jwk.crv, x: jwk.x, y: jwk.y, kid: 'k1', alg: 'ES256' }] };
});

async function signSet(
  claims: JWTPayload = {},
  header: { typ?: string; key?: CryptoKey; kid?: string } = {}
): Promise<string> {
  return new SignJWT({
    iss: ISSUER,
    aud: AUDIENCE,
    iat: NOW - 10,
    jti: 'set-1',
    sub_id: { format: 'iss_sub', iss: ISSUER, sub: 'google-sub-1' },
    events: { [CAEP_SESSION_REVOKED]: { event_timestamp: NOW - 20 } },
    ...claims,
  })
    .setProtectedHeader({
      alg: 'ES256',
      kid: header.kid ?? 'k1',
      typ: header.typ ?? 'secevent+jwt',
    })
    .sign(header.key ?? signingKey);
}

function post(
  body: string,
  contentType = 'application/secevent+jwt',
  address = '198.51.100.7'
): Request {
  return new Request(`${AUDIENCE}/ssf/events`, {
    method: 'POST',
    headers: {
      'Content-Type': contentType,
      Accept: 'application/json',
      'CF-Connecting-IP': address,
    },
    body,
  });
}

function storeError(failure: 'retryable' | 'permanent') {
  return new IdentityStoreError(failure, {
    sqlState: failure === 'retryable' ? '40001' : '22023',
    constraint: undefined,
    table: undefined,
    systemCode: undefined,
  });
}

function harness(
  options: {
    accounts?: string[];
    publish?: 'published' | 'unpublished';
    noStore?: true;
    transmitter?: SsfTransmitter;
    storeFailure?: 'retryable' | 'permanent';
    jwksFresh?: (forceRefresh: boolean) => boolean;
  } = {}
) {
  const lookups: SubjectLookup[] = [];
  const asked: SsfTransmitter[] = [];
  const applied: OperationInput[] = [];
  const published: FeedEntry[][] = [];
  const jwksRefreshes: boolean[] = [];
  const deps: SsfDeps = {
    environment: 'development',
    audience: AUDIENCE,
    transmitters: [options.transmitter ?? { issuer: ISSUER, provider: 'google' }],
    jwks: async (_issuer, forceRefresh) => {
      jwksRefreshes.push(forceRefresh);
      return {
        jwks,
        issuer: ISSUER,
        refreshed: options.jwksFresh ? options.jwksFresh(forceRefresh) : true,
      };
    },
    store: options.noStore
      ? null
      : {
          accounts: async (transmitter, lookup) => {
            asked.push(transmitter);
            lookups.push(lookup);
            return options.accounts ?? ['acct-1'];
          },
          applyOperations: async inputs => {
            if (options.storeFailure !== undefined) throw storeError(options.storeFailure);
            applied.push(...inputs);
            return inputs.map((input): OperationRow => ({
              outcome: 'applied',
              feedEntries: [
                {
                  kind: 'session',
                  id: `${input.operation}:${input.subject}`,
                  revokedBefore: null,
                  revokedAt: NOW * 1000,
                  expiresAt: NOW * 1000 + 60_000,
                },
              ],
            }));
          },
          publish: async entries => {
            published.push([...entries]);
            return options.publish ?? 'published';
          },
        },
    refusals: new Map(),
    nowSeconds: () => NOW,
  };
  return { deps, lookups, asked, applied, published, jwksRefreshes };
}

async function errorOf(response: Response) {
  expect(response.status).toBe(400);
  return response.json();
}

describe('SSF push receiver: CAEP events end sessions through the subject operations', () => {
  it('answers 202 and ends browser and device sessions for session-revoked', async () => {
    const h = harness();
    const response = await handleSsfEvents(post(await signSet()), h.deps);

    expect(response.status).toBe(202);
    expect(await response.text()).toBe('');
    expect(h.lookups).toEqual([{ kind: 'provider_subject', value: 'google-sub-1' }]);
    expect(h.applied.map(input => [input.operation, input.subject])).toEqual([
      ['end-browser-sessions', 'acct-1'],
      ['end-device-sessions', 'acct-1'],
    ]);
    for (const input of h.applied) {
      expect(input).toMatchObject({ workload: 'ssf', reason: 'ssf_signal', sourceVersion: 0 });
      expect(input.operationId).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
      );
    }
    expect(h.published.flat().map(entry => entry.id)).toEqual([
      'end-browser-sessions:acct-1',
      'end-device-sessions:acct-1',
    ]);
  });

  it('replays a retransmitted SET under the same operation ids, and a new jti under new ones', async () => {
    const h = harness();
    const token = await signSet();
    await handleSsfEvents(post(token), h.deps);
    await handleSsfEvents(post(token), h.deps);
    await handleSsfEvents(post(await signSet({ jti: 'set-2' })), h.deps);

    const ids = h.applied.map(input => input.operationId);
    expect(ids.slice(2, 4)).toEqual(ids.slice(0, 2));
    expect(new Set(ids).size).toBe(4);
  });

  it('maps email, opaque and complex subjects, and ignores a foreign iss_sub namespace', async () => {
    const h = harness();
    const email = await signSet({ sub_id: { format: 'email', email: 'User@Example.COM' } });
    const opaque = await signSet({ sub_id: { format: 'opaque', id: 'opaque-1' } });
    const complex = await signSet({
      sub_id: { format: 'complex', user: { format: 'iss_sub', iss: `${ISSUER}/`, sub: 's-2' } },
    });
    for (const token of [email, opaque, complex]) {
      expect((await handleSsfEvents(post(token), h.deps)).status).toBe(202);
    }
    expect(h.lookups).toEqual([
      { kind: 'email', value: 'user@example.com' },
      { kind: 'provider_subject', value: 'opaque-1' },
      { kind: 'provider_subject', value: 's-2' },
    ]);

    expect(h.asked.every(t => t.provider === 'google' && t.workosConnectionId === undefined)).toBe(
      true
    );

    const foreign = harness();
    const token = await signSet({
      sub_id: { format: 'iss_sub', iss: 'https://other.example.com', sub: 'google-sub-1' },
    });
    expect((await handleSsfEvents(post(token), foreign.deps)).status).toBe(202);
    expect(foreign.lookups).toEqual([]);
    expect(foreign.applied).toEqual([]);
  });

  it('asks the store for the workos transmitter of its own connection only', async () => {
    const transmitter: SsfTransmitter = {
      issuer: ISSUER,
      provider: 'workos',
      workosConnectionId: 'conn_org_a',
    };
    const h = harness({ transmitter });
    const token = await signSet({ sub_id: { format: 'email', email: 'member@org-a.example' } });
    expect((await handleSsfEvents(post(token), h.deps)).status).toBe(202);
    expect(h.asked).toEqual([transmitter]);
    expect(h.lookups).toEqual([{ kind: 'email', value: 'member@org-a.example' }]);
  });

  it('acts on credential, assurance and compliance changes only when they lower trust', async () => {
    const sessions = ['end-browser-sessions', 'end-device-sessions'];
    const cases: [string, Record<string, unknown>, string[]][] = [
      [CAEP_CREDENTIAL_CHANGE, { credential_type: 'password', change_type: 'update' }, ['revoke']],
      [
        CAEP_CREDENTIAL_CHANGE,
        { credential_type: 'fido2-roaming', change_type: 'revoke' },
        ['revoke'],
      ],
      [CAEP_CREDENTIAL_CHANGE, { credential_type: 'password', change_type: 'delete' }, ['revoke']],
      [CAEP_CREDENTIAL_CHANGE, { credential_type: 'password', change_type: 'create' }, []],
      [
        CAEP_ASSURANCE_LEVEL_CHANGE,
        { namespace: 'NIST-AAL', current_level: 'nist-aal1', change_direction: 'decrease' },
        sessions,
      ],
      [
        CAEP_ASSURANCE_LEVEL_CHANGE,
        { namespace: 'NIST-AAL', current_level: 'nist-aal2', change_direction: 'increase' },
        [],
      ],
      [
        CAEP_DEVICE_COMPLIANCE_CHANGE,
        { previous_status: 'compliant', current_status: 'not-compliant' },
        sessions,
      ],
      [
        CAEP_DEVICE_COMPLIANCE_CHANGE,
        { previous_status: 'not-compliant', current_status: 'compliant' },
        [],
      ],
    ];
    for (const [type, payload, operations] of cases) {
      const h = harness();
      const response = await handleSsfEvents(
        post(await signSet({ events: { [type]: payload } })),
        h.deps
      );
      expect(response.status, `${type} ${JSON.stringify(payload)}`).toBe(202);
      expect(
        h.applied.map(input => input.operation),
        `${type} ${JSON.stringify(payload)}`
      ).toEqual(operations);
    }
  });

  it('answers 400 for a CAEP event whose payload breaks its schema', async () => {
    const h = harness();
    const token = await signSet({
      events: { [CAEP_CREDENTIAL_CHANGE]: { credential_type: 'password', change_type: 'rotate' } },
    });
    expect(await errorOf(await handleSsfEvents(post(token), h.deps))).toMatchObject({
      err: 'invalid_request',
    });
    expect(h.applied).toEqual([]);
  });

  it('accepts the SSF verification event without touching the identity store', async () => {
    const h = harness({ noStore: true });
    const token = await signSet({
      sub_id: { format: 'opaque', id: 'stream-1' },
      events: { [SSF_VERIFICATION]: { state: 'VGhpcyBpcyBhbiBleGFtcGxl' } },
    });
    expect((await handleSsfEvents(post(token), h.deps)).status).toBe(202);
  });

  it('accepts and ignores an event type it does not act on', async () => {
    const h = harness();
    const token = await signSet({
      events: { 'https://schemas.openid.net/secevent/risc/event-type/account-enabled': {} },
    });
    expect((await handleSsfEvents(post(token), h.deps)).status).toBe(202);
    expect(h.applied).toEqual([]);
  });

  it('answers 503 when the feed does not take the entries, or the store is unbound', async () => {
    const unpublished = harness({ publish: 'unpublished' });
    const first = await handleSsfEvents(post(await signSet()), unpublished.deps);
    expect(first.status).toBe(503);
    expect(first.headers.get('Retry-After')).toBe('2');

    const unbound = harness({ noStore: true });
    expect((await handleSsfEvents(post(await signSet()), unbound.deps)).status).toBe(503);
  });

  it('answers 503 for a retryable store failure and 500 for a permanent one', async () => {
    const retryable = await handleSsfEvents(
      post(await signSet()),
      harness({ storeFailure: 'retryable' }).deps
    );
    expect(retryable.status).toBe(503);
    expect(retryable.headers.get('Retry-After')).toBe('2');

    const permanent = await handleSsfEvents(
      post(await signSet()),
      harness({ storeFailure: 'permanent' }).deps
    );
    expect(permanent.status).toBe(500);
    expect(permanent.headers.get('Retry-After')).toBeNull();
    expect(await permanent.json()).toMatchObject({ err: 'internal_error' });
  });
});

describe('SSF push receiver: RFC 8935 errors for invalid SETs', () => {
  it('refuses an untrusted issuer before any key fetch', async () => {
    const h = harness();
    const token = await signSet({ iss: 'https://attacker.example.com' });
    expect(await errorOf(await handleSsfEvents(post(token), h.deps))).toEqual({
      err: 'invalid_issuer',
      description: 'the SET issuer is not a trusted transmitter',
    });
    expect(h.jwksRefreshes).toEqual([]);
  });

  it('refuses a SET signed by another key after one key-set refresh', async () => {
    const h = harness({ jwksFresh: forceRefresh => forceRefresh });
    const token = await signSet({}, { key: strangerKey });
    expect(await errorOf(await handleSsfEvents(post(token), h.deps))).toMatchObject({
      err: 'invalid_key',
    });
    expect(h.jwksRefreshes).toEqual([false, true]);
    expect(h.applied).toEqual([]);
  });

  it('refuses another audience', async () => {
    const h = harness();
    const token = await signSet({ aud: 'https://elsewhere.example.com' });
    expect(await errorOf(await handleSsfEvents(post(token), h.deps))).toMatchObject({
      err: 'invalid_audience',
    });
  });

  it('refuses a JWT that is not typed as a SET', async () => {
    const h = harness();
    const token = await signSet({}, { typ: 'JWT' });
    expect(await errorOf(await handleSsfEvents(post(token), h.deps))).toMatchObject({
      err: 'invalid_request',
    });
    expect(h.applied).toEqual([]);
  });

  it('admits the application/secevent+jwt typ spelling', async () => {
    const h = harness();
    const token = await signSet({}, { typ: 'application/secevent+jwt' });
    expect((await handleSsfEvents(post(token), h.deps)).status).toBe(202);
  });

  it('refuses a SET older than a day, with two events, without jti, or without sub_id', async () => {
    const tokens = [
      await signSet({ iat: NOW - 2 * 24 * 60 * 60 }),
      await signSet({
        events: {
          [CAEP_SESSION_REVOKED]: {},
          [CAEP_CREDENTIAL_CHANGE]: { credential_type: 'password', change_type: 'update' },
        },
      }),
      await signSet({ jti: undefined }),
      await signSet({ sub_id: undefined }),
      await signSet({ sub_id: { format: 'phone_number', phone_number: '+12065550100' } }),
    ];
    for (const token of tokens) {
      const h = harness();
      expect(await errorOf(await handleSsfEvents(post(token), h.deps))).toMatchObject({
        err: 'invalid_request',
      });
      expect(h.applied).toEqual([]);
    }
  });

  it('refuses a future-dated iat beyond the clock skew, and admits one within it', async () => {
    for (const ahead of [60, 300, 24 * 60 * 60]) {
      const h = harness();
      const token = await signSet({ iat: NOW + ahead });
      expect(await errorOf(await handleSsfEvents(post(token), h.deps))).toMatchObject({
        err: 'invalid_request',
      });
      expect(h.applied).toEqual([]);
    }
    const h = harness();
    expect((await handleSsfEvents(post(await signSet({ iat: NOW + 20 })), h.deps)).status).toBe(
      202
    );
  });

  it('answers 429 to a writer after 30 refused SETs a minute, and only to that writer', async () => {
    const h = harness();
    const untrusted = await signSet({ iss: 'https://attacker.example.com' });
    for (let refused = 0; refused < 30; refused += 1) {
      expect((await handleSsfEvents(post(untrusted), h.deps)).status).toBe(400);
    }
    const limited = await handleSsfEvents(post(await signSet()), h.deps);
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('Retry-After'))).toBeGreaterThan(0);
    expect(h.applied).toEqual([]);

    const other = await handleSsfEvents(
      post(await signSet(), 'application/secevent+jwt', '203.0.113.9'),
      h.deps
    );
    expect(other.status).toBe(202);
  });

  it('never counts accepted SETs against the writer', async () => {
    const h = harness();
    const token = await signSet();
    for (let sent = 0; sent < 40; sent += 1) {
      expect((await handleSsfEvents(post(token), h.deps)).status).toBe(202);
    }
  });

  it('refuses a wrong media type, a body that is no JWT, and a non-POST method', async () => {
    const h = harness();
    const token = await signSet();
    expect(await errorOf(await handleSsfEvents(post(token, 'application/json'), h.deps))).toEqual({
      err: 'invalid_request',
      description: 'Content-Type must be application/secevent+jwt',
    });
    expect(await errorOf(await handleSsfEvents(post('not-a-jwt'), h.deps))).toMatchObject({
      err: 'invalid_request',
    });
    const get = await handleSsfEvents(new Request(`${AUDIENCE}/ssf/events`), h.deps);
    expect(get.status).toBe(405);
    expect(get.headers.get('Allow')).toBe('POST');
  });

  it('answers 503 when the transmitter key set cannot be fetched', async () => {
    const h = harness();
    const response = await handleSsfEvents(post(await signSet()), {
      ...h.deps,
      jwks: () => Promise.reject(new Error('OIDC fetch failed with HTTP 500')),
    });
    expect(response.status).toBe(503);
    expect(h.applied).toEqual([]);
  });
});

describe('SSF transmitter configuration and discovery', () => {
  afterEach(() => clearOidcJwksCache());

  it('admits public HTTPS issuers with an external provider, and fails closed otherwise', () => {
    expect(ssfTransmitters(JSON.stringify([{ issuer: `${ISSUER}/`, provider: 'google' }]))).toEqual(
      [{ issuer: ISSUER, provider: 'google' }]
    );
    expect(
      ssfTransmitters(
        JSON.stringify([{ issuer: ISSUER, provider: 'workos', workosConnectionId: 'conn_a' }])
      )
    ).toEqual([{ issuer: ISSUER, provider: 'workos', workosConnectionId: 'conn_a' }]);
    for (const raw of [
      JSON.stringify([{ issuer: ISSUER, provider: 'workos' }]),
      JSON.stringify([{ issuer: ISSUER, provider: 'workos', workosConnectionId: '' }]),
      JSON.stringify([{ issuer: ISSUER, provider: 'google', workosConnectionId: 'conn_a' }]),
      undefined,
      '',
      'not json',
      JSON.stringify([{ issuer: 'http://idp.example.com', provider: 'google' }]),
      JSON.stringify([{ issuer: 'https://169.254.169.254', provider: 'google' }]),
      JSON.stringify([{ issuer: ISSUER, provider: 'email' }]),
      JSON.stringify([{ issuer: ISSUER, provider: 'okta' }]),
      JSON.stringify([
        { issuer: ISSUER, provider: 'google' },
        { issuer: `${ISSUER}/`, provider: 'workos', workosConnectionId: 'conn_a' },
      ]),
    ]) {
      expect(ssfTransmitters(raw)).toEqual([]);
    }
  });

  it('admits two distinct issuers, so only the shared issuer refuses the pair above', () => {
    expect(
      ssfTransmitters(
        JSON.stringify([
          { issuer: ISSUER, provider: 'google' },
          { issuer: 'https://sso.example.com', provider: 'workos', workosConnectionId: 'conn_a' },
        ])
      )
    ).toHaveLength(2);
  });

  it('fetches the key set the ssf-configuration names, inserted before the issuer path', async () => {
    const urls: string[] = [];
    const fetcher = (async (input: string | URL | Request) => {
      const url = input instanceof Request ? input.url : input.toString();
      urls.push(url);
      return Response.json(
        url.includes('/.well-known/ssf-configuration')
          ? { issuer: `${ISSUER}/tenant`, jwks_uri: `${ISSUER}/tenant/jwks` }
          : jwks
      );
    }) as typeof fetch;
    const fetched = await fetchIssuerJwksWithStatus(`${ISSUER}/tenant`, {
      fetcher,
      metadata: 'ssf-configuration',
    });
    expect(fetched.jwks.keys).toHaveLength(1);
    expect(urls).toEqual([
      `${ISSUER}/.well-known/ssf-configuration/tenant`,
      `${ISSUER}/tenant/jwks`,
    ]);
  });

  it('routes account-level RISC and CAEP events to full revocation and session events to session-ending', async () => {
    const sessions = ['end-browser-sessions', 'end-device-sessions'];
    for (const [eventType, payload, operations] of [
      [CAEP_TOKEN_CLAIMS_CHANGE, { claims: { role: 'member' } }, sessions],
      [RISC_ACCOUNT_DISABLED, { reason: 'hijacking' }, ['revoke']],
      [RISC_ACCOUNT_PURGED, {}, ['revoke']],
      [RISC_ACCOUNT_CREDENTIAL_CHANGE_REQUIRED, {}, ['revoke']],
      [RISC_SESSIONS_REVOKED, {}, sessions],
      [RISC_IDENTIFIER_CHANGED, { 'new-value': 'new@example.com' }, ['revoke']],
    ] as const) {
      const h = harness({ accounts: ['acc-risc'] });
      const token = await signSet({
        sub_id: { format: 'opaque', id: 'ext-1' },
        events: { [eventType]: payload },
      });
      const res = await handleSsfEvents(post(token), h.deps);
      expect(res.status).toBe(202);
      expect(h.applied.map(op => op.operation)).toEqual(operations);
      for (const input of h.applied) {
        expect(input).toMatchObject({
          workload: 'ssf',
          reason: 'ssf_signal',
          sourceVersion: 0,
        });
      }
    }

    // Empty claims object on token-claims-change is rejected as 400 invalid_request.
    const badClaims = harness({ accounts: ['acc-risc'] });
    const badClaimsToken = await signSet({
      sub_id: { format: 'opaque', id: 'ext-1' },
      events: { [CAEP_TOKEN_CLAIMS_CHANGE]: { claims: {} } },
    });
    const badClaimsRes = await handleSsfEvents(post(badClaimsToken), badClaims.deps);
    expect(badClaimsRes.status).toBe(400);
    expect(await badClaimsRes.json()).toMatchObject({ err: 'invalid_request' });
    expect(badClaims.applied).toHaveLength(0);

    // Malformed RISC payload (non-string reason) is rejected as 400 invalid_request.
    const badRisc = harness({ accounts: ['acc-risc'] });
    const badRiscToken = await signSet({
      sub_id: { format: 'opaque', id: 'ext-1' },
      events: { [RISC_ACCOUNT_DISABLED]: { reason: 123 } },
    });
    const badRiscRes = await handleSsfEvents(post(badRiscToken), badRisc.deps);
    expect(badRiscRes.status).toBe(400);
    expect(await badRiscRes.json()).toMatchObject({ err: 'invalid_request' });
    expect(badRisc.applied).toHaveLength(0);

    // RISC 1.0 §2.5 phone_number subjects (top-level or complex.user) on identifier-changed are ignored (202).
    for (const subId of [
      { format: 'phone_number', phone_number: '+12065550100' },
      { format: 'complex', user: { format: 'phone_number', phone_number: '+12065550100' } },
    ]) {
      const phone = harness({ accounts: ['acc-risc'] });
      const phoneToken = await signSet({
        sub_id: subId,
        events: { [RISC_IDENTIFIER_CHANGED]: { 'new-value': '+12065550199' } },
      });
      const phoneRes = await handleSsfEvents(post(phoneToken), phone.deps);
      expect(phoneRes.status).toBe(202);
      expect(phone.applied).toHaveLength(0);
    }
  });

  it('publishes receiver metadata at /ssf/receiver (not transmitter /.well-known/ssf-configuration) with CAEP + RISC events', () => {
    expect(SSF_RECEIVER_METADATA_PATH).toBe('/ssf/receiver');
    const meta = ssfReceiverMetadata(AUDIENCE);
    expect(meta).toMatchObject({
      spec_version: '1_0',
      audience: AUDIENCE,
      delivery_methods_supported: ['urn:ietf:rfc:8935'],
      delivery: { method: 'urn:ietf:rfc:8935', endpoint_url: `${AUDIENCE}/ssf/events` },
      events_supported: expect.arrayContaining([
        CAEP_SESSION_REVOKED,
        CAEP_TOKEN_CLAIMS_CHANGE,
        RISC_ACCOUNT_DISABLED,
        RISC_ACCOUNT_PURGED,
        RISC_ACCOUNT_CREDENTIAL_CHANGE_REQUIRED,
        RISC_IDENTIFIER_CHANGED,
        SSF_VERIFICATION,
      ]),
    });
    expect(meta.events_supported).not.toContain(RISC_SESSIONS_REVOKED);
    expect('issuer' in meta).toBe(false);
  });
});

describe('SSF push receiver: transient JWKS failures and refresh cooldown', () => {
  afterEach(() => clearOidcJwksCache());

  it('answers 503 for rotated-key SETs during a 502 and refresh cooldown, then accepts them once cooldown expires', async () => {
    clearOidcJwksCache();
    const initialPair = await generateKeyPair('ES256', { extractable: true });
    const rotatedPair = await generateKeyPair('ES256', { extractable: true });
    const initialJwk = await exportJWK(initialPair.publicKey);
    const rotatedJwk = await exportJWK(rotatedPair.publicKey);
    const initialJwks: JwksDocument = {
      keys: [
        {
          kty: 'EC',
          crv: initialJwk.crv,
          x: initialJwk.x,
          y: initialJwk.y,
          kid: 'k1',
          alg: 'ES256',
        },
      ],
    };
    const rotatedJwks: JwksDocument = {
      keys: [
        ...initialJwks.keys,
        {
          kty: 'EC',
          crv: rotatedJwk.crv,
          x: rotatedJwk.x,
          y: rotatedJwk.y,
          kid: 'k2',
          alg: 'ES256',
        },
      ],
    };
    let nowMs = NOW * 1000;
    let jwksStatus = 200;
    let servedJwks = initialJwks;
    const fetched: string[] = [];
    const fetcher = (async (input: string | URL | Request) => {
      const url = input instanceof Request ? input.url : input.toString();
      fetched.push(url);
      if (url === `${ISSUER}/.well-known/ssf-configuration`) {
        return Response.json({ issuer: ISSUER, jwks_uri: `${ISSUER}/jwks` });
      }
      if (url === `${ISSUER}/jwks`) {
        if (jwksStatus !== 200) {
          return new Response('upstream error', { status: jwksStatus });
        }
        return Response.json(servedJwks);
      }
      throw new Error(`unexpected local fault stub URL: ${url}`);
    }) as typeof fetch;

    const seeded = await fetchIssuerJwksWithStatus(ISSUER, {
      fetcher,
      now: () => nowMs,
      metadata: 'ssf-configuration',
    });
    expect(seeded.refreshed).toBe(true);

    const h = harness();
    const deps: SsfDeps = {
      ...h.deps,
      jwks: (issuer, forceRefresh) =>
        fetchIssuerJwksWithStatus(issuer, {
          fetcher,
          now: () => nowMs,
          forceRefresh,
          metadata: 'ssf-configuration',
        }),
      nowSeconds: () => NOW,
    };
    const rotatedToken = await signSet(
      {
        jti: 'rotated-set-1',
        events: {
          [CAEP_CREDENTIAL_CHANGE]: { credential_type: 'password', change_type: 'revoke' },
        },
      },
      { key: rotatedPair.privateKey, kid: 'k2' }
    );

    // A transient 502 during the forced refresh is retryable, never a permanent 400.
    jwksStatus = 502;
    const during502 = await handleSsfEvents(post(rotatedToken), deps);
    expect(during502.status).toBe(503);
    expect(during502.headers.get('Retry-After')).toBe('2');
    expect(await during502.json()).toMatchObject({ err: 'temporarily_unavailable' });

    // The upstream recovers, but the 30s forced-refresh cooldown suppresses the refresh.
    jwksStatus = 200;
    servedJwks = rotatedJwks;
    nowMs += 1_000;
    const fetchesBeforeCooldown = fetched.length;
    const duringCooldown = await handleSsfEvents(post(rotatedToken), deps);
    expect(duringCooldown.status).toBe(503);
    expect(duringCooldown.headers.get('Retry-After')).toBe('2');
    expect(fetched).toHaveLength(fetchesBeforeCooldown);
    expect(h.applied).toEqual([]);

    // Once the cooldown expires, a fresh network fetch verifies the rotated key and applies it.
    nowMs += 30_000;
    const recovered = await handleSsfEvents(post(rotatedToken), deps);
    expect(recovered.status).toBe(202);
    expect(h.applied.map(input => input.operation)).toEqual(['revoke']);
    expect(h.published.flat()).toHaveLength(1);

    // The upstream failure spent nothing; the SET checked during the cooldown spent one refusal.
    const untrusted = await signSet({ iss: 'https://attacker.example.com' });
    for (let refused = 0; refused < 29; refused += 1) {
      expect((await handleSsfEvents(post(untrusted), deps)).status).toBe(400);
    }
    expect((await handleSsfEvents(post(untrusted), deps)).status).toBe(429);
  });

  it('stops verifying forged SETs a writer sends while the forced refresh cools down', async () => {
    const h = harness({ jwksFresh: () => false });
    const forged = await signSet({}, { key: strangerKey });
    for (let sent = 0; sent < 30; sent += 1) {
      expect((await handleSsfEvents(post(forged), h.deps)).status).toBe(503);
    }
    const reads = h.jwksRefreshes.length;
    expect((await handleSsfEvents(post(forged), h.deps)).status).toBe(429);
    expect(h.jwksRefreshes).toHaveLength(reads);
  });

  it('does not force a redundant JWKS refresh when the initial load was already fresh', async () => {
    const h = harness();
    const token = await signSet({}, { key: strangerKey });
    expect(await errorOf(await handleSsfEvents(post(token), h.deps))).toMatchObject({
      err: 'invalid_key',
    });
    expect(h.jwksRefreshes).toEqual([false]);
    expect(h.applied).toEqual([]);
  });
});

describe('SSF push receiver: RISC identifier-changed phone_number carve-out boundaries', () => {
  const phoneSubjects = [
    { format: 'phone_number', phone_number: '+12065550100' },
    { format: 'complex', user: { format: 'phone_number', phone_number: '+12065550100' } },
  ];

  it('rejects missing or unsupported subjects on identifier-changed with no store work', async () => {
    for (const subId of [
      undefined,
      { format: 'did', did: 'did:example:123' },
      { format: 'aliases', identifiers: ['acct-1'] },
      { format: 'complex', user: { format: 'did', did: 'did:example:123' } },
    ]) {
      const h = harness({ accounts: ['acc-risc'] });
      const token = await signSet({
        sub_id: subId,
        events: { [RISC_IDENTIFIER_CHANGED]: { 'new-value': 'new@example.com' } },
      });
      const res = await handleSsfEvents(post(token), h.deps);
      expect(await errorOf(res)).toMatchObject({ err: 'invalid_request' });
      expect(h.lookups).toHaveLength(0);
      expect(h.applied).toHaveLength(0);
    }
  });

  it('rejects malformed identifier-changed payloads even with phone_number subjects', async () => {
    for (const subId of phoneSubjects) {
      for (const payload of [{ 'new-value': '' }, { 'new-value': 123 }]) {
        const h = harness({ accounts: ['acc-risc'] });
        const token = await signSet({
          sub_id: subId,
          events: { [RISC_IDENTIFIER_CHANGED]: payload },
        });
        const res = await handleSsfEvents(post(token), h.deps);
        expect(await errorOf(res)).toMatchObject({ err: 'invalid_request' });
        expect(h.lookups).toHaveLength(0);
        expect(h.applied).toHaveLength(0);
      }
    }
  });

  it('rejects malformed identifier-changed payloads on revocable subjects with no store side effects', async () => {
    const revocableSubjects = [
      { format: 'opaque', id: 'ext-1' },
      { format: 'email', email: 'user@example.com' },
      { format: 'iss_sub', iss: ISSUER, sub: 'google-sub-1' },
    ];
    const malformedPayloads = [
      { 'new-value': '' },
      { 'new-value': 123 },
      { 'new-value': null },
      { 'new-value': 'a'.repeat(321) },
    ];
    for (const subId of revocableSubjects) {
      for (const payload of malformedPayloads) {
        const h = harness({ accounts: ['acc-risc'] });
        const token = await signSet({
          sub_id: subId,
          events: { [RISC_IDENTIFIER_CHANGED]: payload },
        });
        const res = await handleSsfEvents(post(token), h.deps);
        expect(await errorOf(res)).toMatchObject({ err: 'invalid_request' });
        expect(h.lookups).toHaveLength(0);
        expect(h.applied).toHaveLength(0);
        expect(h.published).toHaveLength(0);
      }
    }
  });

  it('rejects over-length identifier-changed payloads on phone_number subjects instead of ignoring them', async () => {
    for (const subId of phoneSubjects) {
      const h = harness({ accounts: ['acc-risc'] });
      const token = await signSet({
        sub_id: subId,
        events: { [RISC_IDENTIFIER_CHANGED]: { 'new-value': 'a'.repeat(321) } },
      });
      const res = await handleSsfEvents(post(token), h.deps);
      expect(await errorOf(res)).toMatchObject({ err: 'invalid_request' });
      expect(h.lookups).toHaveLength(0);
      expect(h.applied).toHaveLength(0);
      expect(h.published).toHaveLength(0);
    }
  });

  it('accepts valid identifier-changed boundary payloads on revocable subjects and revokes', async () => {
    const revocableSubjects = [
      { format: 'opaque', id: 'ext-1' },
      { format: 'email', email: 'user@example.com' },
      { format: 'iss_sub', iss: ISSUER, sub: 'google-sub-1' },
    ];
    const validPayloads = [{}, { 'new-value': 'a'.repeat(320) }];
    for (const subId of revocableSubjects) {
      for (const payload of validPayloads) {
        const h = harness({ accounts: ['acc-risc'] });
        const token = await signSet({
          sub_id: subId,
          events: { [RISC_IDENTIFIER_CHANGED]: payload },
        });
        const res = await handleSsfEvents(post(token), h.deps);
        expect(res.status).toBe(202);
        expect(h.applied.map(input => input.operation)).toEqual(['revoke']);
        expect(h.published.flat()).not.toHaveLength(0);
      }
    }
  });

  it('rejects phone_number subjects on other RISC events instead of ignoring them', async () => {
    for (const subId of phoneSubjects) {
      for (const [eventType, payload] of [
        [RISC_ACCOUNT_DISABLED, { reason: 'hijacking' }],
        [RISC_ACCOUNT_PURGED, {}],
        [RISC_ACCOUNT_CREDENTIAL_CHANGE_REQUIRED, {}],
        [RISC_SESSIONS_REVOKED, {}],
      ] as const) {
        const h = harness({ accounts: ['acc-risc'] });
        const token = await signSet({ sub_id: subId, events: { [eventType]: payload } });
        const res = await handleSsfEvents(post(token), h.deps);
        expect(await errorOf(res)).toMatchObject({ err: 'invalid_request' });
        expect(h.lookups).toHaveLength(0);
        expect(h.applied).toHaveLength(0);
      }
    }
  });
});
