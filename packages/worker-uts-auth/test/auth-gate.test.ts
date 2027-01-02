import { describe, expect, it, vi } from 'vitest';
import { THIRD_PARTY_CLIENTS } from '@kilocode/uts-contracts';
import { createPatString, hashPat, type PatRecord } from '@kilocode/verify';
import {
  createUtsAuthGate,
  type UserBearerEnv,
  type UtsAuthOrgDecision,
  type UtsAuthOrgProof,
} from '../src/index';
import {
  FIXTURE_CLIENT,
  FIXTURE_SESSION,
  createUtsFixture,
  fixtureScopeRegistry,
  type FixtureClaims,
} from '../src/testing';

const AUDIENCE = 'cloud-agent-next';
const READ = `${AUDIENCE}:sandboxes.v1.read`;
const USE = `${AUDIENCE}:sandboxes.v1.use`;
const CONFIG = `${AUDIENCE}:sandboxes.v1.config`;
const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';
const GRANT_ID = '33333333-3333-4333-8333-333333333333';
const WORKFLOW = { workload: 'factory', scope: USE };
const LEGACY_TOKEN = `${btoa(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).replace(/=+$/, '')}.e30.c2ln`;

function workflowClaims(): FixtureClaims {
  const iat = Math.floor(Date.now() / 1000);
  return {
    aud: AUDIENCE,
    scope: USE,
    sub: 'user-1',
    client_id: 'kilo-web',
    workflow_grant: true,
    sid: GRANT_ID,
    act: { sub: 'factory' },
    req: 'factory',
    org: ORG_A,
    iat,
    exp: iat + 300,
  };
}

async function setup(orgDecision: UtsAuthOrgDecision = 'admitted') {
  const fixture = await createUtsFixture();
  const patRecords = new Map<string, PatRecord>();
  const orgChecks: Array<{ userId: string; orgId: string; proof: UtsAuthOrgProof }> = [];
  let nextOrgDecision: UtsAuthOrgDecision | 'throw' = orgDecision;

  const gate = createUtsAuthGate({
    resourceOriginOf: environment =>
      environment === 'development' ? 'https://cloud-agent.kilosessions.ai' : null,
    routes: {
      list: { scopes: [READ, USE], tenant: 'personal_or_org', allowPat: true },
      create: { scopes: [USE], tenant: 'personal_or_org', allowPat: true },
      personalOnly: { scopes: [READ], tenant: 'personal', allowPat: true },
      orgOnly: { scopes: [CONFIG], tenant: 'org', allowPat: true },
      jwtOnly: { scopes: [USE], tenant: 'personal_or_org', allowPat: false },
      workflow: {
        scopes: [READ, USE],
        tenant: 'personal_or_org',
        workflow: WORKFLOW,
        requiresSession: false,
        allowPat: true,
        feed: 'refresh',
      },
    },
    pat: {
      lookup: async (_env, hash) => {
        const record = patRecords.get(hash);
        return record === undefined ? { status: 'not_found' } : { status: 'found', record };
      },
    },
    authorizeOrg: async (_env, input) => {
      orgChecks.push(input);
      if (nextOrgDecision === 'throw') throw new Error('db down');
      return nextOrgDecision;
    },
    scopeRegistry: fixtureScopeRegistry({
      [READ]: { allowedClients: [FIXTURE_CLIENT, 'kilo-web'], patEligible: true },
      [USE]: { allowedClients: [FIXTURE_CLIENT, 'kilo-web'], patEligible: true },
      [CONFIG]: { allowedClients: [FIXTURE_CLIENT], patEligible: true },
    }),
  });

  const env: UserBearerEnv = { environment: 'development', feed: fixture.feed };
  const pending: Promise<unknown>[] = [];

  async function registerPat(overrides: Partial<PatRecord> = {}) {
    const token = createPatString();
    const record: PatRecord = {
      patId: 'pat-1',
      subject: 'user-1',
      audience: AUDIENCE,
      scope: USE,
      scopes: [USE],
      org: null,
      ssoOrg: null,
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
      ...overrides,
    };
    patRecords.set(await hashPat(token), record);
    return token;
  }

  return {
    fixture,
    gate,
    env,
    orgChecks,
    registerPat,
    setOrgDecision(value: UtsAuthOrgDecision | 'throw') {
      nextOrgDecision = value;
    },
    async flush() {
      await Promise.allSettled(pending);
    },
    waitUntil: (promise: Promise<unknown>) => {
      pending.push(promise);
    },
  };
}

describe('createUtsAuthGate', () => {
  it('derives the shared audience from route scopes and rejects mixed audiences', () => {
    expect(
      createUtsAuthGate({
        routes: {
          personal: { scopes: [READ], tenant: 'personal', allowPat: true },
        },
      }).audience
    ).toBe(AUDIENCE);

    expect(() =>
      createUtsAuthGate({
        routes: {
          a: { scopes: [READ], tenant: 'personal' },
          b: { scopes: ['other-service:foo'], tenant: 'personal' },
        },
      })
    ).toThrow(/does not belong to audience/);

    expect(() =>
      createUtsAuthGate({
        routes: {
          bad: { scopes: ['gateway'], tenant: 'personal' },
        },
      })
    ).toThrow(/not a valid <audience>:<capability> scope/);
  });

  it('requires authorizeOrg at compile time whenever any route allows org context', () => {
    // Personal-only gate compiles without authorizeOrg.
    const personalGate = createUtsAuthGate({
      routes: {
        me: { scopes: [READ], tenant: 'personal', allowPat: true },
      },
    });
    expect(personalGate.audience).toBe(AUDIENCE);

    // Org-capable gate without authorizeOrg must fail TypeScript compilation.
    // @ts-expect-error authorizeOrg is required when any route admits an organization
    const badGate = createUtsAuthGate({
      routes: {
        create: { scopes: [USE], tenant: 'personal_or_org', allowPat: true },
      },
    });
    expect(badGate.audience).toBe(AUDIENCE);

    // Distributive check: a union of a personal-only map and an org-capable map must also require authorizeOrg.
    const variantRoutes =
      Math.random() > 0.5
        ? { me: { scopes: [READ] as const, tenant: 'personal' as const } }
        : {
            me: { scopes: [READ] as const, tenant: 'personal' as const },
            org: { scopes: [USE] as const, tenant: 'org' as const },
          };
    // @ts-expect-error union route map where one variant admits an organization requires authorizeOrg
    const badUnionGate = createUtsAuthGate({ routes: variantRoutes });
    expect(badUnionGate.audience).toBe(AUDIENCE);
  });

  it('defaults effectiveOrg from an org-bound PAT when header is omitted and enforces live SSO', async () => {
    const { gate, env, orgChecks, registerPat, setOrgDecision, waitUntil } = await setup();
    const token = await registerPat({
      scopes: [USE, CONFIG],
      org: ORG_A,
      ssoOrg: 'org_workos_a',
    });

    const ok = await gate.decide(
      { authorization: `Bearer ${token}`, clientAddress: '203.0.113.10' },
      'create',
      env,
      waitUntil
    );
    expect(ok).toMatchObject({
      kind: 'admitted',
      credential: 'pat',
      principal: { userId: 'user-1', orgId: ORG_A, scope: USE },
      ssoOrg: 'org_workos_a',
    });
    expect(orgChecks).toEqual([
      {
        userId: 'user-1',
        orgId: ORG_A,
        proof: { kind: 'pat', tokenOrganizationId: ORG_A, ssoOrganizationId: 'org_workos_a' },
      },
    ]);

    // Multi-scope PAT also satisfies orgOnly CONFIG route without sending the header.
    const okConfig = await gate.decide(
      { authorization: `Bearer ${token}`, clientAddress: '203.0.113.10' },
      'orgOnly',
      env,
      waitUntil
    );
    expect(okConfig).toMatchObject({
      kind: 'admitted',
      principal: { userId: 'user-1', orgId: ORG_A, scope: CONFIG },
    });

    // Conflicting org header is refused before calling authorizeOrg.
    const conflict = await gate.decide(
      {
        authorization: `Bearer ${token}`,
        organizationHeader: ORG_B,
        clientAddress: '203.0.113.10',
      },
      'create',
      env,
      waitUntil
    );
    expect(conflict).toMatchObject({ kind: 'refused', status: 403, code: 'org_mismatch' });
    expect(orgChecks).toHaveLength(2);

    // Live SSO denial refuses the PAT with 403 sso_required.
    setOrgDecision('sso_required');
    const ssoDenied = await gate.decide(
      { authorization: `Bearer ${token}`, clientAddress: '203.0.113.10' },
      'create',
      env,
      waitUntil
    );
    expect(ssoDenied).toMatchObject({ kind: 'refused', status: 403, code: 'sso_required' });
  });

  it('keeps personal PATs strictly personal and refuses org headers before hitting authorizeOrg', async () => {
    const { gate, env, orgChecks, registerPat, waitUntil } = await setup();
    const personal = await registerPat({ org: null, ssoOrg: null });

    const okPersonal = await gate.decide(
      { authorization: `Bearer ${personal}`, clientAddress: '203.0.113.10' },
      'create',
      env,
      waitUntil
    );
    expect(okPersonal).toMatchObject({
      kind: 'admitted',
      principal: { userId: 'user-1', orgId: null, scope: USE },
    });
    expect(orgChecks).toEqual([]);

    const refusedOrgHeader = await gate.decide(
      {
        authorization: `Bearer ${personal}`,
        organizationHeader: ORG_A,
        clientAddress: '203.0.113.10',
      },
      'create',
      env,
      waitUntil
    );
    expect(refusedOrgHeader).toMatchObject({
      kind: 'refused',
      status: 403,
      code: 'org_mismatch',
      reason: 'personal_token_org_header',
    });
    expect(orgChecks).toEqual([]);

    // Org-bound PAT on a personal-only route is refused with org_forbidden.
    const orgPat = await registerPat({ scope: READ, scopes: [READ], org: ORG_A });
    const refusedPersonalOnly = await gate.decide(
      { authorization: `Bearer ${orgPat}`, clientAddress: '203.0.113.10' },
      'personalOnly',
      env,
      waitUntil
    );
    expect(refusedPersonalOnly).toMatchObject({
      kind: 'refused',
      status: 403,
      code: 'org_mismatch',
      reason: 'org_forbidden',
    });
  });

  it('verifies interactive JWTs through the exact same gate and enforces live org + SSO policy', async () => {
    const { fixture, gate, env, orgChecks, setOrgDecision, waitUntil } = await setup();
    const jwt = await fixture.mint({
      sub: 'user-1',
      aud: AUDIENCE,
      scope: USE,
      org: ORG_A,
      amr: ['sso'],
      sso_org: 'org_workos_a',
    });

    const admitted = await gate.decide(
      { authorization: `Bearer ${jwt}` },
      'jwtOnly',
      env,
      waitUntil
    );
    expect(admitted).toMatchObject({
      kind: 'admitted',
      credential: 'access_token',
      principal: { userId: 'user-1', orgId: ORG_A, scope: USE },
    });
    expect(orgChecks).toEqual([
      {
        userId: 'user-1',
        orgId: ORG_A,
        proof: {
          kind: 'interactive',
          amr: ['sso'],
          tokenOrganizationId: ORG_A,
          ssoOrganizationId: 'org_workos_a',
        },
      },
    ]);

    // Fails closed with 503 if authorizeOrg throws.
    setOrgDecision('throw');
    const unavailable = await gate.decide(
      { authorization: `Bearer ${jwt}` },
      'jwtOnly',
      env,
      waitUntil
    );
    expect(unavailable).toMatchObject({
      kind: 'refused',
      status: 503,
      code: 'organization_policy_unavailable',
    });
  });

  describe('workflow grants', () => {
    it('rechecks the same tenant-bound grant with a renewed token after an authority outage', async () => {
      const { fixture, gate, env, orgChecks, setOrgDecision, waitUntil } = await setup();
      fixture.setHeadAgeSeconds(2);
      const claims = workflowClaims();
      const first = await fixture.mint({ ...claims, jti: crypto.randomUUID() });
      const renewed = await fixture.mint({ ...claims, jti: crypto.randomUUID() });
      const decide = (token: string, organizationHeader = ORG_A) =>
        gate.decide(
          { authorization: `Bearer ${token}`, organizationHeader },
          'workflow',
          env,
          waitUntil
        );
      expect(await decide(first)).toMatchObject({
        kind: 'admitted',
        principal: { orgId: ORG_A },
        sessionId: null,
      });
      expect(await decide(renewed, ORG_B)).toMatchObject({ kind: 'refused', code: 'org_mismatch' });
      expect(orgChecks).toHaveLength(1);
      setOrgDecision('unavailable');
      expect(await decide(renewed)).toMatchObject({
        kind: 'refused',
        status: 503,
        code: 'organization_policy_unavailable',
      });
      setOrgDecision('admitted');
      expect(await decide(renewed)).toMatchObject({
        kind: 'admitted',
        principal: { orgId: ORG_A },
      });
      expect(orgChecks).toEqual(Array(3).fill(orgChecks[0]));
      expect(orgChecks[0]?.proof).toMatchObject({
        kind: 'workflow',
        grantId: GRANT_ID,
        tokenOrganizationId: ORG_A,
      });
      fixture.setHeadAgeSeconds(0);
      await fixture.setRevokedSessions([GRANT_ID]);
      for (const token of [first, renewed]) {
        expect(await decide(token)).toMatchObject({ kind: 'refused', reason: 'revoked_session' });
      }
      expect(orgChecks).toHaveLength(3);
    });

    it('admits only the opted-in route, passes grant proof only to authorizeOrg and observes revocation', async () => {
      const { fixture, gate, env, orgChecks, waitUntil } = await setup();
      fixture.setHeadAgeSeconds(2);
      const claims = workflowClaims();
      const input = {
        authorization: `Bearer ${await fixture.mint(claims)}`,
        organizationHeader: ORG_A,
      };
      expect(await gate.decide(input, 'list', env, waitUntil)).toMatchObject({
        kind: 'refused',
        reason: 'delegation',
      });
      expect(orgChecks).toEqual([]);

      const admitted = await gate.decide(input, 'workflow', env, waitUntil);
      expect(admitted).toMatchObject({
        kind: 'admitted',
        credential: 'access_token',
        clientId: 'kilo-web',
        principal: { userId: 'user-1', orgId: ORG_A, scope: USE },
        sessionId: null,
        claims,
        kid: expect.any(String),
      });
      expect(admitted).not.toHaveProperty('proof');
      expect(orgChecks).toEqual([
        {
          userId: 'user-1',
          orgId: ORG_A,
          proof: {
            kind: 'workflow',
            grantId: GRANT_ID,
            workload: 'factory',
            tokenOrganizationId: ORG_A,
          },
        },
      ]);

      fixture.setHeadAgeSeconds(0);
      await fixture.setRevokedSessions([GRANT_ID]);
      expect(await gate.decide(input, 'workflow', env, waitUntil)).toMatchObject({
        kind: 'refused',
        status: 401,
        reason: 'revoked_session',
      });
      expect(orgChecks).toHaveLength(1);
    });

    it.each([
      ['missing workflow marker', { workflow_grant: undefined }],
      ['requester without an actor or marker', { act: undefined, workflow_grant: undefined }],
      ['missing actor', { act: undefined }],
      ['missing actor and requester', { act: undefined, req: undefined }],
      ['wrong workload', { act: { sub: 'web' }, req: 'web' }],
      ['wrong requester', { req: 'web' }],
      ['wrong actor', { act: { sub: 'web' } }],
      ['missing requester', { req: undefined }],
      ['chained actor', { act: { sub: 'factory', act: { sub: 'web' } } }],
      ['actor client', { act: { sub: 'factory', client_id: 'other' } }],
      ['missing grant ID', { sid: undefined }],
      ['invalid grant ID', { sid: 'not-a-uuid' }],
      ['another allowed route scope', { scope: READ }],
      ['multiple scopes', { scope: `${USE} ${READ}` }],
      ['additional scope list', { scopes: [USE, CONFIG] }],
      ['targeted work grant', { target: 'other' }],
      ['child workflow', { workflow_root: FIXTURE_SESSION }],
      ['sandbox grant', { sandbox_grant: true }],
      ['bot grant', { bot_user: true }],
      ['automation runtime', { automation_runtime: true }],
      ['other audience', { aud: 'other' }],
      ['other environment', { env: 'production' }],
      ['other issuer', { iss: 'https://other.invalid' }],
    ] as const)('refuses %s before organization authorization', async (_name, overrides) => {
      const { fixture, gate, env, orgChecks, waitUntil } = await setup();
      const token = await fixture.mint({ ...workflowClaims(), ...overrides });
      const decision = await gate.decide(
        { authorization: `Bearer ${token}`, organizationHeader: ORG_A },
        'workflow',
        env,
        waitUntil
      );
      expect(decision).toMatchObject({ kind: 'refused' });
      expect(orgChecks).toEqual([]);
    });

    it.each([FIXTURE_CLIENT, 'unregistered-client'])(
      'refuses a workflow from client %s as a delegation',
      async clientId => {
        const { fixture, gate, env, orgChecks, waitUntil } = await setup();
        const token = await fixture.mint({ ...workflowClaims(), client_id: clientId });

        expect(
          await gate.decide(
            { authorization: `Bearer ${token}`, organizationHeader: ORG_A },
            'workflow',
            env,
            waitUntil
          )
        ).toMatchObject({ kind: 'refused', status: 403, reason: 'delegation' });
        expect(orgChecks).toEqual([]);
      }
    );

    it('refuses a lifetime of 301 seconds even if fewer than 300 seconds remain', async () => {
      const { fixture, gate, env, orgChecks, waitUntil } = await setup();
      const iat = Math.floor(Date.now() / 1000) - 10;
      const token = await fixture.mint({ ...workflowClaims(), iat, exp: iat + 301 });
      expect(
        await gate.decide(
          { authorization: `Bearer ${token}`, organizationHeader: ORG_A },
          'workflow',
          env,
          waitUntil
        )
      ).toMatchObject({ kind: 'refused', status: 401, reason: 'lifetime' });
      expect(orgChecks).toEqual([]);
    });

    it.each([
      [ORG_A, undefined],
      [ORG_A, ''],
      [ORG_A, ORG_B],
      [undefined, ORG_A],
      [undefined, undefined],
    ])('requires matching token org %s and explicit header %s', async (org, organizationHeader) => {
      const { fixture, gate, env, orgChecks, waitUntil } = await setup();
      const token = await fixture.mint({ ...workflowClaims(), org });
      expect(
        await gate.decide(
          { authorization: `Bearer ${token}`, organizationHeader },
          'workflow',
          env,
          waitUntil
        )
      ).toMatchObject({ kind: 'refused', status: 403, code: 'org_mismatch' });
      expect(orgChecks).toEqual([]);
    });

    it('fails closed without a live organization authorizer or when it denies or throws', async () => {
      const { fixture, gate, env, setOrgDecision, waitUntil } = await setup('not_member');
      const input = {
        authorization: `Bearer ${await fixture.mint(workflowClaims())}`,
        organizationHeader: ORG_A,
      };
      // @ts-expect-error exercise the runtime guard for untyped consumers
      const missing = createUtsAuthGate({
        routes: { create: { scopes: [USE], tenant: 'org', workflow: WORKFLOW } },
      });
      expect(await missing.decide(input, 'create', env, waitUntil)).toMatchObject({
        kind: 'refused',
        reason: 'org_authorizer_missing',
      });
      expect(await gate.decide(input, 'workflow', env, waitUntil)).toMatchObject({
        kind: 'refused',
        status: 403,
        code: 'organization_not_admitted',
      });
      setOrgDecision('throw');
      expect(await gate.decide(input, 'workflow', env, waitUntil)).toMatchObject({
        kind: 'refused',
        status: 503,
        code: 'organization_policy_unavailable',
      });
    });

    it('keeps ordinary interactive and PAT credentials distinct on opted-in routes', async () => {
      const { fixture, gate, env, orgChecks, registerPat, waitUntil } = await setup();
      const token = await fixture.mint({
        aud: AUDIENCE,
        scope: USE,
        org: ORG_A,
        client_id: 'kilo-web',
      });
      expect(
        await gate.decide({ authorization: `Bearer ${token}` }, 'workflow', env, waitUntil)
      ).toMatchObject({
        kind: 'admitted',
        credential: 'access_token',
        sessionId: FIXTURE_SESSION,
      });
      const pat = await registerPat({ org: ORG_A });
      expect(
        await gate.decide(
          { authorization: `Bearer ${pat}`, clientAddress: '203.0.113.10' },
          'workflow',
          env,
          waitUntil
        )
      ).toMatchObject({ kind: 'admitted', credential: 'pat' });
      expect(orgChecks.map(check => check.proof.kind)).toEqual(['interactive', 'pat']);
    });
  });

  it('refuses bot keys, legacy tokens, invalid org headers, and PATs on JWT-only routes', async () => {
    const { gate, env, registerPat, waitUntil } = await setup();
    const pat = await registerPat();

    expect(
      await gate.decide(
        { authorization: `Bearer kilo_bot_${'a'.repeat(49)}` },
        'create',
        env,
        waitUntil
      )
    ).toMatchObject({ kind: 'refused', status: 401, reason: 'bot_key_not_supported' });

    expect(
      await gate.decide({ authorization: `Bearer ${LEGACY_TOKEN}` }, 'create', env, waitUntil)
    ).toMatchObject({ kind: 'refused', status: 401, reason: 'legacy_token_refused' });

    expect(
      await gate.decide(
        {
          authorization: `Bearer ${pat}`,
          organizationHeader: 'not-a-uuid',
          clientAddress: '1.1.1.1',
        },
        'create',
        env,
        waitUntil
      )
    ).toMatchObject({ kind: 'refused', status: 400, code: 'invalid_organization' });

    expect(
      await gate.decide(
        { authorization: `Bearer ${pat}`, clientAddress: '1.1.1.1' },
        'jwtOnly',
        env,
        waitUntil
      )
    ).toMatchObject({ kind: 'refused', status: 401, reason: 'pat_not_accepted' });
  });

  it('inserts the well-known path before the resource path in gate challenges', async () => {
    const fixture = await createUtsFixture();
    const gate = createUtsAuthGate({
      resourceOriginOf: () => 'https://mcp.kiloapps.io/mcp',
      routes: { read: { scopes: [READ], tenant: 'personal' } },
      scopeRegistry: fixtureScopeRegistry({ [READ]: { allowedClients: [FIXTURE_CLIENT] } }),
    });
    const env: UserBearerEnv = { environment: 'development', feed: fixture.feed };
    const metadataUrl = 'https://mcp.kiloapps.io/.well-known/oauth-protected-resource/mcp';

    const missing = await gate.decide({ authorization: null }, 'read', env, () => {});
    if (missing.kind !== 'refused') throw new Error('expected refusal');
    expect(missing.status).toBe(401);
    expect(missing.response.headers.get('www-authenticate')).toBe(
      `Bearer error="invalid_token", resource_metadata="${metadataUrl}"`
    );

    const token = await fixture.mint({
      sub: 'user-1',
      aud: AUDIENCE,
      scope: READ,
      client_id: 'kilo-mobile',
    });
    const insufficient = await gate.decide(
      { authorization: `Bearer ${token}` },
      'read',
      env,
      () => {}
    );
    if (insufficient.kind !== 'refused') throw new Error('expected refusal');
    expect([insufficient.status, insufficient.reason]).toEqual([403, 'client_not_allowed']);
    expect(insufficient.response.headers.get('www-authenticate')).toBe(
      `Bearer error="insufficient_scope", scope="${READ}", resource_metadata="${metadataUrl}"`
    );
  });

  it('sends a WWW-Authenticate header when a PAT lacks a client address', async () => {
    const fixture = await createUtsFixture();
    const token = createPatString();
    const origin = 'https://cloud-agent.kilosessions.ai';
    const metadataUrl = `${origin}/.well-known/oauth-protected-resource`;
    const missingAddresses: Array<string | null | undefined> = [undefined, null, '', '   '];

    for (const configuredOrigin of [origin, null]) {
      const lookup = vi.fn(async () => ({ status: 'not_found' as const }));
      const gate = createUtsAuthGate({
        resourceOriginOf: () => configuredOrigin,
        routes: { read: { scopes: [READ], tenant: 'personal', allowPat: true } },
        pat: { lookup },
        scopeRegistry: fixtureScopeRegistry({
          [READ]: { allowedClients: [FIXTURE_CLIENT], patEligible: true },
        }),
      });
      const env: UserBearerEnv = { environment: 'development', feed: fixture.feed };
      const expectedChallenge =
        configuredOrigin === null
          ? 'Bearer error="invalid_token"'
          : `Bearer error="invalid_token", resource_metadata="${metadataUrl}"`;

      for (const clientAddress of missingAddresses) {
        const result = await gate.decide(
          { authorization: `Bearer ${token}`, clientAddress },
          'read',
          env,
          () => {}
        );
        expect(result).toMatchObject({
          kind: 'refused',
          status: 401,
          code: 'invalid_token',
          reason: 'pat_client_address_missing',
        });
        if (result.kind !== 'refused') throw new Error('expected refusal');
        expect(result.response.headers.get('www-authenticate')).toBe(expectedChallenge);
        expect(result.response.headers.get('cache-control')).toBe('no-store');
        expect(await result.response.json()).toEqual({ error: 'invalid_token' });
      }
      expect(lookup).not.toHaveBeenCalled();
    }
  });

  it('omits resource_metadata from an insufficient_scope challenge when no origin is configured', async () => {
    const fixture = await createUtsFixture();
    const gate = createUtsAuthGate({
      resourceOriginOf: () => null,
      routes: { read: { scopes: [READ], tenant: 'personal' } },
      scopeRegistry: fixtureScopeRegistry({ [READ]: { allowedClients: [FIXTURE_CLIENT] } }),
    });
    const env: UserBearerEnv = { environment: 'development', feed: fixture.feed };
    const token = await fixture.mint({
      aud: AUDIENCE,
      scope: READ,
      sub: 'user-1',
      client_id: 'kilo-mobile',
    });
    const result = await gate.decide({ authorization: `Bearer ${token}` }, 'read', env, () => {});
    expect(result).toMatchObject({
      kind: 'refused',
      status: 403,
      code: 'insufficient_scope',
      reason: 'client_not_allowed',
    });
    if (result.kind !== 'refused') throw new Error('expected refusal');
    expect(result.response.headers.get('www-authenticate')).toBe(
      `Bearer error="insufficient_scope", scope="${READ}"`
    );
    expect(result.response.headers.get('cache-control')).toBe('no-store');
    expect(await result.response.json()).toEqual({ error: 'insufficient_scope', scope: READ });
  });

  it('binds each concurrent PAT lookup to its own request env', async () => {
    const fixtureA = await createUtsFixture();
    const fixtureB = await createUtsFixture();
    type TaggedEnv = UserBearerEnv & { tag: 'A' | 'B' };
    const seen: Record<string, 'A' | 'B'> = {};
    const { promise: gateA, resolve: releaseA } = Promise.withResolvers<void>();
    const patA = createPatString();
    const patB = createPatString();
    const hashA = await hashPat(patA);
    const hashB = await hashPat(patB);

    const gate = createUtsAuthGate<
      {
        readonly read: {
          readonly scopes: readonly [typeof READ];
          readonly tenant: 'personal';
          readonly allowPat: true;
        };
      },
      TaggedEnv
    >({
      resourceOriginOf: () => 'https://cloud-agent.kilosessions.ai',
      routes: { read: { scopes: [READ], tenant: 'personal', allowPat: true } },
      pat: {
        lookup: async (env, hash) => {
          seen[hash] = env.tag;
          if (hash === hashA) await gateA;
          return {
            status: 'found',
            record: {
              patId: `pat-${env.tag}`,
              subject: `user-${env.tag}`,
              audience: AUDIENCE,
              scope: READ,
              scopes: [READ],
              org: null,
              ssoOrg: null,
              expiresAt: Math.floor(Date.now() / 1000) + 3600,
            },
          };
        },
      },
      scopeRegistry: fixtureScopeRegistry({
        [READ]: { allowedClients: [FIXTURE_CLIENT], patEligible: true },
      }),
    });

    const pA = gate.decide(
      { authorization: `Bearer ${patA}`, clientAddress: '203.0.113.1' },
      'read',
      { environment: 'development', feed: fixtureA.feed, tag: 'A' },
      () => {}
    );
    const pB = gate.decide(
      { authorization: `Bearer ${patB}`, clientAddress: '203.0.113.2' },
      'read',
      { environment: 'development', feed: fixtureB.feed, tag: 'B' },
      () => {}
    );
    const resB = await pB;
    releaseA();
    const resA = await pA;

    expect(seen[hashA]).toBe('A');
    expect(seen[hashB]).toBe('B');
    expect(resA).toMatchObject({ kind: 'admitted', principal: { userId: 'user-A' } });
    expect(resB).toMatchObject({ kind: 'admitted', principal: { userId: 'user-B' } });
  });

  it('validates malformed lookup responses as 503 unavailable without negative-caching them', async () => {
    const fixture = await createUtsFixture();
    let calls = 0;
    const token = createPatString();
    const gate = createUtsAuthGate({
      resourceOriginOf: () => 'https://cloud-agent.kilosessions.ai',
      routes: { read: { scopes: [READ], tenant: 'personal', allowPat: true } },
      pat: {
        lookup: async () => {
          calls++;
          return { unexpected: 'garbage' };
        },
      },
      scopeRegistry: fixtureScopeRegistry({
        [READ]: { allowedClients: [FIXTURE_CLIENT], patEligible: true },
      }),
    });
    const env: UserBearerEnv = { environment: 'development', feed: fixture.feed };
    const result = await gate.decide(
      { authorization: `Bearer ${token}`, clientAddress: '203.0.113.9' },
      'read',
      env,
      () => {}
    );
    expect(result).toMatchObject({
      kind: 'refused',
      status: 503,
      reason: 'pat_lookup_unavailable',
    });
    expect(calls).toBe(1);
  });

  it('falls through to later eligible scopes on a multi-scope route and refreshes the feed once', async () => {
    const fixture = await createUtsFixture();
    const token = createPatString();
    const record: PatRecord = {
      patId: 'pat-multi',
      subject: 'user-1',
      audience: AUDIENCE,
      scope: READ,
      scopes: [READ, USE],
      org: null,
      ssoOrg: null,
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    };
    const tokenHash = await hashPat(token);
    const gate = createUtsAuthGate({
      resourceOriginOf: () => 'https://cloud-agent.kilosessions.ai',
      routes: {
        list: { scopes: [READ, USE], tenant: 'personal', allowPat: true, feed: 'refresh' },
      },
      pat: {
        lookup: async (_env, hash) =>
          hash === tokenHash ? { status: 'found', record } : { status: 'not_found' },
      },
      // READ is no longer PAT-eligible; USE remains PAT-eligible.
      scopeRegistry: fixtureScopeRegistry({
        [READ]: { allowedClients: [FIXTURE_CLIENT], patEligible: false },
        [USE]: { allowedClients: [FIXTURE_CLIENT], patEligible: true },
      }),
    });
    const env: UserBearerEnv = { environment: 'development', feed: fixture.feed };

    // Warm the isolate feed first so we can verify `feed: 'refresh'` runs only once on the 2-scope check.
    const first = await gate.decide(
      { authorization: `Bearer ${token}`, clientAddress: '203.0.113.5' },
      'list',
      env,
      () => {}
    );
    expect(first).toMatchObject({
      kind: 'admitted',
      credential: 'pat',
      principal: { userId: 'user-1', orgId: null, scope: USE },
    });

    const headCallsBefore = fixture.calls.head;
    const second = await gate.decide(
      { authorization: `Bearer ${token}`, clientAddress: '203.0.113.5' },
      'list',
      env,
      () => {}
    );
    expect(second).toMatchObject({
      kind: 'admitted',
      credential: 'pat',
      principal: { userId: 'user-1', orgId: null, scope: USE },
    });
    expect(fixture.calls.head - headCallsBefore).toBe(1);
  });

  it('refuses a PAT that expires while authorizeOrg is pending', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const nowSec = Math.floor(Date.now() / 1000);
      const fixture = await createUtsFixture();
      const token = createPatString();
      const tokenHash = await hashPat(token);
      const gate = createUtsAuthGate({
        resourceOriginOf: () => 'https://cloud-agent.kilosessions.ai',
        routes: { create: { scopes: [USE], tenant: 'org', allowPat: true } },
        pat: {
          lookup: async (_env, hash) =>
            hash === tokenHash
              ? {
                  status: 'found',
                  record: {
                    patId: 'pat-expiring',
                    subject: 'user-1',
                    audience: AUDIENCE,
                    scope: USE,
                    scopes: [USE],
                    org: ORG_A,
                    ssoOrg: 'org_workos_a',
                    expiresAt: nowSec + 5,
                  },
                }
              : { status: 'not_found' },
        },
        authorizeOrg: async () => {
          vi.setSystemTime(Date.now() + 6_000);
          return 'admitted';
        },
        scopeRegistry: fixtureScopeRegistry({
          [USE]: { allowedClients: [FIXTURE_CLIENT], patEligible: true },
        }),
      });
      const res = await gate.decide(
        { authorization: `Bearer ${token}`, clientAddress: '203.0.113.8' },
        'create',
        { environment: 'development', feed: fixture.feed },
        () => {}
      );
      expect(res).toMatchObject({ kind: 'refused', status: 401, reason: 'pat_expired' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('recognizes THIRD_PARTY_CLIENTS for HTTPS CIMD clients and rejects literal class-marker spoofing', async () => {
    const fixture = await createUtsFixture();
    const gate = createUtsAuthGate({
      resourceOriginOf: () => 'https://cloud-agent.kilosessions.ai',
      routes: { read: { scopes: [READ], tenant: 'personal' } },
      scopeRegistry: fixtureScopeRegistry({
        [READ]: {
          allowedClients: [FIXTURE_CLIENT, THIRD_PARTY_CLIENTS],
          thirdPartySafe: true,
        },
      }),
    });
    const env: UserBearerEnv = { environment: 'development', feed: fixture.feed };
    const decideWithClient = async (clientId: string) => {
      const jwt = await fixture.mint({
        sub: 'user-1',
        aud: AUDIENCE,
        scope: READ,
        client_id: clientId,
      });
      return gate.decide({ authorization: `Bearer ${jwt}` }, 'read', env, () => {});
    };
    expect(await decideWithClient('https://partner.example/oauth/client.json')).toMatchObject({
      kind: 'admitted',
      credential: 'access_token',
    });
    expect(
      await decideWithClient(
        'https://uts.kiloapps.io/oauth/dcr/00000000-0000-4000-8000-000000000001'
      )
    ).toMatchObject({ kind: 'admitted', credential: 'access_token' });
    for (const malformed of [
      'https://partner.example',
      'https://alice@partner.example/oauth/client.json',
      'https://partner.example:443/oauth/client.json',
      'https://partner.example/oauth/client.json?x=1',
      'https://partner.example/oauth/client.json#frag',
      'https://PARTNER.example/oauth/client.json',
    ]) {
      expect(await decideWithClient(malformed)).toMatchObject({
        kind: 'refused',
        status: 403,
        reason: 'client_not_allowed',
      });
    }
    const unsafeGate = createUtsAuthGate({
      resourceOriginOf: () => 'https://cloud-agent.kilosessions.ai',
      routes: { read: { scopes: [READ], tenant: 'personal' } },
      scopeRegistry: fixtureScopeRegistry({
        [READ]: { allowedClients: [FIXTURE_CLIENT, THIRD_PARTY_CLIENTS] },
      }),
    });
    const unsafeJwt = await fixture.mint({
      sub: 'user-1',
      aud: AUDIENCE,
      scope: READ,
      client_id: 'https://partner.example/oauth/client.json',
    });
    expect(
      await unsafeGate.decide({ authorization: `Bearer ${unsafeJwt}` }, 'read', env, () => {})
    ).toMatchObject({ kind: 'refused', status: 403, reason: 'client_not_allowed' });

    expect(await decideWithClient(THIRD_PARTY_CLIENTS)).toMatchObject({
      kind: 'refused',
      status: 403,
      reason: 'client_not_allowed',
    });
  });

  it('isolates PAT lookup caches across distinct lookup authorities sharing one feed and environment', async () => {
    const fixture = await createUtsFixture();
    type AuthEnv = UserBearerEnv & { authority: 'auth-a' | 'auth-b' };
    const token = createPatString();
    const tokenHash = await hashPat(token);

    const gate = createUtsAuthGate<
      {
        readonly read: {
          readonly scopes: readonly [typeof READ];
          readonly tenant: 'personal';
          readonly allowPat: true;
        };
      },
      AuthEnv
    >({
      resourceOriginOf: () => 'https://cloud-agent.kilosessions.ai',
      routes: { read: { scopes: [READ], tenant: 'personal', allowPat: true } },
      pat: {
        authorityKey: env => env.authority,
        lookup: async (env, hash) => {
          if (env.authority === 'auth-a' && hash === tokenHash) {
            return {
              status: 'found',
              record: {
                patId: 'pat-auth-a',
                subject: 'user-a',
                audience: AUDIENCE,
                scope: READ,
                scopes: [READ],
                org: null,
                ssoOrg: null,
                expiresAt: Math.floor(Date.now() / 1000) + 3600,
              },
            };
          }
          return { status: 'not_found' };
        },
      },
      scopeRegistry: fixtureScopeRegistry({
        [READ]: { allowedClients: [FIXTURE_CLIENT], patEligible: true },
      }),
    });

    const admittedA = await gate.decide(
      { authorization: `Bearer ${token}`, clientAddress: '203.0.113.20' },
      'read',
      { environment: 'development', feed: fixture.feed, authority: 'auth-a' },
      () => {}
    );
    expect(admittedA).toMatchObject({ kind: 'admitted', principal: { userId: 'user-a' } });

    // Same token, same feed, same environment, different lookup authority: must NOT read auth-a's cache.
    const refusedB = await gate.decide(
      { authorization: `Bearer ${token}`, clientAddress: '203.0.113.20' },
      'read',
      { environment: 'development', feed: fixture.feed, authority: 'auth-b' },
      () => {}
    );
    expect(refusedB).toMatchObject({ kind: 'refused', status: 401, reason: 'pat_not_found' });
  });
});
