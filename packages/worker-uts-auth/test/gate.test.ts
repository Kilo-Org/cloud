import { describe, expect, it, vi } from 'vitest';
import { MAX_AUTHORIZATION_LENGTH } from '@kilocode/verify';
import * as runtime from '../src/index';
import type { UserBearerDecision, UserBearerEnv, UtsFeedBinding } from '../src/index';
import {
  FIXTURE_BLOCKED_SUBJECT,
  FIXTURE_CLIENT,
  FIXTURE_REVOKED_SESSION,
  FIXTURE_REVOKED_SUBJECT,
  FIXTURE_SESSION,
  createUtsFixture,
  fixtureScopeRegistry,
  type FixtureClaims,
  type UtsFixture,
} from '../src/testing';

const {
  WIDGET_GRANT_REVOCATIONS_TIMEOUT_MS,
  createUtsUserGate,
  mergeProtectedResourceMetadata,
  readWidgetGrantRevocations,
  userBearerFamily,
} = runtime;

const AUDIENCE = 'example-service';
const READ = `${AUDIENCE}:things.read`;
const WRITE = `${AUDIENCE}:things.write`;
const ORG = `${AUDIENCE}:org-things.write`;
// A legacy HS256 Kilo JWT shape; the gate reads only its header.
const LEGACY_TOKEN = `${btoa(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).replace(/=+$/, '')}.e30.c2ln`;

async function setup() {
  const fixture = await createUtsFixture();
  const gate = createUtsUserGate({
    audience: AUDIENCE,
    resourceOriginOf: environment =>
      environment === 'development' ? 'https://example.kiloapps.io' : null,
    routes: {
      read: { scope: READ, requiresSession: true, org: 'forbidden' },
      write: { scope: WRITE, requiresSession: true, org: 'forbidden' },
      org: { scope: ORG, requiresSession: true, org: 'required' },
      workflow: {
        scope: READ,
        requiresSession: true,
        org: 'forbidden',
        actorWorkloads: ['web'],
      },
      refresh: { scope: READ, requiresSession: true, org: 'forbidden', feed: 'refresh' },
    },
    scopeRegistry: fixtureScopeRegistry({
      [READ]: { allowedClients: [FIXTURE_CLIENT], delegable: true },
      [WRITE]: { allowedClients: [FIXTURE_CLIENT] },
      [ORG]: { allowedClients: [FIXTURE_CLIENT], orgMember: true },
    }),
  });
  const env: UserBearerEnv = { environment: 'development', feed: fixture.feed };
  const pending: Promise<unknown>[] = [];
  const decide = async (
    token: string | null,
    route: 'read' | 'write' | 'org' | 'workflow' | 'refresh' = 'read',
    overrides: Partial<UserBearerEnv> = {},
    requestOrg?: string
  ) => {
    const decision = await gate.decide(
      token,
      { ...env, ...overrides },
      route,
      promise => pending.push(promise),
      requestOrg
    );
    await Promise.allSettled(pending);
    return decision;
  };
  return { fixture, gate, env, decide };
}

function decideFor(gate: ReturnType<typeof createUtsUserGate>, env: UserBearerEnv, token: string) {
  return gate.decide(token, env, 'read', () => {});
}

async function refusal(decision: Promise<UserBearerDecision>) {
  const settled = await decision;
  if (settled.kind !== 'refused') throw new Error(`expected a refusal, got ${settled.kind}`);
  const text = await settled.response.text();
  return {
    status: settled.response.status,
    reason: settled.reason,
    body: text === '' ? null : (JSON.parse(text) as { error: string }),
    headers: settled.response.headers,
  };
}

const read = (fixture: UtsFixture, claims: Partial<FixtureClaims> = {}) =>
  fixture.mint({ aud: AUDIENCE, scope: READ, ...claims });

describe('bearer family', () => {
  it('reads the family from the token shape alone', async () => {
    const fixture = await createUtsFixture();
    expect(userBearerFamily(await read(fixture))).toBe('uts');
    expect(userBearerFamily(`kilo_pat_${'a'.repeat(49)}`)).toBe('uts');
    expect(userBearerFamily(`kilo_bot_${'a'.repeat(49)}`)).toBe('uts');
    expect(userBearerFamily(LEGACY_TOKEN)).toBe('legacy');
    expect(userBearerFamily('not-a-jwt')).toBe('legacy');
    expect(userBearerFamily('!!.e30.c2ln')).toBe('legacy');
    const eddsaWithoutType = `${btoa(JSON.stringify({ alg: 'EdDSA' }))}.e30.c2ln`;
    expect(userBearerFamily(eddsaWithoutType)).toBe('legacy');
  });

  it('reads no family from a header that is not valid UTF-8, and stays stateless after it', async () => {
    const fixture = await createUtsFixture();
    const utsToken = await read(fixture);
    // `_w` is the single byte 0xFF: the fatal shared decoder refuses it, so the family is
    // legacy, and the next whole-buffer decode still reads a real header.
    expect(userBearerFamily('_w.e30.c2ln')).toBe('legacy');
    expect(userBearerFamily(utsToken)).toBe('uts');
    expect(userBearerFamily('_w.e30.c2ln')).toBe('legacy');
    expect(userBearerFamily(utsToken)).toBe('uts');
  });

  it('routes truncated and delimiter-less UTS headers to the UTS verifier', async () => {
    const header = btoa(JSON.stringify({ alg: 'EdDSA', typ: 'at+jwt' }))
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');
    expect(userBearerFamily(`${header}.`)).toBe('uts');
    expect(userBearerFamily(header)).toBe('uts');
    expect(userBearerFamily('.e30.c2ln')).toBe('legacy');
    expect(userBearerFamily(`${header}.e30.c2ln`, { alg: 'EdDSA', typ: 'at+jwt' })).toBe('uts');
  });
});

describe('legacy bearer classification work', () => {
  it('parses only the JWS header of a legacy bearer, never its payload', async () => {
    const { decide } = await setup();
    const parse = vi.spyOn(JSON, 'parse');
    try {
      expect(await decide(LEGACY_TOKEN)).toEqual({ kind: 'legacy' });
      expect(parse).toHaveBeenCalledTimes(1);
      expect(parse.mock.calls[0]?.[0]).toContain('HS256');
    } finally {
      parse.mockRestore();
    }
  });

  it('returns legacy without coercing the token to build a request header', async () => {
    const { decide } = await setup();
    let coercions = 0;
    const token = {
      length: LEGACY_TOKEN.length,
      startsWith: () => false,
      slice: () => 'not-a-jwt',
      [Symbol.toPrimitive]: () => {
        coercions++;
        return LEGACY_TOKEN;
      },
    } as unknown as string;
    expect(await decide(token)).toEqual({ kind: 'legacy' });
    expect(coercions).toBe(0);
  });

  it('refuses a misconfigured UTS credential without coercing the token into a header', async () => {
    const { decide } = await setup();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    let coercions = 0;
    const token = {
      length: 8,
      startsWith: (prefix: string) => prefix === 'kilo_pat_',
      [Symbol.toPrimitive]: () => {
        coercions++;
        return `kilo_pat_${'A'.repeat(49)}`;
      },
    } as unknown as string;
    try {
      const decision = await decide(token, 'read', { feed: undefined });
      expect(decision.kind).toBe('refused');
      expect(coercions).toBe(0);
    } finally {
      error.mockRestore();
    }
  });
});

describe('authorization length', () => {
  const OVERSIZED = `e30.${'b'.repeat(MAX_AUTHORIZATION_LENGTH)}.c`;

  it('refuses an oversized bearer before it reads the token header', async () => {
    const { decide } = await setup();
    const decode = vi.spyOn(globalThis, 'atob');
    try {
      const refused = await refusal(decide(OVERSIZED));
      expect(refused.status).toBe(401);
      expect(refused.reason).toBe('oversized');
      expect(refused.body).toEqual({ error: 'invalid_token' });
      expect(refused.headers.get('www-authenticate')).toBe(
        'Bearer error="invalid_token", resource_metadata="https://example.kiloapps.io/.well-known/oauth-protected-resource"'
      );
      expect(decode).not.toHaveBeenCalled();
    } finally {
      decode.mockRestore();
    }
  });

  it('counts the Bearer prefix toward the shared header limit', async () => {
    const { decide } = await setup();
    const atLimit = 'a'.repeat(MAX_AUTHORIZATION_LENGTH - 'Bearer '.length);
    expect(atLimit.length + 'Bearer '.length).toBe(MAX_AUTHORIZATION_LENGTH);
    expect(await decide(atLimit)).toEqual({ kind: 'legacy' });
    const overLimit = `${atLimit}a`;
    expect(overLimit.length + 'Bearer '.length).toBe(MAX_AUTHORIZATION_LENGTH + 1);
    const refused = await refusal(decide(overLimit));
    expect([refused.status, refused.reason]).toEqual([401, 'oversized']);
  });
});

describe('each bearer family routes to its own path', () => {
  it('sends a legacy bearer and a missing one to the legacy path and calls no feed', async () => {
    const { fixture, decide } = await setup();
    expect(await decide(LEGACY_TOKEN)).toEqual({ kind: 'legacy' });
    expect(await decide(null)).toEqual({ kind: 'legacy' });
    expect(fixture.calls).toEqual({ head: 0, list: 0, bootstrap: 0, jwks: 0 });
  });

  it('verifies a UTS bearer and calls the feed', async () => {
    const { fixture, decide } = await setup();
    const decision = await decide(await read(fixture, { sub: 'user-1' }));
    if (decision.kind !== 'uts') throw new Error(`expected uts, got ${decision.kind}`);
    expect(decision.caller.userId).toBe('user-1');
    expect(fixture.calls.bootstrap).toBe(1);
  });

  it('refuses a UTS-shaped bearer that does not verify, with a challenge', async () => {
    const { decide } = await setup();
    const refused = await refusal(decide(`kilo_pat_${'A'.repeat(49)}`));
    expect([refused.status, refused.reason]).toEqual([401, 'pat_not_accepted']);
    expect(refused.headers.get('cache-control')).toBe('no-store');
    expect(refused.headers.get('www-authenticate')).toBe(
      'Bearer error="invalid_token", resource_metadata="https://example.kiloapps.io/.well-known/oauth-protected-resource"'
    );
  });

  it('refuses an EdDSA at+jwt bearer with a malformed payload instead of sending it to legacy', async () => {
    const { decide } = await setup();
    const utsHeader = btoa(JSON.stringify({ alg: 'EdDSA', typ: 'at+jwt' }))
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');
    const malformedPayload = btoa('not json')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');
    const token = `${utsHeader}.${malformedPayload}.c2ln`;
    expect(userBearerFamily(token)).toBe('uts');
    const refused = await refusal(decide(token));
    expect([refused.status, refused.reason]).toEqual([401, 'malformed_token']);
    expect(refused.body).toEqual({ error: 'invalid_token' });
  });

  it('refuses a whitespace-bearing kilo_pat_ or kilo_bot_ bearer instead of sending it to legacy', async () => {
    const { decide } = await setup();
    for (const token of [
      `kilo_pat_${'A'.repeat(49)} extra`,
      `kilo_bot_${'A'.repeat(49)} extra`,
      `kilo_pat_${'A'.repeat(20)} ${'B'.repeat(28)}`,
    ]) {
      expect(userBearerFamily(token)).toBe('uts');
      const refused = await refusal(decide(token));
      expect([refused.status, refused.reason]).toEqual([401, 'malformed_token']);
      expect(refused.body).toEqual({ error: 'invalid_token' });
    }
  });
});

describe('legacyAccept', () => {
  async function denyProductionSetup() {
    const fixture = await createUtsFixture();
    const gate = createUtsUserGate({
      audience: AUDIENCE,
      legacyAccept: environment => environment !== 'production',
      resourceOriginOf: () => 'https://example.kiloapps.io',
      routes: { read: { scope: READ, requiresSession: true, org: 'forbidden' } },
      scopeRegistry: fixtureScopeRegistry({
        [READ]: { allowedClients: [FIXTURE_CLIENT], delegable: true },
      }),
    });
    const decide = (token: string | null, environment: string | undefined) =>
      gate.decide(token, { environment, feed: fixture.feed }, 'read', () => {});
    return { fixture, decide };
  }

  it('refuses a legacy bearer with a challenged 401 in production', async () => {
    const { decide } = await denyProductionSetup();
    const refused = await refusal(decide(LEGACY_TOKEN, 'production'));
    expect([refused.status, refused.reason]).toEqual([401, 'legacy_not_accepted']);
    expect(refused.body).toEqual({ error: 'invalid_token' });
    expect(refused.headers.get('www-authenticate')).toBe(
      'Bearer error="invalid_token", resource_metadata="https://example.kiloapps.io/.well-known/oauth-protected-resource"'
    );
  });

  it('sends a legacy bearer to the legacy path in development', async () => {
    const { decide } = await denyProductionSetup();
    expect(await decide(LEGACY_TOKEN, 'development')).toEqual({ kind: 'legacy' });
  });

  it('refuses a legacy bearer with a challenged 401 and no resource metadata for an unknown environment', async () => {
    const { decide } = await denyProductionSetup();
    for (const environment of [undefined, 'staging']) {
      const refused = await refusal(decide(LEGACY_TOKEN, environment));
      expect([refused.status, refused.reason]).toEqual([401, 'legacy_not_accepted']);
      expect(refused.body).toEqual({ error: 'invalid_token' });
      expect(refused.headers.get('www-authenticate')).toBe('Bearer error="invalid_token"');
      expect(refused.headers.get('www-authenticate')).not.toContain('resource_metadata');
    }
  });

  it('keeps a missing bearer on the legacy path in production', async () => {
    const { decide } = await denyProductionSetup();
    expect(await decide(null, 'production')).toEqual({ kind: 'legacy' });
  });

  it('leaves a UTS bearer unaffected', async () => {
    const { fixture, decide } = await denyProductionSetup();
    const decision = await decide(await read(fixture, { sub: 'user-1' }), 'development');
    if (decision.kind !== 'uts') throw new Error(`expected uts, got ${decision.kind}`);
    expect(decision.caller.userId).toBe('user-1');
  });
});

describe('signed feed fixtures', () => {
  it('keeps fixture controls out of the production entry point', () => {
    expect(runtime).not.toHaveProperty('createUtsFixture');
    expect(runtime).not.toHaveProperty('setHeadAgeSeconds');
  });

  it('refuses a cold token with a signed head beyond the grace period', async () => {
    const { fixture, decide } = await setup();
    fixture.setHeadAgeSeconds(601);
    expect((await refusal(decide(await read(fixture)))).status).toBe(503);
    expect(fixture.calls.bootstrap).toBe(1);
  });
});

describe('a route that requires a fresh feed', () => {
  // The fixture dates a signed head at one-second resolution and adopt takes only a strictly
  // newer head, so the setup admits on a head signed two seconds ago; the refresh then signs its
  // head in the current second and always counts, with no wall-clock wait.
  const setupTwoSecondHead = async () => {
    const prepared = await setup();
    prepared.fixture.setHeadAgeSeconds(2);
    return prepared;
  };

  it('refuses an already-issued bearer once the refreshed head lists its session', async () => {
    const { fixture, decide } = await setupTwoSecondHead();
    const token = await read(fixture);
    expect((await decide(token, 'refresh')).kind).toBe('uts');

    fixture.setHeadAgeSeconds(0);
    await fixture.setRevokedSessions([FIXTURE_SESSION]);
    const refused = await refusal(decide(token, 'refresh'));
    expect([refused.status, refused.reason]).toEqual([401, 'revoked_session']);
  });

  it('admits the bearer while the refreshed head lists no revocation', async () => {
    const { fixture, decide } = await setupTwoSecondHead();
    const token = await read(fixture);
    expect((await decide(token, 'refresh')).kind).toBe('uts');
    const heads = fixture.calls.head;
    fixture.setHeadAgeSeconds(0);
    expect((await decide(token, 'refresh')).kind).toBe('uts');
    expect(fixture.calls.head).toBeGreaterThan(heads);
  });

  it('fails closed by the 30 s bound when the served head does not count', async () => {
    const { fixture, decide } = await setupTwoSecondHead();
    const token = await read(fixture);
    expect((await decide(token, 'refresh')).kind).toBe('uts');
    fixture.setHeadAgeSeconds(31);
    expect((await refusal(decide(token, 'refresh'))).status).toBe(503);
  });

  it('fails closed when the feed offers no head at all', async () => {
    const { fixture, decide } = await setupTwoSecondHead();
    const token = await read(fixture);
    expect((await decide(token, 'refresh')).kind).toBe('uts');
    fixture.setAvailable(false);
    expect((await refusal(decide(token, 'refresh'))).status).toBe(503);
  });
});

describe('a UTS user token', () => {
  it('admits the route scope and returns the caller and verified claims', async () => {
    const { fixture, decide } = await setup();
    const decision = await decide(await read(fixture, { sub: 'user-1' }));
    if (decision.kind !== 'uts') throw new Error(`expected uts, got ${decision.kind}`);
    expect(decision.caller).toEqual({
      userId: 'user-1',
      clientId: FIXTURE_CLIENT,
      org: null,
      sessionId: FIXTURE_SESSION,
    });
    expect(decision.claims.scope).toBe(READ);
    expect(decision.claims.exp - decision.claims.iat).toBe(600);
  });

  it('builds the verifier once and serves later requests from its copies', async () => {
    const { fixture, decide } = await setup();
    for (let i = 0; i < 3; i++) expect((await decide(await read(fixture))).kind).toBe('uts');
    expect(fixture.calls.bootstrap).toBe(1);
  });

  it.each<[string, Partial<FixtureClaims>, number, string]>([
    [
      'another audience',
      { aud: 'other-service', scope: 'other-service:things.read' },
      403,
      'audience',
    ],
    ['another scope of this audience', { scope: WRITE }, 403, 'scope_mismatch'],
    ['an unregistered scope', { scope: `${AUDIENCE}:unknown.read` }, 403, 'scope_unknown'],
    ['the STS issuer', { iss: 'https://sts.kilo-sts.dev' }, 401, 'issuer'],
    ['the production UTS issuer', { iss: 'https://uts.kiloapps.io' }, 401, 'issuer'],
    ['an expired token', { iat: 1_000, exp: 1_600 }, 401, 'expired'],
    ['no session', { sid: undefined }, 401, 'session_required'],
    [
      'a bot token, which names no session',
      { sid: undefined, bot_user: true, client_id: 'auto-routing-benchmark' },
      401,
      'session_required',
    ],
    ['a revoked session', { sid: FIXTURE_REVOKED_SESSION }, 401, 'revoked_session'],
    ['a revoked subject', { sub: FIXTURE_REVOKED_SUBJECT }, 401, 'revoked_subject'],
    ['a blocked account', { sub: FIXTURE_BLOCKED_SUBJECT }, 401, 'blocked_account'],
    ['a delegated actor', { act: { sub: 'sandbox-1' } }, 403, 'delegation'],
    ['an organization on a personal route', { org: 'org-1' }, 403, 'org_forbidden'],
    ['a client the scope does not list', { client_id: 'kilo-mobile' }, 403, 'client_not_allowed'],
    ['another environment in the env claim', { env: 'production' }, 401, 'environment'],
  ])('refuses %s', async (_name, claims, status, reason) => {
    const { fixture, decide } = await setup();
    const refused = await refusal(decide(await read(fixture, claims)));
    expect([refused.status, refused.reason]).toEqual([status, reason]);
    expect(refused.headers.get('cache-control')).toBe('no-store');
  });

  it.each<[string, Partial<FixtureClaims>, string]>([
    ['a delegated actor', { act: { sub: 'sandbox-1' } }, 'delegation'],
    ['a client the scope does not list', { client_id: 'kilo-mobile' }, 'client_not_allowed'],
  ])('refuses %s with insufficient_scope naming the route scope', async (_name, claims, reason) => {
    const { fixture, decide } = await setup();
    const refused = await refusal(decide(await read(fixture, claims)));
    expect([refused.status, refused.reason]).toEqual([403, reason]);
    expect(refused.body).toEqual({ error: 'insufficient_scope', scope: READ });
    expect(refused.headers.get('www-authenticate')).toBe(
      `Bearer error="insufficient_scope", scope="${READ}", resource_metadata="https://example.kiloapps.io/.well-known/oauth-protected-resource"`
    );
  });

  it('admits a delegable workflow scope only on the opted-in route and preserves direct client checks', async () => {
    const { fixture, decide } = await setup();
    const now = Math.floor(Date.now() / 1000);
    const workflow = {
      workflow_grant: true,
      client_id: 'kilo-web',
      iat: now,
      exp: now + 300,
    } as const;
    const token = await read(fixture, { ...workflow, act: { sub: 'web' }, req: 'web' });
    const admitted = await decide(token, 'workflow');
    expect(admitted.kind).toBe('uts');
    expect((await refusal(decide(token, 'read'))).reason).toBe('delegation');
    expect(
      (await refusal(decide(await read(fixture, { client_id: 'kilo-web' }), 'workflow'))).reason
    ).toBe('client_not_allowed');
    expect(
      (await refusal(decide(await read(fixture, { act: { sub: 'web' }, req: 'web' }), 'workflow')))
        .reason
    ).toBe('delegation');
    const otherWorkload = await refusal(
      decide(
        await read(fixture, { ...workflow, act: { sub: 'kilo-bot' }, req: 'kilo-bot' }),
        'workflow'
      )
    );
    expect([otherWorkload.status, otherWorkload.reason]).toEqual([403, 'delegation']);
    const twoHops = await refusal(
      decide(
        await read(fixture, {
          ...workflow,
          act: { sub: 'web', act: { sub: 'other' } },
          req: 'web',
        }),
        'workflow'
      )
    );
    expect([twoHops.status, twoHops.reason]).toEqual([403, 'delegation']);
  });

  it.each([
    ['targeted work grant', { target: 'workspace_123' }],
    ['child workflow', { workflow_root: '11111111-1111-4111-8111-111111111111' }],
    ['automation runtime', { automation_runtime: true }],
    ['sandbox grant', { sandbox_grant: true }],
    ['bot grant', { bot_user: true }],
    ['actor client_id', { act: { sub: 'web', client_id: 'other' } }],
  ] as const)(
    'refuses a workflow token carrying %s on an actorWorkloads route',
    async (_name, overrides) => {
      const { fixture, decide } = await setup();
      const now = Math.floor(Date.now() / 1000);
      const token = await read(fixture, {
        workflow_grant: true,
        client_id: 'kilo-web',
        act: { sub: 'web' },
        req: 'web',
        iat: now,
        exp: now + 300,
        ...overrides,
      });
      const refused = await refusal(decide(token, 'workflow'));
      expect([refused.status, refused.reason]).toEqual([403, 'delegation']);
    }
  );

  it('refuses a token that outlives the scope registry lifetime', async () => {
    const { fixture, decide } = await setup();
    const now = Math.floor(Date.now() / 1000);
    const refused = await refusal(decide(await read(fixture, { iat: now, exp: now + 601 })));
    expect([refused.status, refused.reason]).toEqual([401, 'lifetime']);
  });

  it('refuses a token signed with a key the key set does not hold', async () => {
    const { fixture, decide } = await setup();
    const token = await fixture.mintWithUnknownKey({ aud: AUDIENCE, scope: READ });
    expect((await refusal(decide(token))).status).toBe(401);
  });

  it('refuses a PAT, which no Worker user route accepts', async () => {
    const { decide } = await setup();
    const refused = await refusal(decide(`kilo_pat_${'A'.repeat(49)}`));
    expect(refused.status).toBe(401);
  });

  it('refuses a token without an env claim', async () => {
    const { fixture, decide } = await setup();
    const refused = await refusal(decide(await read(fixture, { env: undefined })));
    expect([refused.status, refused.body?.error]).toEqual([401, 'invalid_token']);
  });

  it('needs the token organization on an org route, equal to the one the request names', async () => {
    const { fixture, decide } = await setup();
    const mint = (org?: string) => fixture.mint({ aud: AUDIENCE, scope: ORG, org });
    const admitted = await decide(await mint('org-1'), 'org', {}, 'org-1');
    expect(admitted.kind === 'uts' && admitted.caller.org).toBe('org-1');
    expect((await decide(await mint('org-1'), 'org')).kind).toBe('uts');
    const other = await refusal(decide(await mint('org-1'), 'org', {}, 'org-2'));
    expect([other.status, other.reason]).toEqual([403, 'org_mismatch']);
    // With a request organization the library refuses a token without one.
    const none = await refusal(decide(await mint(), 'org', {}, 'org-1'));
    expect([none.status, none.reason]).toEqual([403, 'org_mismatch']);
    // Without one, the route itself still needs the token's organization.
    const unnamed = await refusal(decide(await mint(), 'org'));
    expect([unnamed.status, unnamed.reason]).toEqual([403, 'org_required']);
    // An empty request organization is still a request organization, never a personal route.
    const empty = await refusal(decide(await mint('org-1'), 'org', {}, ''));
    expect([empty.status, empty.reason]).toEqual([403, 'org_mismatch']);
  });
});

describe('a runtime-lease route', () => {
  const RUNTIME = `${AUDIENCE}:runtime.write`;
  const WORKLOAD = 'cloud-agent-next';
  const ROOT = 'ses_0123456789abcdefghijklmnop';

  async function runtimeSetup(runtimeLease = true) {
    const fixture = await createUtsFixture();
    const gate = createUtsUserGate({
      audience: AUDIENCE,
      resourceOriginOf: () => 'https://example.kiloapps.io',
      routes: {
        runtime: { scope: RUNTIME, requiresSession: true, org: 'optional', runtimeActor: WORKLOAD },
        write: { scope: WRITE, requiresSession: true, org: 'forbidden' },
      },
      scopeRegistry: fixtureScopeRegistry({
        [RUNTIME]: { allowedClients: [], runtimeLease },
        [WRITE]: { allowedClients: [FIXTURE_CLIENT] },
      }),
    });
    const env: UserBearerEnv = { environment: 'development', feed: fixture.feed };
    const decide = (token: string, route: 'runtime' | 'write' = 'runtime') =>
      gate.decide(token, env, route, () => {});
    const now = Math.floor(Date.now() / 1000);
    const mint = (claims: Partial<FixtureClaims> = {}) =>
      fixture.mint({
        aud: AUDIENCE,
        scope: RUNTIME,
        sub: 'owner-1',
        client_id: WORKLOAD,
        req: WORKLOAD,
        act: { sub: WORKLOAD },
        root_session_id: ROOT,
        iat: now,
        exp: now + 300,
        ...claims,
      });
    return { gate, env, decide, mint };
  }

  it('admits a token its one workload holds for the owner, with the root session claim', async () => {
    const { decide, mint } = await runtimeSetup();
    const decision = await decide(await mint({ org: 'org-1' }));
    if (decision.kind !== 'uts') throw new Error(`expected uts, got ${decision.kind}`);
    expect(decision.caller).toMatchObject({ userId: 'owner-1', clientId: WORKLOAD, org: 'org-1' });
    expect(decision.claims.root_session_id).toBe(ROOT);
    expect((await decide(await mint())).kind).toBe('uts');
  });

  it.each([
    ['no actor', { act: undefined }],
    ['another workload as actor', { act: { sub: 'kilo-mcp' } }],
    ['another requesting workload', { req: 'kilo-mcp' }],
    ['another client', { client_id: FIXTURE_CLIENT }],
  ] as const)('refuses a token with %s', async (_name, claims) => {
    const { decide, mint } = await runtimeSetup();
    const refused = await refusal(decide(await mint(claims)));
    expect([refused.status, refused.reason]).toEqual([403, 'runtime_actor']);
  });

  it('refuses a token that outlives the five-minute runtime lifetime', async () => {
    const { decide, mint } = await runtimeSetup();
    const now = Math.floor(Date.now() / 1000);
    const refused = await refusal(decide(await mint({ iat: now, exp: now + 301 })));
    expect([refused.status, refused.reason]).toEqual([401, 'lifetime']);
  });

  it('refuses a workload token for a scope the registry does not mint from a runtime lease', async () => {
    const { decide, mint } = await runtimeSetup(false);
    const refused = await refusal(decide(await mint()));
    expect([refused.status, refused.reason]).toEqual([403, 'runtime_actor']);
  });

  it('refuses a runtime token at its expiry, with no clock-skew grace', async () => {
    const { decide, mint } = await runtimeSetup();
    const now = Math.floor(Date.now() / 1000);
    const refused = await refusal(decide(await mint({ iat: now - 60, exp: now - 1 })));
    expect([refused.status, refused.reason]).toEqual([401, 'expired']);
  });

  it('keeps every other route closed to the runtime workload, and its scope out of metadata', async () => {
    const { gate, env, decide, mint } = await runtimeSetup();
    const refused = await refusal(decide(await mint({ scope: WRITE }), 'write'));
    expect([refused.status, refused.reason]).toEqual([403, 'delegation']);
    const metadata = (await gate.metadata(env).json()) as { scopes_supported: string[] };
    expect(metadata.scopes_supported).toEqual([WRITE]);
  });
});

describe('dependencies and configuration fail closed', () => {
  it('answers 503 with Retry-After while a cold instance cannot reach the feed', async () => {
    const { fixture, decide } = await setup();
    fixture.setAvailable(false);
    const refused = await refusal(decide(await read(fixture)));
    expect(refused.status).toBe(503);
    expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(0);
  });

  it.each<[string, Partial<UserBearerEnv>, string]>([
    ['an unmapped environment', { environment: 'preview' }, 'no_uts_environment'],
    ['a missing environment', { environment: undefined }, 'no_uts_environment'],
    ['the retired staging environment', { environment: 'staging' }, 'no_uts_environment'],
    ['an environment with no resource origin', { environment: 'production' }, 'no_resource_origin'],
    ['a missing feed binding', { feed: undefined }, 'no_feed_binding'],
  ])('answers 500 for %s', async (_name, overrides, reason) => {
    const { fixture, decide } = await setup();
    const refused = await refusal(decide(await read(fixture), 'read', overrides));
    expect([refused.status, refused.reason]).toEqual([500, reason]);
    expect(fixture.calls.bootstrap).toBe(0);
  });

  it('still sends a legacy bearer to the legacy path when UTS is misconfigured', async () => {
    const { decide } = await setup();
    expect(await decide(LEGACY_TOKEN, 'read', { feed: undefined })).toEqual({ kind: 'legacy' });
  });
});

describe('protected-resource metadata', () => {
  it('is 404 while the deployment has no UTS configuration', async () => {
    const { gate, env } = await setup();
    expect(gate.metadata(env).status).toBe(200);
    expect(gate.metadata({ ...env, feed: undefined }).status).toBe(404);
    expect(gate.metadata({ ...env, environment: 'preview' }).status).toBe(404);
  });

  it('names the resource, the environment issuer and the route scopes', async () => {
    const { gate, env } = await setup();
    const response = gate.metadata(env);
    expect(await response.json()).toEqual({
      resource: 'https://example.kiloapps.io',
      authorization_servers: ['http://localhost:8800'],
      bearer_methods_supported: ['header'],
      scopes_supported: [READ, WRITE, ORG],
    });
  });

  it('takes the resource from the phase 3 origin table by default', async () => {
    const fixture = await createUtsFixture('production');
    const gate = createUtsUserGate({
      audience: 'kilo-chat',
      routes: { chat: { scope: 'kilo-chat:chat.use', requiresSession: true, org: 'forbidden' } },
    });
    const env = { environment: 'production', feed: fixture.feed };
    expect(await gate.metadata(env).json()).toMatchObject({
      resource: 'https://chat.kiloapps.io',
      authorization_servers: ['https://uts.kiloapps.io'],
    });
  });

  it.each([
    [
      'an origin with a trailing slash',
      'https://example.kiloapps.io/',
      'https://example.kiloapps.io/.well-known/oauth-protected-resource',
    ],
    [
      'a path-bearing resource',
      'https://mcp.kiloapps.io/mcp',
      'https://mcp.kiloapps.io/.well-known/oauth-protected-resource/mcp',
    ],
    [
      'a multi-segment path with a trailing slash',
      'https://example.kiloapps.io/v1/mcp/',
      'https://example.kiloapps.io/.well-known/oauth-protected-resource/v1/mcp/',
    ],
    [
      'a port and a path',
      'https://example.test:8815/mcp',
      'https://example.test:8815/.well-known/oauth-protected-resource/mcp',
    ],
  ])('builds the RFC 9728 metadata URL for %s', async (_name, resource, expected) => {
    const fixture = await createUtsFixture();
    const gate = createUtsUserGate({
      audience: AUDIENCE,
      resourceOriginOf: () => resource,
      routes: { read: { scope: READ, requiresSession: true, org: 'forbidden' } },
      scopeRegistry: fixtureScopeRegistry({ [READ]: { allowedClients: [FIXTURE_CLIENT] } }),
    });
    const env: UserBearerEnv = { environment: 'development', feed: fixture.feed };

    const verifierRefusal = await refusal(decideFor(gate, env, `kilo_pat_${'A'.repeat(49)}`));
    expect([verifierRefusal.status, verifierRefusal.reason]).toEqual([401, 'pat_not_accepted']);
    expect(verifierRefusal.headers.get('www-authenticate')).toBe(
      `Bearer error="invalid_token", resource_metadata="${expected}"`
    );

    const token = await fixture.mint({
      aud: AUDIENCE,
      scope: READ,
      client_id: 'kilo-mobile',
    });
    const gateRefusal = await refusal(decideFor(gate, env, token));
    expect([gateRefusal.status, gateRefusal.reason]).toEqual([403, 'client_not_allowed']);
    expect(gateRefusal.headers.get('www-authenticate')).toBe(
      `Bearer error="insufficient_scope", scope="${READ}", resource_metadata="${expected}"`
    );
  });
});

describe('the RFC 9728 metadata merge', () => {
  const RESOURCE = 'https://example.kiloapps.io';

  it('keeps the STS document when the UTS deployment serves no metadata', async () => {
    const sts = Response.json({ resource: RESOURCE });
    expect(await mergeProtectedResourceMetadata(sts, new Response(null, { status: 404 }))).toBe(
      sts
    );
  });

  it('serves the UTS document alone without an STS document', async () => {
    const uts = Response.json({ resource: RESOURCE });
    expect(await mergeProtectedResourceMetadata(null, uts)).toBe(uts);
  });

  it('keeps the STS document when the two documents name different resources', async () => {
    const document = (resource: string) => ({
      resource,
      authorization_servers: ['https://sts.kilo-sts.dev'],
      bearer_methods_supported: ['header'],
      scopes_supported: ['example-service:things.read'],
    });
    const sts = Response.json(document(RESOURCE));
    const uts = Response.json(document('https://elsewhere.example.com'));
    expect(await mergeProtectedResourceMetadata(sts, uts)).toBe(sts);
  });

  it('keeps the STS document when either document leaves the published shape', async () => {
    const sts = Response.json({ resource: RESOURCE });
    expect(await mergeProtectedResourceMetadata(sts, Response.json({}))).toBe(sts);
    const malformedSts = Response.json({ resource: RESOURCE, authorization_servers: [] });
    const uts = Response.json({
      resource: RESOURCE,
      authorization_servers: ['https://uts.kiloapps.io'],
      bearer_methods_supported: ['header'],
      scopes_supported: ['example-service:things.read'],
    });
    expect(await mergeProtectedResourceMetadata(malformedSts, uts)).toBe(malformedSts);
  });

  it('merges documents that omit optional members without fabricating arrays', async () => {
    const bareSts = Response.json({ resource: RESOURCE });
    const bareUts = Response.json({ resource: RESOURCE });
    const bare = await mergeProtectedResourceMetadata(bareSts, bareUts);
    expect(await bare?.json()).toEqual({ resource: RESOURCE });

    const sts = Response.json({
      resource: RESOURCE,
      authorization_servers: ['https://sts.kilo-sts.dev'],
    });
    const uts = Response.json({
      resource: RESOURCE,
      scopes_supported: ['example-service:things.read'],
    });
    const merged = await mergeProtectedResourceMetadata(sts, uts);
    expect(await merged?.json()).toEqual({
      resource: RESOURCE,
      authorization_servers: ['https://sts.kilo-sts.dev'],
      scopes_supported: ['example-service:things.read'],
    });
  });

  it('keeps the STS document when either body is not JSON', async () => {
    const document = {
      resource: RESOURCE,
      authorization_servers: ['https://uts.kiloapps.io'],
      bearer_methods_supported: ['header'],
      scopes_supported: ['example-service:things.read'],
    };
    const nonJsonSts = new Response('not json', { headers: { 'content-type': 'text/plain' } });
    await expect(mergeProtectedResourceMetadata(nonJsonSts, Response.json(document))).resolves.toBe(
      nonJsonSts
    );
    const sts = Response.json(document);
    const nonJsonUts = new Response('not json', { headers: { 'content-type': 'text/plain' } });
    await expect(mergeProtectedResourceMetadata(sts, nonJsonUts)).resolves.toBe(sts);
  });

  it('merges both issuers and both scope sets on the shared resource', async () => {
    const sts = Response.json({
      resource: RESOURCE,
      authorization_servers: ['https://sts.kilo-sts.dev', 'https://both.kiloapps.io'],
      bearer_methods_supported: ['header'],
      scopes_supported: ['example-service:sts.read'],
    });
    const uts = Response.json({
      resource: RESOURCE,
      authorization_servers: ['https://both.kiloapps.io', 'https://uts.kiloapps.io'],
      bearer_methods_supported: ['header'],
      scopes_supported: ['example-service:sts.read', 'example-service:things.read'],
    });
    const response = await mergeProtectedResourceMetadata(sts, uts);
    expect(response?.status).toBe(200);
    expect(response?.headers.get('cache-control')).toBe('public, max-age=300');
    expect(await response?.json()).toEqual({
      resource: RESOURCE,
      authorization_servers: [
        'https://sts.kilo-sts.dev',
        'https://both.kiloapps.io',
        'https://uts.kiloapps.io',
      ],
      bearer_methods_supported: ['header'],
      scopes_supported: ['example-service:sts.read', 'example-service:things.read'],
    });
  });
});

describe('gate configuration', () => {
  it('refuses a route scope of another audience', () => {
    const route = { scope: 'other:things.read', requiresSession: true, org: 'forbidden' } as const;
    expect(() => createUtsUserGate({ audience: AUDIENCE, routes: { r: route } })).toThrow(
      /not a scope of/
    );
  });
});

describe('readWidgetGrantRevocations', () => {
  const SID = '00000000-0000-4000-8000-000000000001';
  const UNAVAILABLE = { status: 'unavailable', retryAfterSeconds: 5 };

  const feedWith = (
    widgetRevocations: NonNullable<UtsFeedBinding['widgetRevocations']>
  ): UtsFeedBinding => ({
    head: async () => null,
    list: async () => null,
    bootstrap: async () => null,
    jwks: async () => null,
    widgetRevocations,
  });

  it('disposes the feed result once it holds the validated copy', async () => {
    const dispose = vi.fn();
    const widgetRevocations = vi.fn(
      async (_sids: readonly string[], _options?: { held?: boolean }) => ({
        status: 'ok',
        revoked: [SID],
        [Symbol.dispose]: dispose,
      })
    );
    expect(
      await readWidgetGrantRevocations(feedWith(widgetRevocations), [SID], { held: true })
    ).toEqual({
      status: 'ok',
      revoked: [SID],
    });
    expect(widgetRevocations).toHaveBeenCalledWith([SID], { held: true });
    expect(dispose).toHaveBeenCalledOnce();
  });

  it('disposes a malformed feed result and answers unavailable', async () => {
    const dispose = vi.fn();
    const widgetRevocations = vi.fn(async () => ({
      status: 'ok',
      revoked: 'not-an-array',
      [Symbol.dispose]: dispose,
    }));
    expect(await readWidgetGrantRevocations(feedWith(widgetRevocations), [SID])).toEqual(
      UNAVAILABLE
    );
    expect(dispose).toHaveBeenCalledOnce();
  });

  it('gives up a stalled feed read after the timeout and disposes a late result', async () => {
    vi.useFakeTimers({ now: Date.now() });
    try {
      const late = Promise.withResolvers<unknown>();
      const dispose = vi.fn();
      const feed = feedWith(async () => await late.promise);
      const pending = readWidgetGrantRevocations(feed, [SID]);
      await vi.advanceTimersByTimeAsync(WIDGET_GRANT_REVOCATIONS_TIMEOUT_MS);
      expect(await pending).toEqual(UNAVAILABLE);
      late.resolve({ status: 'ok', revoked: [], [Symbol.dispose]: dispose });
      await vi.waitFor(() => expect(dispose).toHaveBeenCalledOnce());
    } finally {
      vi.useRealTimers();
    }
  });

  it('passes the race abort signal to feed auth and the token to the feed', async () => {
    const widgetRevocations = vi.fn(async () => ({ status: 'ok', revoked: [SID] }));
    const auth = vi.fn(async (signal: AbortSignal) => {
      expect(signal).toBeInstanceOf(AbortSignal);
      expect(signal.aborted).toBe(false);
      return 'feed-token';
    });
    expect(
      await readWidgetGrantRevocations(feedWith(widgetRevocations), [SID], { held: true }, auth)
    ).toEqual({ status: 'ok', revoked: [SID] });
    expect(widgetRevocations).toHaveBeenCalledWith([SID], { held: true }, 'feed-token');
  });

  it('aborts feed auth at the timeout and never calls the feed', async () => {
    vi.useFakeTimers({ now: Date.now() });
    try {
      let received: AbortSignal | undefined;
      const auth = vi.fn(
        async (signal: AbortSignal) =>
          await new Promise<string | undefined>(() => {
            received = signal;
          })
      );
      const widgetRevocations = vi.fn(async () => ({ status: 'ok', revoked: [] }));
      const pending = readWidgetGrantRevocations(
        feedWith(widgetRevocations),
        [SID],
        undefined,
        auth
      );
      await vi.advanceTimersByTimeAsync(WIDGET_GRANT_REVOCATIONS_TIMEOUT_MS);
      expect(await pending).toEqual(UNAVAILABLE);
      expect(received?.aborted).toBe(true);
      expect(widgetRevocations).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});
