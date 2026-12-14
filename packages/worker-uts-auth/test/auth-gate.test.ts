import { describe, expect, it } from 'vitest';
import { createPatString, hashPat, type PatRecord } from '@kilocode/verify';
import {
  createUtsAuthGate,
  type UserBearerEnv,
  type UtsAuthOrgDecision,
  type UtsAuthOrgProof,
} from '../src/index';
import { FIXTURE_CLIENT, createUtsFixture, fixtureScopeRegistry } from '../src/testing';

const AUDIENCE = 'cloud-agent-next';
const READ = `${AUDIENCE}:sandboxes.v1.read`;
const USE = `${AUDIENCE}:sandboxes.v1.use`;
const CONFIG = `${AUDIENCE}:sandboxes.v1.config`;
const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';
const LEGACY_TOKEN = `${btoa(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).replace(/=+$/, '')}.e30.c2ln`;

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
      [READ]: { allowedClients: [FIXTURE_CLIENT], patEligible: true },
      [USE]: { allowedClients: [FIXTURE_CLIENT], patEligible: true },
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
});
