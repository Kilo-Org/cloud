const mockFindUserById = jest.fn();

jest.mock('@kilocode/web-shared/lib/user/find-user-by-id', () => ({
  findUserById: (...args: unknown[]) => mockFindUserById(...args),
}));
const mockOrgBotRows = jest.fn();
const mockOrgBotChain: {
  from: jest.Mock;
  innerJoin: jest.Mock;
  leftJoin: jest.Mock;
  where: jest.Mock;
  orderBy: jest.Mock;
  limit: jest.Mock;
} = {
  from: jest.fn(() => mockOrgBotChain),
  innerJoin: jest.fn(() => mockOrgBotChain),
  leftJoin: jest.fn(() => mockOrgBotChain),
  where: jest.fn(() => mockOrgBotChain),
  orderBy: jest.fn(() => ({ limit: jest.fn(async () => mockOrgBotRows()) })),
  limit: jest.fn(async () => mockOrgBotRows()),
};

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/drizzle'),
  readDb: { select: jest.fn(() => mockOrgBotChain) },
}));

jest.mock('@kilocode/web-shared/lib/user/domain-gates', () => ({
  isUserBlacklistedByDomain: jest.fn(async () => false),
}));

jest.mock('@kilocode/web-shared/lib/user/account-status', () => ({
  isBlockedAccount: jest.fn(() => false),
}));

jest.mock('@kilocode/worker-utils/organization-membership', () => ({
  hasEffectiveOrganizationAccess: jest.fn(async () => true),
}));

jest.mock('@kilocode/worker-utils/organization-sso', () => ({
  readOrganizationCredentialAccess: jest.fn(),
  findEffectiveOrganizationSsoStatus: jest.fn(),
}));

const mockVerifyGatewayUtsBearer = jest.fn();
jest.mock('./gateway-uts-verifier', () => ({
  verifyGatewayUtsBearer: (...args: unknown[]) => mockVerifyGatewayUtsBearer(...args),
}));

jest.mock('@kilocode/web-shared/lib/user/server', () => ({ getUserFromAuth: jest.fn() }));
jest.mock('next/server', () => ({ ...jest.requireActual('next/server'), after: jest.fn() }));

import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { after, NextResponse } from 'next/server';
import { setImmediate } from 'node:timers/promises';
import { interactiveSsoProof, patSsoProof } from '@kilocode/app-shared/organizations/sso-policy';
import {
  findEffectiveOrganizationSsoStatus,
  readOrganizationCredentialAccess,
} from '@kilocode/worker-utils/organization-sso';
import { ORGANIZATION_ID_HEADER } from '@kilocode/web-shared/lib/constants';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { resolveGatewayCaller } from '@kilocode/web-shared/lib/ai-gateway/gateway-admission';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { defineTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { STS_ISSUERS } from '@kilocode/sts-contracts';
import {
  GATEWAY_CI_BOTS,
  KILO_CI_BOT_PAYER_ORGANIZATION_ID,
  KILO_GATEWAY_AUDIENCE,
  KILO_GATEWAY_INFERENCE_SCOPE,
} from '@kilocode/uts-contracts';
import { createVerifier } from '@kilocode/verify';
import { utsEnvironmentTransportFor } from '@kilocode/web-shared/lib/user/uts-environment-transport';
import {
  UTS_FIXTURE_RESOURCE,
  createUtsFixture,
  emptyRevocationList,
} from '@kilocode/web-shared/tests/helpers/uts-fixture.helper';
import { verifyGatewayUtsAccess, type GatewayChatContext } from './gateway-uts-access';
import {
  getGatewayCatalogAuth,
  getGatewayUserFromAuth,
  resolveGatewayBearer,
  type GatewayBearer,
} from './gateway-bearer';

const ORG = '11111111-1111-4111-8111-111111111111';
const SUBJECT = 'gateway-sso-user';

const access = jest.mocked(readOrganizationCredentialAccess);

function organizationHeaders(organizationId = ORG): Headers {
  return new Headers({ [ORGANIZATION_ID_HEADER]: organizationId });
}

function interactiveBearer(amr: readonly string[] | undefined = undefined): GatewayBearer {
  return {
    kind: 'uts',
    subject: SUBJECT,
    boundOrganizationId: ORG,
    interactiveSso: { amr },
  };
}

beforeEach(() => {
  access.mockReset();
  mockOrgBotRows.mockReset();
  mockVerifyGatewayUtsBearer.mockReset();
  mockFindUserById.mockReset().mockResolvedValue({
    id: SUBJECT,
    google_user_email: 'gateway-sso@example.test',
    is_bot: false,
    blocked_at: null,
    blocked_reason: null,
  });
});

describe('gateway interactive organization SSO', () => {
  test('refuses an interactive token the organization policy does not admit', async () => {
    access.mockResolvedValue('sso_required');

    const auth = await getGatewayUserFromAuth(organizationHeaders(), interactiveBearer());

    expect(auth.user).toBeNull();
    expect(auth.authFailedResponse?.status).toBe(403);
    await expect(auth.authFailedResponse?.json()).resolves.toEqual({
      success: false,
      error: 'access_denied',
    });
    expect(access).toHaveBeenCalledWith(expect.anything(), {
      kiloUserId: SUBJECT,
      organizationId: ORG,
      proof: interactiveSsoProof({ amr: undefined, tokenOrganizationId: ORG }),
    });
  });

  test('refuses a non-member before the SSO policy decides', async () => {
    access.mockResolvedValue('not_member');

    const auth = await getGatewayUserFromAuth(organizationHeaders(), interactiveBearer(['sso']));

    expect(auth.user).toBeNull();
    expect(auth.authFailedResponse?.status).toBe(403);
    await expect(auth.authFailedResponse?.json()).resolves.toEqual({
      success: false,
      error: 'org_mismatch',
    });
  });

  test('admits an interactive token the organization policy admits', async () => {
    access.mockResolvedValue('admitted');

    const auth = await getGatewayUserFromAuth(organizationHeaders(), interactiveBearer(['sso']));

    expect(auth.user?.id).toBe(SUBJECT);
    expect(auth.authFailedResponse).toBeNull();
    expect(access).toHaveBeenCalledWith(expect.anything(), {
      kiloUserId: SUBJECT,
      organizationId: ORG,
      proof: interactiveSsoProof({ amr: ['sso'], tokenOrganizationId: ORG }),
    });
  });

  test('keeps a policy read failure retryable', async () => {
    access.mockRejectedValue(new Error('database unavailable'));

    const auth = await getGatewayUserFromAuth(organizationHeaders(), interactiveBearer());

    expect(auth.user).toBeNull();
    expect(auth.authFailedResponse?.status).toBe(503);
    await expect(auth.authFailedResponse?.json()).resolves.toEqual({
      success: false,
      error: 'temporarily_unavailable',
    });
  });

  test('admits a cloud-agent-next delegation for an SSO-required organization', async () => {
    // The shape `decideGatewayUtsAccess` returns for a renewable runtime delegation: it carries an
    // actor and no `amr`, so the bearer is not an interactive user token and never consults SSO.
    access.mockResolvedValue('sso_required');

    const auth = await getGatewayUserFromAuth(organizationHeaders(), {
      kind: 'uts',
      subject: SUBJECT,
      boundOrganizationId: ORG,
    });

    expect(auth.user?.id).toBe(SUBJECT);
    expect(auth.authFailedResponse).toBeNull();
    expect(access).not.toHaveBeenCalled();
  });
});

describe('legacy gateway organization header policy', () => {
  const legacyAuth = jest.mocked(getUserFromAuth);
  const ssoStatus = jest.mocked(findEffectiveOrganizationSsoStatus);
  const user = defineTestUser({ id: SUBJECT });
  const orgAuth = { user, authFailedResponse: null, organizationId: ORG };
  const personalAuth = { user, authFailedResponse: null };

  function legacyHeaders(organizationId?: string) {
    const token = 'legacy-token-fixture';
    const headers = new Headers({ authorization: `Bearer ${token}` });
    if (organizationId !== undefined) headers.set(ORGANIZATION_ID_HEADER, organizationId);
    return headers;
  }

  function setPolicy(value?: string) {
    jest.replaceProperty(process, 'env', { ...process.env });
    if (value === undefined) delete process.env.LEGACY_GATEWAY_ORG_HEADER_POLICY;
    else process.env.LEGACY_GATEWAY_ORG_HEADER_POLICY = value;
  }

  beforeEach(() => {
    legacyAuth.mockReset().mockResolvedValue(orgAuth);
    ssoStatus.mockReset().mockResolvedValue('required');
    jest.mocked(after).mockReset();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test.each([undefined, 'allow'])(
    'returns the caller without waiting for the observe-only SSO lookup (%s)',
    async policy => {
      setPolicy(policy);
      const log = jest.spyOn(console, 'info').mockImplementation(() => {});
      const lookup = Promise.withResolvers<'required'>();
      ssoStatus.mockReturnValue(lookup.promise);
      const headers = legacyHeaders(ORG);

      await expect(
        Promise.race([getGatewayUserFromAuth(headers), setImmediate('still waiting for SSO')])
      ).resolves.toBe(orgAuth);
      expect(legacyAuth).toHaveBeenCalledWith(expect.objectContaining({ requestHeaders: headers }));
      expect(ssoStatus).not.toHaveBeenCalled();
      expect(log).not.toHaveBeenCalled();
      const work = jest.mocked(after).mock.calls.at(-1)?.[0];
      if (typeof work !== 'function') throw new Error('Expected deferred SSO telemetry');
      const done = work();
      lookup.resolve('required');
      await done;
      expect(ssoStatus).toHaveBeenCalledWith(readDb, ORG);
      expect(log.mock.calls).toEqual([
        [
          JSON.stringify({
            event: 'legacy_gateway_org_header',
            policy: 'allow',
            ssoPolicy: 'required',
          }),
        ],
      ]);
    }
  );

  test.each(['required', 'misconfigured'] as const)(
    'reject_sso_orgs refuses a %s policy without falling back on a free model',
    async status => {
      setPolicy('reject_sso_orgs');
      ssoStatus.mockResolvedValue(status);
      const auth = await getGatewayUserFromAuth(legacyHeaders(ORG));
      const caller = resolveGatewayCaller(auth, { allowAnonymous: true, ipAddress: '127.0.0.1' });

      expect(auth.user).toBeNull();
      expect(caller.kind).toBe('rejected');
      if (caller.kind !== 'rejected') throw new Error('Expected the org request to be refused');
      expect(caller.response.status).toBe(403);
      expect(caller.response.headers.get('cache-control')).toBe('no-store');
      await expect(caller.response.json()).resolves.toEqual({
        success: false,
        error: 'access_denied',
        message: 'Sign in again using your organization’s SSO.',
      });
    }
  );

  test('reject_sso_orgs allows an organization that does not require SSO', async () => {
    setPolicy('reject_sso_orgs');
    ssoStatus.mockResolvedValue('not_required');

    await expect(getGatewayUserFromAuth(legacyHeaders(ORG))).resolves.toBe(orgAuth);
  });

  test('checks the signed payer if it takes precedence over the organization header', async () => {
    setPolicy('reject_sso_orgs');
    const headerOrg = '22222222-2222-4222-8222-222222222222';
    ssoStatus.mockImplementation(async (_db, org) => (org === ORG ? 'required' : 'not_required'));

    const auth = await getGatewayUserFromAuth(legacyHeaders(headerOrg));
    expect(auth.authFailedResponse?.status).toBe(403);
  });

  test('reject_all refuses a non-SSO org on inference and public catalogs', async () => {
    setPolicy('reject_all');
    ssoStatus.mockResolvedValue('not_required');
    for (const authenticate of [getGatewayUserFromAuth, getGatewayCatalogAuth]) {
      const auth = await authenticate(legacyHeaders(ORG));

      expect(auth?.user).toBeNull();
      expect(auth?.authFailedResponse?.status).toBe(403);
      await expect(auth?.authFailedResponse?.json()).resolves.toEqual({
        success: false,
        error: 'access_denied',
        message: 'Sign in again to use this organization.',
      });
    }
  });

  test.each(['allow', 'reject_all'])('%s keeps its decision when after throws', async policy => {
    setPolicy(policy);
    jest.mocked(after).mockImplementation(() => {
      throw new Error('after was called outside a request scope');
    });

    for (const authenticate of [getGatewayCatalogAuth, getGatewayUserFromAuth]) {
      const auth = await authenticate(legacyHeaders(ORG));
      if (policy === 'allow') {
        expect(auth).toBe(orgAuth);
      } else {
        expect(auth?.user).toBeNull();
        expect(auth?.authFailedResponse?.status).toBe(403);
        await expect(auth?.authFailedResponse?.json()).resolves.toMatchObject({
          error: 'access_denied',
        });
      }
    }
    expect(ssoStatus).not.toHaveBeenCalled();
  });

  test.each(['reject_sso_orgs', 'reject_all'])(
    '%s leaves personal requests alone',
    async policy => {
      setPolicy(policy);
      legacyAuth.mockResolvedValue(personalAuth);
      const log = jest.spyOn(console, 'info').mockImplementation(() => {});

      await expect(getGatewayUserFromAuth(legacyHeaders())).resolves.toBe(personalAuth);
      expect(ssoStatus).not.toHaveBeenCalled();
      expect(log).not.toHaveBeenCalled();
    }
  );

  test('reject_all preserves public access without a bearer even with an organization header', async () => {
    setPolicy('reject_all');
    legacyAuth.mockResolvedValue({
      user: null,
      authFailedResponse: NextResponse.json(
        { success: false, error: 'Unauthorized' },
        { status: 401 }
      ),
    });

    await expect(getGatewayCatalogAuth(organizationHeaders())).resolves.toBeNull();
    expect(ssoStatus).not.toHaveBeenCalled();
  });

  test('organizationOnly skips a personal legacy bearer lookup', async () => {
    legacyAuth.mockResolvedValue(personalAuth);

    await expect(
      getGatewayCatalogAuth(legacyHeaders(), undefined, { organizationOnly: true })
    ).resolves.toBeNull();
    expect(legacyAuth).not.toHaveBeenCalled();
  });

  test('organizationOnly still authenticates a UTS bearer', async () => {
    const auth = await getGatewayCatalogAuth(
      new Headers(),
      { kind: 'uts', subject: SUBJECT, boundOrganizationId: ORG },
      { organizationOnly: true }
    );

    expect(auth?.user?.id).toBe(SUBJECT);
    expect(auth?.authFailedResponse).toBeNull();
    expect(legacyAuth).not.toHaveBeenCalled();
  });

  test('organizationOnly skips a personal legacy JWT lookup', async () => {
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const payload = { kiloUserId: SUBJECT };
    const token = `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode(payload)}.signature`;
    const headers = new Headers({ authorization: `Bearer ${token}` });

    await expect(
      getGatewayCatalogAuth(headers, undefined, { organizationOnly: true })
    ).resolves.toBeNull();
    expect(legacyAuth).not.toHaveBeenCalled();
  });

  test('organizationOnly preserves full authentication for a legacy organization header', async () => {
    await expect(
      getGatewayCatalogAuth(legacyHeaders(ORG), undefined, { organizationOnly: true })
    ).resolves.toBe(orgAuth);
    expect(legacyAuth).toHaveBeenCalledWith(
      expect.objectContaining({ requestHeaders: expect.any(Headers) })
    );
  });

  test.each([
    ['organizationId', { organizationId: ORG }],
    ['cloudAgentAuthority', { cloudAgentAuthority: { ownerId: SUBJECT, organizationId: ORG } }],
  ])(
    'organizationOnly preserves full authentication for a signed %s claim',
    async (_claim, payload) => {
      const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
      const token = `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode(payload)}.signature`;
      const headers = new Headers({ authorization: `Bearer ${token}` });

      await expect(
        getGatewayCatalogAuth(headers, undefined, { organizationOnly: true })
      ).resolves.toBe(orgAuth);
      expect(legacyAuth).toHaveBeenCalledWith({
        adminOnly: false,
        expectedAudience: KILO_GATEWAY_AUDIENCE,
      });
    }
  );

  test('an unavailable policy preserves access in allow mode and is retryable during SSO enforcement', async () => {
    setPolicy('allow');
    ssoStatus.mockRejectedValue(new Error('policy database is unavailable'));
    await expect(getGatewayUserFromAuth(legacyHeaders(ORG))).resolves.toBe(orgAuth);

    process.env.LEGACY_GATEWAY_ORG_HEADER_POLICY = 'reject_sso_orgs';
    const auth = await getGatewayUserFromAuth(legacyHeaders(ORG));
    expect(auth.user).toBeNull();
    expect(auth.authFailedResponse?.status).toBe(503);
    expect(auth.authFailedResponse?.headers.get('retry-after')).toBe('60');
  });
});

describe('gateway payer pinning', () => {
  test('refuses an organization header on a personal runtime delegation', async () => {
    const auth = await getGatewayUserFromAuth(organizationHeaders(), {
      kind: 'uts',
      subject: SUBJECT,
      boundOrganizationId: null,
    });

    expect(auth.user).toBeNull();
    expect(auth.authFailedResponse?.status).toBe(403);
    await expect(auth.authFailedResponse?.json()).resolves.toEqual({
      success: false,
      error: 'org_mismatch',
    });
    expect(access).not.toHaveBeenCalled();
  });

  test('serves a personal runtime delegation without any organization header', async () => {
    const auth = await getGatewayUserFromAuth(new Headers(), {
      kind: 'uts',
      subject: SUBJECT,
      boundOrganizationId: null,
    });

    expect(auth.user?.id).toBe(SUBJECT);
    expect('organizationId' in auth ? auth.organizationId : undefined).toBeUndefined();
    expect(access).not.toHaveBeenCalled();
  });

  test('bills the signed organization without a header and keeps its SSO proof', async () => {
    access.mockResolvedValue('admitted');

    const auth = await getGatewayUserFromAuth(new Headers(), {
      kind: 'uts',
      subject: SUBJECT,
      boundOrganizationId: ORG,
      interactiveSso: { amr: ['sso'] },
    });

    expect(auth.user?.id).toBe(SUBJECT);
    expect(auth).toMatchObject({ organizationId: ORG });
    expect(access).toHaveBeenCalledWith(expect.anything(), {
      kiloUserId: SUBJECT,
      organizationId: ORG,
      proof: interactiveSsoProof({ amr: ['sso'], tokenOrganizationId: ORG }),
    });
  });

  test('admits a personal SSO session to a required organization', async () => {
    // A first-party client's own SSO sign-in proves the method the policy asks for: the token
    // binds no organization, so the organization it names decides from its live policy.
    access.mockImplementation(async (_db, params) =>
      params.proof.kind === 'interactive' && params.proof.amr?.includes('sso') === true
        ? 'admitted'
        : 'sso_required'
    );

    const auth = await getGatewayUserFromAuth(organizationHeaders(), {
      kind: 'uts',
      subject: SUBJECT,
      interactiveSso: { amr: ['sso'] },
    });

    expect(auth.user?.id).toBe(SUBJECT);
    expect(auth).toMatchObject({ organizationId: ORG });
    expect(access).toHaveBeenCalledWith(expect.anything(), {
      kiloUserId: SUBJECT,
      organizationId: ORG,
      proof: { kind: 'interactive', amr: ['sso'] },
    });
  });

  test('carries the token WorkOS provenance into the policy decision', async () => {
    access.mockImplementation(async (_db, params) =>
      params.proof.kind === 'interactive' && params.proof.workosOrganizationId === 'org_target'
        ? 'admitted'
        : 'sso_required'
    );

    const auth = await getGatewayUserFromAuth(organizationHeaders(), {
      kind: 'uts',
      subject: SUBJECT,
      interactiveSso: { amr: ['sso'], ssoOrganizationId: 'org_target' },
    });

    expect(auth.user?.id).toBe(SUBJECT);
    expect(access).toHaveBeenCalledWith(expect.anything(), {
      kiloUserId: SUBJECT,
      organizationId: ORG,
      proof: interactiveSsoProof({ amr: ['sso'], workosOrganizationId: 'org_target' }),
    });
  });

  test('refuses a token whose provenance names another WorkOS organization', async () => {
    access.mockImplementation(async (_db, params) =>
      params.proof.kind === 'interactive' && params.proof.workosOrganizationId === 'org_target'
        ? 'admitted'
        : 'sso_required'
    );

    const auth = await getGatewayUserFromAuth(organizationHeaders(), {
      kind: 'uts',
      subject: SUBJECT,
      interactiveSso: { amr: ['sso'], ssoOrganizationId: 'org_other' },
    });

    expect(auth.user).toBeNull();
    expect(auth.authFailedResponse?.status).toBe(403);
    expect(access).toHaveBeenCalledWith(expect.anything(), {
      kiloUserId: SUBJECT,
      organizationId: ORG,
      proof: interactiveSsoProof({ amr: ['sso'], workosOrganizationId: 'org_other' }),
    });
  });

  test('admits an organization-bound PAT with matching WorkOS SSO provenance', async () => {
    access.mockImplementation(async (_db, params) =>
      params.proof.kind === 'pat' &&
      params.proof.tokenOrganizationId === ORG &&
      params.proof.workosOrganizationId === 'org_target'
        ? 'admitted'
        : 'sso_required'
    );

    const auth = await getGatewayUserFromAuth(new Headers(), {
      kind: 'uts',
      subject: SUBJECT,
      boundOrganizationId: ORG,
      interactiveSso: {
        kind: 'pat',
        tokenOrganizationId: ORG,
        ssoOrganizationId: 'org_target',
      },
    });

    expect(auth.user?.id).toBe(SUBJECT);
    expect(auth).toMatchObject({ organizationId: ORG });
    expect(access).toHaveBeenCalledWith(expect.anything(), {
      kiloUserId: SUBJECT,
      organizationId: ORG,
      proof: patSsoProof({ tokenOrganizationId: ORG, workosOrganizationId: 'org_target' }),
    });
  });

  test('refuses an organization-bound PAT without SSO provenance for an SSO-required organization', async () => {
    access.mockResolvedValue('sso_required');
    const auth = await getGatewayUserFromAuth(organizationHeaders(), {
      kind: 'uts',
      subject: SUBJECT,
      boundOrganizationId: ORG,
      interactiveSso: {
        kind: 'pat',
        tokenOrganizationId: ORG,
        ssoOrganizationId: null,
      },
    });

    expect(auth.user).toBeNull();
    expect(auth.authFailedResponse?.status).toBe(403);
    await expect(auth.authFailedResponse?.json()).resolves.toEqual({
      success: false,
      error: 'access_denied',
    });
    expect(access).toHaveBeenCalledWith(expect.anything(), {
      kiloUserId: SUBJECT,
      organizationId: ORG,
      proof: patSsoProof({ tokenOrganizationId: ORG, workosOrganizationId: null }),
    });
  });

  test('refuses a personal PAT when an organization header is sent', async () => {
    const auth = await getGatewayUserFromAuth(organizationHeaders(), {
      kind: 'uts',
      subject: SUBJECT,
      boundOrganizationId: null,
      interactiveSso: {
        kind: 'pat',
        tokenOrganizationId: null,
        ssoOrganizationId: null,
      },
    });

    expect(auth.user).toBeNull();
    expect(auth.authFailedResponse?.status).toBe(403);
    await expect(auth.authFailedResponse?.json()).resolves.toEqual({
      success: false,
      error: 'org_mismatch',
    });
    expect(access).not.toHaveBeenCalled();
  });

  test('treats a blank organization header as naming no organization', async () => {
    const auth = await getGatewayUserFromAuth(new Headers({ [ORGANIZATION_ID_HEADER]: '   ' }), {
      kind: 'uts',
      subject: SUBJECT,
      boundOrganizationId: null,
    });

    expect(auth.user?.id).toBe(SUBJECT);
    expect('organizationId' in auth ? auth.organizationId : undefined).toBeUndefined();
    expect(access).not.toHaveBeenCalled();
  });

  test('requires an organization-bound runtime delegation to repeat its payer', async () => {
    const bearer: GatewayBearer = {
      kind: 'uts',
      subject: SUBJECT,
      boundOrganizationId: ORG,
      requireOrganizationHeader: true,
    };

    for (const headers of [new Headers(), organizationHeaders('   ')]) {
      const auth = await getGatewayUserFromAuth(headers, bearer);
      expect(auth.user).toBeNull();
      expect(auth.authFailedResponse?.status).toBe(403);
      await expect(auth.authFailedResponse?.json()).resolves.toEqual({
        success: false,
        error: 'org_mismatch',
      });
    }
    expect(access).not.toHaveBeenCalled();

    const admitted = await getGatewayUserFromAuth(organizationHeaders(), bearer);
    expect(admitted.user?.id).toBe(SUBJECT);
    expect(admitted).toMatchObject({ organizationId: ORG });
  });
});

describe('gateway organization bot payer', () => {
  test('refuses unbound legacy org bot keys now that all active keys are bound to service accounts', async () => {
    const auth = await getGatewayUserFromAuth(new Headers(), {
      kind: 'uts-org-bot',
      organizationId: ORG,
    });

    expect(auth.user).toBeNull();
    expect(auth.authFailedResponse?.status).toBe(401);
    await expect(auth.authFailedResponse?.json()).resolves.toEqual({
      success: false,
      error: 'invalid_token',
    });
    expect(mockFindUserById).not.toHaveBeenCalled();
  });
});

describe('gateway system-one route bearer policy', () => {
  async function createSignedBotBearer(
    subject: string,
    workload: string,
    lifetimeSeconds = 900
  ): Promise<string> {
    const config = utsEnvironmentTransportFor('development', STS_ISSUERS.development);
    expect(config.status).toBe('configured');
    if (config.status !== 'configured') {
      throw new Error('Expected configured development UTS transport');
    }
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
    mockVerifyGatewayUtsBearer.mockImplementation(
      async (authorization: unknown, _ip: unknown, chat?: GatewayChatContext) =>
        verifyGatewayUtsAccess(
          String(authorization),
          verifier,
          { waitUntil: promise => void promise.catch(() => {}) },
          chat
        )
    );
    const issuedAt = Math.floor(Date.now() / 1000);
    return fixture.token({
      sub: subject,
      aud: KILO_GATEWAY_AUDIENCE,
      scope: KILO_GATEWAY_INFERENCE_SCOPE,
      client_id: workload,
      req: workload,
      org: KILO_CI_BOT_PAYER_ORGANIZATION_ID,
      bot_user: true,
      iat: issuedAt,
      exp: issuedAt + lifetimeSeconds,
    });
  }

  test('admits KWF internal bot grants on system-one while refusing them without an inference route', async () => {
    const token = await createSignedBotBearer('bot-internal-kwf-publisher', 'kwf-publisher');
    const headers = new Headers({
      authorization: `Bearer ${token}`,
      [ORGANIZATION_ID_HEADER]: KILO_CI_BOT_PAYER_ORGANIZATION_ID,
    });

    const systemOne = await resolveGatewayBearer(headers, 'system-one');
    expect(systemOne).toEqual({
      kind: 'uts-internal-bot',
      subject: 'bot-internal-kwf-publisher',
      organizationId: KILO_CI_BOT_PAYER_ORGANIZATION_ID,
    });
    expect(mockVerifyGatewayUtsBearer).toHaveBeenLastCalledWith(
      `Bearer ${token}`,
      null,
      expect.objectContaining({
        allowInternalBot: true,
        allowBot: false,
        allowBotRuntime: false,
        allowCi: false,
        allowCiBot: false,
        allowBenchmarkBot: false,
        watch: false,
      })
    );

    const noRoute = await resolveGatewayBearer(headers);
    expect(noRoute).toMatchObject({
      kind: 'refused',
      auth: { authFailedResponse: expect.objectContaining({ status: 403 }) },
    });
  });

  test('keeps non-KWF CI bot grants refused on system-one', async () => {
    const ci = GATEWAY_CI_BOTS['ci-kilocode-docs-sync'];
    const token = await createSignedBotBearer(
      ci.accountId,
      'ci-kilocode-docs-sync',
      ci.lifetimeSeconds
    );
    const headers = new Headers({
      authorization: `Bearer ${token}`,
      [ORGANIZATION_ID_HEADER]: KILO_CI_BOT_PAYER_ORGANIZATION_ID,
    });

    const ciChat = await resolveGatewayBearer(headers, 'ci-chat');
    expect(ciChat).toEqual({
      kind: 'uts-ci-bot',
      subject: ci.accountId,
      organizationId: KILO_CI_BOT_PAYER_ORGANIZATION_ID,
    });

    const systemOne = await resolveGatewayBearer(headers, 'system-one');
    expect(systemOne).toMatchObject({
      kind: 'refused',
      auth: { authFailedResponse: expect.objectContaining({ status: 403 }) },
    });
  });

  test('runs bot-sa membership+status read in parallel with findUserById and refuses non-member or suspended service accounts', async () => {
    const botSaId = 'bot-sa-11111111-1111-4111-8111-111111111111';
    const bearerFixture: GatewayBearer = {
      kind: 'uts-org-bot',
      organizationId: ORG,
      botUserId: botSaId,
    };

    const userDeferred = Promise.withResolvers<Awaited<ReturnType<typeof defineTestUser>> | null>();
    mockFindUserById.mockImplementationOnce(() => userDeferred.promise);
    mockOrgBotRows.mockResolvedValueOnce([{ membershipId: 'mem-1', status: 'active' }]);
    jest.mocked(readDb.select).mockClear();

    const pendingAuth = getGatewayUserFromAuth(organizationHeaders(), bearerFixture);
    // The combined membership+status read must start before findUserById settles.
    expect(readDb.select).toHaveBeenCalledTimes(1);
    userDeferred.resolve(defineTestUser({ id: botSaId, is_bot: true }));
    const active = await pendingAuth;
    expect(active.authFailedResponse).toBeNull();
    expect(active.user?.id).toBe(botSaId);

    // Non-member -> 403 org_mismatch
    mockFindUserById.mockResolvedValueOnce(defineTestUser({ id: botSaId, is_bot: true }));
    mockOrgBotRows.mockResolvedValueOnce([{ membershipId: null, status: 'active' }]);
    const nonMember = await getGatewayUserFromAuth(organizationHeaders(), bearerFixture);
    expect(nonMember.authFailedResponse?.status).toBe(403);
    await expect(nonMember.authFailedResponse?.json()).resolves.toMatchObject({
      error: 'org_mismatch',
    });

    // Suspended -> 403 service_account_suspended
    mockFindUserById.mockResolvedValueOnce(defineTestUser({ id: botSaId, is_bot: true }));
    mockOrgBotRows.mockResolvedValueOnce([{ membershipId: 'mem-1', status: 'suspended' }]);
    const suspended = await getGatewayUserFromAuth(organizationHeaders(), bearerFixture);
    expect(suspended.authFailedResponse?.status).toBe(403);
    await expect(suspended.authFailedResponse?.json()).resolves.toMatchObject({
      error: 'access_denied',
    });
  });
});
