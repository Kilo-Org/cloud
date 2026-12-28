import { describe, expect, test } from '@jest/globals';
import { STS_ISSUERS } from '@kilocode/sts-contracts';
import {
  BOUNCER_WATCH_BOT,
  GATEWAY_CI_BOTS,
  KILO_GATEWAY_AUDIENCE,
  KILO_GATEWAY_INFERENCE_SCOPE,
  KILO_CI_BOT_PAYER_ORGANIZATION_ID,
} from '@kilocode/uts-contracts';
import { createVerifier } from '@kilocode/verify';
import {
  decideGatewayUtsAccess,
  verifyGatewayUtsAccess,
  type GatewayChatContext,
} from './gateway-uts-access';
import {
  UTS_FIXTURE_RESOURCE,
  createUtsFixture,
  emptyRevocationList,
} from '@kilocode/web-shared/tests/helpers/uts-fixture.helper';
import { utsEnvironmentTransportFor } from '@kilocode/web-shared/lib/user/uts-environment-transport';

/**
 * The Gateway verifier applies its own CI policy after UTS verification, so the shared verifier
 * must not bound a scope by the registry's client list. This builds the production configuration
 * with its real scope registry and a CI client the registry does not list.
 */
describe('the production Gateway UTS verifier configuration', () => {
  test('admits a CI client on inference that the registry client list omits', async () => {
    const config = utsEnvironmentTransportFor('development', STS_ISSUERS.development);
    expect(config.status).toBe('configured');
    if (config.status !== 'configured') return;

    const fixture = await createUtsFixture([]);
    const transport = fixture.transport({ list: emptyRevocationList(), available: true });
    const verifier = createVerifier({
      audience: KILO_GATEWAY_AUDIENCE,
      environment: 'development',
      resourceMetadataUrl: `${UTS_FIXTURE_RESOURCE}/.well-known/oauth-protected-resource`,
      uts: {
        issuer: transport.issuer,
        jwks: transport.jwks,
        revocation: transport.revocation,
        bootstrap: transport.bootstrap,
        scopeRegistry: config.transport.scopeRegistry,
      },
    });
    const token = await fixture.token({
      sub: crypto.randomUUID(),
      aud: KILO_GATEWAY_AUDIENCE,
      scope: KILO_GATEWAY_INFERENCE_SCOPE,
      client_id: 'ci-kilocode-docs-sync',
    });

    const result = await verifier.verify(
      `Bearer ${token}`,
      { issuer: 'uts', scope: KILO_GATEWAY_INFERENCE_SCOPE },
      { waitUntil: promise => void promise.catch(() => {}) }
    );

    expect(result.ok).toBe(true);
  });
});

test('isolates verified Gateway bot grants by workload, subject, route and payer', async () => {
  const fixture = await createUtsFixture([]);
  const verifier = createVerifier({
    audience: KILO_GATEWAY_AUDIENCE,
    environment: 'development',
    resourceMetadataUrl: `${UTS_FIXTURE_RESOURCE}/.well-known/oauth-protected-resource`,
    uts: {
      ...fixture.transport({ list: emptyRevocationList(), available: true }),
      scopeRegistry: (audience, scope) =>
        audience === KILO_GATEWAY_AUDIENCE && scope === KILO_GATEWAY_INFERENCE_SCOPE
          ? { requiresSession: false, patEligible: true }
          : null,
    },
  });
  const payer = BOUNCER_WATCH_BOT.organizationId;
  const route = { watch: true, requestedOrganizationId: null };
  const verify = async (claims: Record<string, unknown>, context?: GatewayChatContext) =>
    verifyGatewayUtsAccess(
      `Bearer ${await fixture.token({
        aud: KILO_GATEWAY_AUDIENCE,
        scope: KILO_GATEWAY_INFERENCE_SCOPE,
        sub: BOUNCER_WATCH_BOT.userId,
        client_id: BOUNCER_WATCH_BOT.workload,
        req: BOUNCER_WATCH_BOT.workload,
        org: payer,
        bot_user: true,
        ...claims,
      })}`,
      verifier,
      { waitUntil: promise => void promise.catch(() => {}) },
      context
    );

  // Retired legacy KWF bot grants are refused even on routes with allowInternalBot.
  expect(
    await verify(
      {
        sub: 'bot-internal-kwf-factory-control',
        client_id: 'kwf-drain',
        req: 'kwf-drain',
      },
      { allowInternalBot: true, requestedOrganizationId: null }
    )
  ).toEqual(expect.objectContaining({ kind: 'refused', status: 403, reason: 'non_user_grant' }));
  const ci = GATEWAY_CI_BOTS['ci-kilocode-docs-sync'];
  for (const org of [
    KILO_CI_BOT_PAYER_ORGANIZATION_ID,
    KILO_CI_BOT_PAYER_ORGANIZATION_ID.toUpperCase(),
  ]) {
    expect(
      await verify(
        {
          sub: ci.accountId,
          client_id: 'ci-kilocode-docs-sync',
          req: 'ci-kilocode-docs-sync',
          org,
        },
        { allowCiBot: true, requestedOrganizationId: org }
      )
    ).toEqual({
      kind: 'uts-ci-bot',
      subject: ci.accountId,
      organizationId: KILO_CI_BOT_PAYER_ORGANIZATION_ID,
    });
  }
  expect(await verify({ org: payer.toUpperCase() }, route)).toEqual({
    kind: 'uts-watch',
    subject: BOUNCER_WATCH_BOT.userId,
    organizationId: payer,
  });
  expect(
    await verify(
      {
        sub: 'bot-internal-benchmark',
        client_id: 'auto-routing-benchmark',
        req: 'auto-routing-benchmark',
      },
      { allowBenchmarkBot: true, requestedOrganizationId: payer }
    )
  ).toMatchObject({ kind: 'uts-benchmark' });

  expect(await verify({})).toMatchObject({ kind: 'refused', status: 403 });
  const wrongTenant = '10000000-0000-4000-8000-000000000022';
  expect(await verify({}, { ...route, requestedOrganizationId: wrongTenant })).toMatchObject({
    kind: 'refused',
    error: 'org_mismatch',
  });
  const iat = Math.floor(Date.now() / 1000);
  for (const override of [
    { org: wrongTenant },
    { sub: 'bot-internal-kwf-unlisted' },
    { sub: 'bot-internal-benchmark' },
    { req: 'other-workload' },
    { client_id: 'other-workload', req: 'other-workload' },
    { act: { sub: 'web' } },
    { sid: crypto.randomUUID() },
    { auth_time: iat },
    { amr: ['sso'] },
    { iat, exp: iat + 601 },
    { iat, exp: iat + 3601 },
  ]) {
    expect(await verify(override, route)).toMatchObject({ kind: 'refused', status: 403 });
  }
  expect(
    await verify(
      {
        sub: 'bot-internal-benchmark',
        client_id: 'auto-routing-benchmark',
        req: 'auto-routing-benchmark',
        iat,
        exp: iat + 601,
      },
      { allowBenchmarkBot: true, requestedOrganizationId: payer }
    )
  ).toMatchObject({ kind: 'refused', status: 403 });
  expect(
    await verify({ aud: 'kilo-api', scope: 'kilo-api:usage-analytics.self.read' }, route)
  ).toMatchObject({ kind: 'refused', status: 403, reason: 'audience' });
});

describe('the Gateway interactive token decision', () => {
  test('marks an interactive user token for the organization SSO check', async () => {
    const config = utsEnvironmentTransportFor('development', STS_ISSUERS.development);
    expect(config.status).toBe('configured');
    if (config.status !== 'configured') return;

    const subject = crypto.randomUUID();
    const fixture = await createUtsFixture([]);
    const transport = fixture.transport({ list: emptyRevocationList(), available: true });
    const verifier = createVerifier({
      audience: KILO_GATEWAY_AUDIENCE,
      environment: 'development',
      resourceMetadataUrl: `${UTS_FIXTURE_RESOURCE}/.well-known/oauth-protected-resource`,
      uts: {
        issuer: transport.issuer,
        jwks: transport.jwks,
        revocation: transport.revocation,
        bootstrap: transport.bootstrap,
        scopeRegistry: config.transport.scopeRegistry,
      },
    });
    const token = await fixture.token({
      sub: subject,
      aud: KILO_GATEWAY_AUDIENCE,
      scope: KILO_GATEWAY_INFERENCE_SCOPE,
      client_id: 'kilo-web',
      amr: ['sso'],
    });

    const result = await verifier.verify(
      `Bearer ${token}`,
      { issuer: 'uts', scope: KILO_GATEWAY_INFERENCE_SCOPE },
      { waitUntil: promise => void promise.catch(() => {}) }
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    await expect(decideGatewayUtsAccess(result, KILO_GATEWAY_INFERENCE_SCOPE)).resolves.toEqual({
      kind: 'uts',
      subject,
      interactiveSso: { amr: ['sso'] },
    });
  });

  test('carries the token WorkOS provenance into the SSO marker', async () => {
    const config = utsEnvironmentTransportFor('development', STS_ISSUERS.development);
    expect(config.status).toBe('configured');
    if (config.status !== 'configured') return;

    const subject = crypto.randomUUID();
    const fixture = await createUtsFixture([]);
    const transport = fixture.transport({ list: emptyRevocationList(), available: true });
    const verifier = createVerifier({
      audience: KILO_GATEWAY_AUDIENCE,
      environment: 'development',
      resourceMetadataUrl: `${UTS_FIXTURE_RESOURCE}/.well-known/oauth-protected-resource`,
      uts: {
        issuer: transport.issuer,
        jwks: transport.jwks,
        revocation: transport.revocation,
        bootstrap: transport.bootstrap,
        scopeRegistry: config.transport.scopeRegistry,
      },
    });
    const token = await fixture.token({
      sub: subject,
      aud: KILO_GATEWAY_AUDIENCE,
      scope: KILO_GATEWAY_INFERENCE_SCOPE,
      client_id: 'kilo-web',
      amr: ['sso'],
      sso_org: 'org_target',
    });

    const result = await verifier.verify(
      `Bearer ${token}`,
      { issuer: 'uts', scope: KILO_GATEWAY_INFERENCE_SCOPE },
      { waitUntil: promise => void promise.catch(() => {}) }
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    await expect(decideGatewayUtsAccess(result, KILO_GATEWAY_INFERENCE_SCOPE)).resolves.toEqual({
      kind: 'uts',
      subject,
      interactiveSso: { amr: ['sso'], ssoOrganizationId: 'org_target' },
    });
  });
});

describe('the Gateway runtime delegation decision', () => {
  async function decideGatewayToken(claims: Record<string, unknown>) {
    const config = utsEnvironmentTransportFor('development', STS_ISSUERS.development);
    expect(config.status).toBe('configured');
    if (config.status !== 'configured') return null;

    const fixture = await createUtsFixture([]);
    const transport = fixture.transport({ list: emptyRevocationList(), available: true });
    const verifier = createVerifier({
      audience: KILO_GATEWAY_AUDIENCE,
      environment: 'development',
      resourceMetadataUrl: `${UTS_FIXTURE_RESOURCE}/.well-known/oauth-protected-resource`,
      uts: {
        issuer: transport.issuer,
        jwks: transport.jwks,
        revocation: transport.revocation,
        bootstrap: transport.bootstrap,
        scopeRegistry: config.transport.scopeRegistry,
      },
    });
    const token = await fixture.token({
      aud: KILO_GATEWAY_AUDIENCE,
      scope: KILO_GATEWAY_INFERENCE_SCOPE,
      client_id: 'kilo-web',
      ...claims,
    });
    const result = await verifier.verify(
      `Bearer ${token}`,
      { issuer: 'uts', scope: KILO_GATEWAY_INFERENCE_SCOPE },
      { waitUntil: promise => void promise.catch(() => {}) }
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return null;
    return await decideGatewayUtsAccess(result, KILO_GATEWAY_INFERENCE_SCOPE);
  }

  test('omits the organization SSO check for a cloud-agent-next renewable delegation', async () => {
    const subject = crypto.randomUUID();
    const organization = '11111111-1111-4111-8111-111111111111';
    const decision = await decideGatewayToken({
      sub: subject,
      org: organization,
      act: { sub: 'cloud-agent-next' },
    });

    // The delegation bills its signed organization, but only when the request repeats it.
    expect(decision).toEqual({
      kind: 'uts',
      subject,
      boundOrganizationId: organization,
      requireOrganizationHeader: true,
      runtimeDelegated: true,
    });
  });

  test('pins a personal cloud-agent-next delegation to the personal payer', async () => {
    const subject = crypto.randomUUID();
    const decision = await decideGatewayToken({
      sub: subject,
      act: { sub: 'cloud-agent-next' },
    });

    expect(decision).toEqual({
      kind: 'uts',
      subject,
      boundOrganizationId: null,
      runtimeDelegated: true,
    });
  });

  test('admits the session-bound kilo-web organization inference token', async () => {
    const subject = crypto.randomUUID();
    const organization = '11111111-1111-4111-8111-111111111111';
    const decision = await decideGatewayToken({
      sub: subject,
      org: organization,
      sid: crypto.randomUUID(),
    });

    expect(decision).toEqual({
      kind: 'uts',
      subject,
      boundOrganizationId: organization,
      interactiveSso: { amr: undefined },
    });
  });

  test('admits a session-bound first-party CLI organization token', async () => {
    // Any first-party client that mints an org-bound inference grant is that organization's
    // credential, not just the web BFF.
    const subject = crypto.randomUUID();
    const organization = '11111111-1111-4111-8111-111111111111';
    const decision = await decideGatewayToken({
      sub: subject,
      client_id: 'kilo-cli',
      org: organization,
      sid: crypto.randomUUID(),
    });

    expect(decision).toEqual({
      kind: 'uts',
      subject,
      boundOrganizationId: organization,
      interactiveSso: { amr: undefined },
    });
  });

  test('still refuses an organization token that names no session', async () => {
    const decision = await decideGatewayToken({
      sub: crypto.randomUUID(),
      org: '11111111-1111-4111-8111-111111111111',
    });

    expect(decision).toEqual({
      kind: 'refused',
      status: 403,
      error: 'org_mismatch',
      reason: 'org_in_token',
    });
  });

  test('keeps the organization SSO check for an interactive token without amr', async () => {
    const subject = crypto.randomUUID();
    const decision = await decideGatewayToken({ sub: subject });

    expect(decision).toEqual({ kind: 'uts', subject, interactiveSso: { amr: undefined } });
  });
});

describe('the Gateway org bot key decision', () => {
  const ORG = '11111111-1111-4111-8111-111111111111';
  const OTHER = '22222222-2222-4222-8222-222222222222';
  const botKeyResult = {
    ok: true,
    credential: 'bot_key',
    issuerKind: 'uts',
    botKey: {
      botKeyId: '33333333-3333-4333-8333-333333333333',
      org: ORG,
      audience: KILO_GATEWAY_AUDIENCE,
      scope: KILO_GATEWAY_INFERENCE_SCOPE,
      validUntil: 2_000_000_000,
    },
    caller: { kind: 'bot_key', botKeyId: '33333333-3333-4333-8333-333333333333', org: ORG },
  } as const;
  const chat = (requestedOrganizationId: string | null): GatewayChatContext => ({
    requestedOrganizationId,
  });

  test('bills the key organization when the request names none', async () => {
    expect(await decideGatewayUtsAccess(botKeyResult, KILO_GATEWAY_INFERENCE_SCOPE)).toEqual({
      kind: 'uts-org-bot',
      organizationId: ORG,
    });
  });

  test('admits the request that names the key organization in another case spelling', async () => {
    expect(
      await decideGatewayUtsAccess(
        botKeyResult,
        KILO_GATEWAY_INFERENCE_SCOPE,
        chat(ORG.toUpperCase())
      )
    ).toEqual({ kind: 'uts-org-bot', organizationId: ORG });
  });

  test('refuses a request that names another organization', async () => {
    expect(
      await decideGatewayUtsAccess(botKeyResult, KILO_GATEWAY_INFERENCE_SCOPE, chat(OTHER))
    ).toMatchObject({ kind: 'refused', status: 403, error: 'org_mismatch' });
  });

  test('refuses a bot key that carries any other scope', async () => {
    expect(
      await decideGatewayUtsAccess(botKeyResult, 'kilo-gateway:slack.inference')
    ).toMatchObject({
      kind: 'refused',
      status: 403,
      error: 'insufficient_scope',
    });
  });

  test.each([
    ['kwf-e2e-runner', 'bot-internal-kwf-scanner'],
    ['kwf-scanner', 'bot-internal-kwf-scanner'],
    ['kwf-fixer', 'bot-internal-kwf-fixer'],
    ['kwf-publisher', 'bot-internal-kwf-publisher'],
  ] as const)(
    'admits %s as a UTS internal bot only on routes allowing internal bots',
    async (workload, subject) => {
      const config = utsEnvironmentTransportFor('development', STS_ISSUERS.development);
      expect(config.status).toBe('configured');
      if (config.status !== 'configured') return;

      const fixture = await createUtsFixture([]);
      const transport = fixture.transport({ list: emptyRevocationList(), available: true });
      const verifier = createVerifier({
        audience: KILO_GATEWAY_AUDIENCE,
        environment: 'development',
        resourceMetadataUrl: `${UTS_FIXTURE_RESOURCE}/.well-known/oauth-protected-resource`,
        uts: {
          issuer: transport.issuer,
          jwks: transport.jwks,
          revocation: transport.revocation,
          bootstrap: transport.bootstrap,
          scopeRegistry: config.transport.scopeRegistry,
        },
      });
      const issuedAt = Math.floor(Date.now() / 1000);
      const token = await fixture.token({
        sub: subject,
        aud: KILO_GATEWAY_AUDIENCE,
        scope: KILO_GATEWAY_INFERENCE_SCOPE,
        client_id: workload,
        req: workload,
        org: KILO_CI_BOT_PAYER_ORGANIZATION_ID,
        bot_user: true,
        iat: issuedAt,
        exp: issuedAt + 900,
      });
      const result = await verifier.verify(
        `Bearer ${token}`,
        { issuer: 'uts', scope: KILO_GATEWAY_INFERENCE_SCOPE },
        { waitUntil: promise => void promise.catch(() => {}) }
      );
      expect(result.ok).toBe(true);
      if (!result.ok) return;

      await expect(
        decideGatewayUtsAccess(result, KILO_GATEWAY_INFERENCE_SCOPE, {
          requestedOrganizationId: KILO_CI_BOT_PAYER_ORGANIZATION_ID,
          allowInternalBot: true,
        })
      ).resolves.toEqual({
        kind: 'uts-internal-bot',
        subject,
        organizationId: KILO_CI_BOT_PAYER_ORGANIZATION_ID,
      });
      await expect(
        decideGatewayUtsAccess(result, KILO_GATEWAY_INFERENCE_SCOPE, {
          requestedOrganizationId: KILO_CI_BOT_PAYER_ORGANIZATION_ID,
          allowInternalBot: false,
        })
      ).resolves.toMatchObject({
        kind: 'refused',
        status: 403,
        reason: 'non_user_grant',
      });
    }
  );

  test('passes a refused verification through unchanged', async () => {
    expect(
      await decideGatewayUtsAccess(
        {
          ok: false,
          status: 401,
          error: 'invalid_token',
          reason: 'bot_key_revoked',
          headers: {},
          body: { error: 'invalid_token' },
        },
        KILO_GATEWAY_INFERENCE_SCOPE
      )
    ).toMatchObject({ kind: 'refused', status: 401, error: 'invalid_token' });
  });
});

describe('the Gateway PAT decision', () => {
  const ORG = '11111111-1111-4111-8111-111111111111';
  const SUBJECT = 'pat-user-subject';

  test('binds an organization PAT to its payer and forwards its WorkOS SSO provenance', async () => {
    const result = {
      ok: true as const,
      credential: 'pat' as const,
      issuerKind: 'uts' as const,
      pat: {
        patId: '33333333-3333-4333-8333-333333333333',
        subject: SUBJECT,
        audience: KILO_GATEWAY_AUDIENCE,
        scope: KILO_GATEWAY_INFERENCE_SCOPE,
        scopes: [KILO_GATEWAY_INFERENCE_SCOPE],
        org: ORG,
        ssoOrg: 'org_workos_acme',
        expiresAt: 2_000_000_000,
      },
      caller: {
        kind: 'pat' as const,
        patId: '33333333-3333-4333-8333-333333333333',
        subject: SUBJECT,
        org: ORG,
        scopes: [KILO_GATEWAY_INFERENCE_SCOPE],
        ssoOrg: 'org_workos_acme',
      },
    };

    await expect(decideGatewayUtsAccess(result, KILO_GATEWAY_INFERENCE_SCOPE)).resolves.toEqual({
      kind: 'uts',
      subject: SUBJECT,
      boundOrganizationId: ORG,
      interactiveSso: {
        kind: 'pat',
        tokenOrganizationId: ORG,
        ssoOrganizationId: 'org_workos_acme',
      },
    });
  });

  test('pins a personal PAT to personal context (boundOrganizationId: null)', async () => {
    const result = {
      ok: true as const,
      credential: 'pat' as const,
      issuerKind: 'uts' as const,
      pat: {
        patId: '44444444-4444-4444-8444-444444444444',
        subject: SUBJECT,
        audience: KILO_GATEWAY_AUDIENCE,
        scope: KILO_GATEWAY_INFERENCE_SCOPE,
        scopes: [KILO_GATEWAY_INFERENCE_SCOPE],
        org: null,
        ssoOrg: null,
        expiresAt: 2_000_000_000,
      },
      caller: {
        kind: 'pat' as const,
        patId: '44444444-4444-4444-8444-444444444444',
        subject: SUBJECT,
        org: null,
        scopes: [KILO_GATEWAY_INFERENCE_SCOPE],
        ssoOrg: null,
      },
    };

    await expect(decideGatewayUtsAccess(result, KILO_GATEWAY_INFERENCE_SCOPE)).resolves.toEqual({
      kind: 'uts',
      subject: SUBJECT,
      boundOrganizationId: null,
      interactiveSso: {
        kind: 'pat',
        tokenOrganizationId: null,
        ssoOrganizationId: null,
      },
    });
  });
});
