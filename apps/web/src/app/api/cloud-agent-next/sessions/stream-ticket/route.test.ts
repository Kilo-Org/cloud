import { beforeAll, beforeEach, describe, expect, it } from '@jest/globals';
import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import { NextRequest } from 'next/server';
import {
  verifyOrgOwnsSessionV2ByCloudAgentId,
  verifyUserOwnsSessionV2ByCloudAgentId,
} from '@/lib/cloud-agent/session-ownership';
import { signStreamTicket } from '@/lib/cloud-agent/stream-ticket';
import { KILO_API_UTS_SCOPES } from '@kilocode/web-shared/lib/user/kilo-api-bearer';
import { createKiloApiUserVerifier } from '@kilocode/web-shared/lib/user/kilo-api-uts-transport';
import {
  UTS_FIXTURE_ISSUER,
  UTS_FIXTURE_RESOURCE,
  createUtsFixture,
  emptyRevocationList,
  type UtsFixture,
  type UtsFixtureFeed,
} from '@kilocode/web-shared/tests/helpers/uts-fixture.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { generateApiToken, TOKEN_EXPIRY } from '@/lib/auth/kilo-token-signing';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import type * as UserServerModule from '@kilocode/web-shared/lib/user/server';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { organization_sso_domains, organizations } from '@kilocode/db/schema';
import { eq } from 'drizzle-orm';
import { TRPCError } from '@trpc/server';
import { POST } from './route';

const mockVerifierState = jest.fn();
jest.mock('next/headers', () => ({
  headers: () => Promise.resolve(new Headers()),
  cookies: jest.fn(),
}));
jest.mock('next-auth', () => ({
  __esModule: true,
  ...jest.requireActual<Record<string, unknown>>('next-auth'),
  getServerSession: () => Promise.resolve(null),
}));
jest.mock('@kilocode/web-shared/lib/user/kilo-api-uts-transport', () => ({
  ...jest.requireActual<Record<string, unknown>>(
    '@kilocode/web-shared/lib/user/kilo-api-uts-transport'
  ),
  kiloApiUserVerifier: () => mockVerifierState(),
}));
jest.mock('@/lib/cloud-agent/session-ownership', () => ({
  verifyUserOwnsSessionV2ByCloudAgentId: jest.fn(),
  verifyOrgOwnsSessionV2ByCloudAgentId: jest.fn(),
}));
jest.mock('@/lib/cloud-agent/stream-ticket', () => ({ signStreamTicket: jest.fn() }));
jest.mock('@kilocode/web-shared/lib/user/server', () => {
  const actual = jest.requireActual<typeof UserServerModule>(
    '@kilocode/web-shared/lib/user/server'
  );
  return { ...actual, getUserFromAuth: jest.fn() };
});

const actualGetUserFromAuth = jest.requireActual<typeof UserServerModule>(
  '@kilocode/web-shared/lib/user/server'
).getUserFromAuth;
const mockedGetUserFromAuth = jest.mocked(getUserFromAuth);
const mockedVerifyUser = jest.mocked(verifyUserOwnsSessionV2ByCloudAgentId);
const mockedVerifyOrg = jest.mocked(verifyOrgOwnsSessionV2ByCloudAgentId);
const mockedSign = jest.mocked(signStreamTicket);

const cloudAgentSessionId = `agent_${randomUUID()}`;
const kiloSessionId = `ses_${randomUUID()}`;
const OWNED_SESSION = { kiloSessionId };

let fixture: UtsFixture;
let feed: UtsFixtureFeed;

beforeAll(async () => {
  fixture = await createUtsFixture(Object.values(KILO_API_UTS_SCOPES));
});

beforeEach(() => {
  feed = { list: emptyRevocationList(), available: true };
  mockVerifierState.mockReset();
  mockVerifierState.mockReturnValue({
    status: 'ready',
    verifier: createKiloApiUserVerifier(fixture.transport(feed)),
    issuer: UTS_FIXTURE_ISSUER,
    resource: UTS_FIXTURE_RESOURCE,
    prewarmFeedToken: () => {},
  });
  jest.mocked(verifyUserOwnsSessionV2ByCloudAgentId).mockReset();
  jest.mocked(verifyOrgOwnsSessionV2ByCloudAgentId).mockReset();
  jest.mocked(signStreamTicket).mockReset();
  mockedGetUserFromAuth.mockReset();
  mockedGetUserFromAuth.mockImplementation(actualGetUserFromAuth);
  mockedVerifyUser.mockResolvedValue(OWNED_SESSION);
  mockedVerifyOrg.mockResolvedValue(OWNED_SESSION);
  mockedSign.mockResolvedValue({ ticket: 'signed-ticket', expiresAt: 1_800_000_000 });
});

function browserSessionAuth(
  user: Awaited<ReturnType<typeof insertTestUser>>,
  provenance: { ssoSourceOrganizationId?: string; browserSessionSsoOrganization?: string } = {}
) {
  return {
    user,
    authFailedResponse: null,
    webSessionId: randomUUID(),
    ...provenance,
  } as never;
}

function ticketRequest(body: unknown, token: string | null): NextRequest {
  return new NextRequest('http://localhost:3000/api/cloud-agent-next/sessions/stream-ticket', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token === null ? {} : { authorization: `Bearer ${token}` }),
    },
    body: JSON.stringify(body),
  });
}

describe('POST /api/cloud-agent-next/sessions/stream-ticket', () => {
  it('rejects an organization-bound legacy bearer before looking up a personal session', async () => {
    const user = await insertTestUser();
    const organization = await createTestOrganization(`legacy-${randomUUID()}`, user.id, 0);
    const token = await generateApiToken(
      user,
      { organizationId: organization.id },
      { expiresIn: TOKEN_EXPIRY.thirtyDays }
    );

    const response = await POST(ticketRequest({ cloudAgentSessionId }, token));

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      error: 'Organization does not match the ticket target',
    });
    expect(mockedVerifyUser).not.toHaveBeenCalled();
    expect(mockedVerifyOrg).not.toHaveBeenCalled();
    expect(mockedSign).not.toHaveBeenCalled();
  });

  it('mints a personal ticket for a personal read token on the caller-owned session', async () => {
    const user = await insertTestUser();
    const token = await fixture.token({
      sub: user.id,
      scope: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
    });

    const response = await POST(ticketRequest({ cloudAgentSessionId }, token));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ticket: 'signed-ticket', expiresAt: 1_800_000_000 });
    expect(mockedVerifyUser).toHaveBeenCalledWith(expect.anything(), user.id, cloudAgentSessionId);
    expect(mockedSign).toHaveBeenCalledWith({
      userId: user.id,
      kiloSessionId,
      cloudAgentSessionId,
    });
  });

  it('preserves the verified mobile signing key on the compatibility ticket', async () => {
    const user = await insertTestUser();
    const sid = randomUUID();
    const token = await fixture.token({
      sub: user.id,
      sid,
      client_id: 'kilo-mobile',
      scope: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
    });
    const decoded = jwt.decode(token, { complete: true });
    if (!decoded?.header.kid) throw new Error('Missing fixture signing key');
    expect((await POST(ticketRequest({ cloudAgentSessionId }, token))).status).toBe(200);
    expect(mockedSign).toHaveBeenCalledWith(
      expect.objectContaining({ utsGrantId: sid, utsGrantKid: decoded.header.kid })
    );
  });

  it('lets the extension personal grant request an organization ticket after the ownership check', async () => {
    const user = await insertTestUser();
    const organization = await createTestOrganization(`uts-${randomUUID()}`, user.id, 0);
    const token = await fixture.token({
      sub: user.id,
      scope: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
    });

    const response = await POST(
      ticketRequest({ cloudAgentSessionId, organizationId: organization.id }, token)
    );

    expect(response.status).toBe(200);
    expect(mockedVerifyOrg).toHaveBeenCalledWith(
      expect.anything(),
      organization.id,
      user.id,
      cloudAgentSessionId
    );
    expect(mockedSign).toHaveBeenCalledWith({
      userId: user.id,
      kiloSessionId,
      cloudAgentSessionId,
      organizationId: organization.id,
    });
  });

  it('accepts a signed-organization token that matches the ticket target', async () => {
    const user = await insertTestUser();
    const organization = await createTestOrganization(`uts-${randomUUID()}`, user.id, 0);
    const token = await fixture.token({
      sub: user.id,
      org: organization.id,
      scope: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
    });

    const response = await POST(
      ticketRequest({ cloudAgentSessionId, organizationId: organization.id }, token)
    );

    expect(response.status).toBe(200);
    expect(mockedVerifyOrg).toHaveBeenCalledWith(
      expect.anything(),
      organization.id,
      user.id,
      cloudAgentSessionId
    );
  });

  it('refuses an SSO-required organization ticket signed through another organization after confirming membership', async () => {
    const user = await insertTestUser();
    const organization = await createTestOrganization(`sso-${randomUUID()}`, user.id, 0);
    await db.insert(organization_sso_domains).values({
      organization_id: organization.id,
      domain: `sso-${randomUUID()}.example.test`,
    });
    // Each organization carries its own WorkOS id: the column is unique.
    await db
      .update(organizations)
      .set({ external_org_id: `org_${randomUUID()}` })
      .where(eq(organizations.id, organization.id));
    const token = await fixture.token({
      sub: user.id,
      scope: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
      amr: ['sso'],
      sso_org: 'org_other',
    });

    const response = await POST(
      ticketRequest({ cloudAgentSessionId, organizationId: organization.id }, token)
    );

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      error: 'sso_required',
      message: 'This organization requires SSO sign-in',
    });
    expect(mockedVerifyOrg).toHaveBeenCalledWith(
      expect.anything(),
      organization.id,
      user.id,
      cloudAgentSessionId
    );
    expect(mockedSign).not.toHaveBeenCalled();
  });

  it('refuses an SSO-required organization ticket for a personal token without SSO after confirming membership', async () => {
    const user = await insertTestUser();
    const organization = await createTestOrganization(`sso-${randomUUID()}`, user.id, 0);
    await db.insert(organization_sso_domains).values({
      organization_id: organization.id,
      domain: `sso-${randomUUID()}.example.test`,
    });
    const token = await fixture.token({
      sub: user.id,
      scope: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
      amr: ['oauth'],
    });

    const response = await POST(
      ticketRequest({ cloudAgentSessionId, organizationId: organization.id }, token)
    );

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      error: 'sso_required',
      message: 'This organization requires SSO sign-in',
    });
    expect(mockedVerifyOrg).toHaveBeenCalledWith(
      expect.anything(),
      organization.id,
      user.id,
      cloudAgentSessionId
    );
    expect(mockedSign).not.toHaveBeenCalled();
  });

  it('refuses a non-member of an SSO-required organization with the ownership refusal, not the SSO policy', async () => {
    const user = await insertTestUser();
    const organization = await createTestOrganization(`sso-${randomUUID()}`, user.id, 0);
    await db.insert(organization_sso_domains).values({
      organization_id: organization.id,
      domain: `sso-${randomUUID()}.example.test`,
    });
    const token = await fixture.token({
      sub: user.id,
      scope: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
      amr: ['oauth'],
    });
    mockedVerifyOrg.mockResolvedValue(null);

    const response = await POST(
      ticketRequest({ cloudAgentSessionId, organizationId: organization.id }, token)
    );

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'Organization does not own this session' });
    expect(mockedVerifyOrg).toHaveBeenCalledWith(
      expect.anything(),
      organization.id,
      user.id,
      cloudAgentSessionId
    );
    expect(mockedSign).not.toHaveBeenCalled();
  });

  it('mints an SSO-required organization ticket for a session signed through it', async () => {
    const user = await insertTestUser();
    const organization = await createTestOrganization(`sso-${randomUUID()}`, user.id, 0);
    await db.insert(organization_sso_domains).values({
      organization_id: organization.id,
      domain: `sso-${randomUUID()}.example.test`,
    });
    const ssoOrganizationId = `org_${randomUUID()}`;
    await db
      .update(organizations)
      .set({ external_org_id: ssoOrganizationId })
      .where(eq(organizations.id, organization.id));
    const token = await fixture.token({
      sub: user.id,
      scope: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
      amr: ['sso'],
      sso_org: ssoOrganizationId,
    });

    const response = await POST(
      ticketRequest({ cloudAgentSessionId, organizationId: organization.id }, token)
    );

    expect(response.status).toBe(200);
    expect(mockedVerifyOrg).toHaveBeenCalledWith(
      expect.anything(),
      organization.id,
      user.id,
      cloudAgentSessionId
    );
  });

  it('keeps a personal SSO session minted before provenance was recorded working', async () => {
    const user = await insertTestUser();
    const organization = await createTestOrganization(`sso-${randomUUID()}`, user.id, 0);
    await db.insert(organization_sso_domains).values({
      organization_id: organization.id,
      domain: `sso-${randomUUID()}.example.test`,
    });
    await db
      .update(organizations)
      .set({ external_org_id: `org_${randomUUID()}` })
      .where(eq(organizations.id, organization.id));
    const token = await fixture.token({
      sub: user.id,
      scope: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
      amr: ['sso'],
    });

    const response = await POST(
      ticketRequest({ cloudAgentSessionId, organizationId: organization.id }, token)
    );

    expect(response.status).toBe(200);
  });

  it('refuses a legacy bearer token for an SSO-required organization after confirming membership', async () => {
    const user = await insertTestUser();
    const organization = await createTestOrganization(`sso-${randomUUID()}`, user.id, 0);
    await db.insert(organization_sso_domains).values({
      organization_id: organization.id,
      domain: `sso-${randomUUID()}.example.test`,
    });
    const token = await generateApiToken(
      user,
      { organizationId: organization.id },
      { expiresIn: TOKEN_EXPIRY.thirtyDays }
    );

    const response = await POST(
      ticketRequest({ cloudAgentSessionId, organizationId: organization.id }, token)
    );

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      error: 'sso_required',
      message: 'This organization requires SSO sign-in',
    });
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(mockedVerifyOrg).toHaveBeenCalledWith(
      expect.anything(),
      organization.id,
      user.id,
      cloudAgentSessionId
    );
    expect(mockedSign).not.toHaveBeenCalled();
  });

  it('admits a legacy bearer token for an organization that does not require SSO', async () => {
    const user = await insertTestUser();
    const organization = await createTestOrganization(`legacy-${randomUUID()}`, user.id, 0);
    const token = await generateApiToken(
      user,
      { organizationId: organization.id },
      { expiresIn: TOKEN_EXPIRY.thirtyDays }
    );

    const response = await POST(
      ticketRequest({ cloudAgentSessionId, organizationId: organization.id }, token)
    );

    expect(response.status).toBe(200);
    expect(mockedSign).toHaveBeenCalledWith({
      userId: user.id,
      kiloSessionId,
      cloudAgentSessionId,
      organizationId: organization.id,
    });
  });

  it('refuses a non-SSO browser session for an SSO-required organization after confirming membership', async () => {
    const user = await insertTestUser();
    const organization = await createTestOrganization(`sso-${randomUUID()}`, user.id, 0);
    await db.insert(organization_sso_domains).values({
      organization_id: organization.id,
      domain: `sso-${randomUUID()}.example.test`,
    });
    mockedGetUserFromAuth.mockResolvedValue(browserSessionAuth(user));

    const response = await POST(
      ticketRequest({ cloudAgentSessionId, organizationId: organization.id }, null)
    );

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      error: 'sso_required',
      message: 'This organization requires SSO sign-in',
    });
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(mockedVerifyOrg).toHaveBeenCalledWith(
      expect.anything(),
      organization.id,
      user.id,
      cloudAgentSessionId
    );
    expect(mockedSign).not.toHaveBeenCalled();
  });

  it('refuses a browser session signed through another organization for an SSO-required organization', async () => {
    const user = await insertTestUser();
    const organization = await createTestOrganization(`sso-${randomUUID()}`, user.id, 0);
    await db.insert(organization_sso_domains).values({
      organization_id: organization.id,
      domain: `sso-${randomUUID()}.example.test`,
    });
    await db
      .update(organizations)
      .set({ external_org_id: `org_${randomUUID()}` })
      .where(eq(organizations.id, organization.id));
    mockedGetUserFromAuth.mockResolvedValue(
      browserSessionAuth(user, { ssoSourceOrganizationId: 'org_other' })
    );

    const response = await POST(
      ticketRequest({ cloudAgentSessionId, organizationId: organization.id }, null)
    );

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      error: 'sso_required',
      message: 'This organization requires SSO sign-in',
    });
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(mockedSign).not.toHaveBeenCalled();
  });

  it('admits a browser session signed through the required organization', async () => {
    const user = await insertTestUser();
    const organization = await createTestOrganization(`sso-${randomUUID()}`, user.id, 0);
    await db.insert(organization_sso_domains).values({
      organization_id: organization.id,
      domain: `sso-${randomUUID()}.example.test`,
    });
    mockedGetUserFromAuth.mockResolvedValue(
      browserSessionAuth(user, { ssoSourceOrganizationId: organization.id })
    );

    const response = await POST(
      ticketRequest({ cloudAgentSessionId, organizationId: organization.id }, null)
    );

    expect(response.status).toBe(200);
    expect(mockedVerifyOrg).toHaveBeenCalledWith(
      expect.anything(),
      organization.id,
      user.id,
      cloudAgentSessionId
    );
    expect(mockedSign).toHaveBeenCalledWith({
      userId: user.id,
      kiloSessionId,
      cloudAgentSessionId,
      organizationId: organization.id,
    });
  });

  it('admits a browser session attesting the required WorkOS organization', async () => {
    const user = await insertTestUser();
    const organization = await createTestOrganization(`sso-${randomUUID()}`, user.id, 0);
    await db.insert(organization_sso_domains).values({
      organization_id: organization.id,
      domain: `sso-${randomUUID()}.example.test`,
    });
    const workosOrganizationId = `org_${randomUUID()}`;
    await db
      .update(organizations)
      .set({ external_org_id: workosOrganizationId })
      .where(eq(organizations.id, organization.id));
    mockedGetUserFromAuth.mockResolvedValue(
      browserSessionAuth(user, { browserSessionSsoOrganization: workosOrganizationId })
    );

    const response = await POST(
      ticketRequest({ cloudAgentSessionId, organizationId: organization.id }, null)
    );

    expect(response.status).toBe(200);
    expect(mockedSign).toHaveBeenCalledWith({
      userId: user.id,
      kiloSessionId,
      cloudAgentSessionId,
      organizationId: organization.id,
    });
  });

  it('refuses a signed organization that does not match the ticket target', async () => {
    const user = await insertTestUser();
    const organization = await createTestOrganization(`uts-${randomUUID()}`, user.id, 0);
    const token = await fixture.token({
      sub: user.id,
      org: organization.id,
      scope: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
    });

    const response = await POST(ticketRequest({ cloudAgentSessionId }, token));

    expect(response.status).toBe(403);
    expect(mockedVerifyUser).not.toHaveBeenCalled();
    expect(mockedSign).not.toHaveBeenCalled();
  });

  it('refuses a token without the read scope before ownership', async () => {
    const user = await insertTestUser();
    const token = await fixture.token({ sub: user.id, scope: KILO_API_UTS_SCOPES.profileRead });

    const response = await POST(ticketRequest({ cloudAgentSessionId }, token));

    expect(response.status).toBe(403);
    expect(mockedVerifyUser).not.toHaveBeenCalled();
    expect(mockedSign).not.toHaveBeenCalled();
  });

  it('refuses an owned-session miss with 403', async () => {
    const user = await insertTestUser();
    const token = await fixture.token({
      sub: user.id,
      scope: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
    });
    mockedVerifyUser.mockResolvedValue(null);

    const response = await POST(ticketRequest({ cloudAgentSessionId }, token));

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'Session not found or access denied' });
    expect(mockedSign).not.toHaveBeenCalled();
  });

  it('keeps the legacy caller path and response shape', async () => {
    const user = await insertTestUser();
    const token = await generateApiToken(user, undefined, { expiresIn: TOKEN_EXPIRY.thirtyDays });

    const response = await POST(ticketRequest({ cloudAgentSessionId }, token));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ticket: 'signed-ticket', expiresAt: 1_800_000_000 });
    expect(mockedVerifyUser).toHaveBeenCalledWith(expect.anything(), user.id, cloudAgentSessionId);
  });

  it('answers an unauthenticated invalid body with 401, not 400', async () => {
    const response = await POST(ticketRequest({ cloudAgentSessionId: '' }, null));

    expect(response.status).toBe(401);
    expect(mockedVerifyUser).not.toHaveBeenCalled();
  });

  it('answers an authenticated invalid body with 400 before the ownership lookup', async () => {
    const user = await insertTestUser();
    const token = await generateApiToken(user, undefined, { expiresIn: TOKEN_EXPIRY.thirtyDays });

    const response = await POST(ticketRequest({ cloudAgentSessionId: '' }, token));

    expect(response.status).toBe(400);
    expect(mockedVerifyUser).not.toHaveBeenCalled();
  });

  it('returns 503 for a retryable service-unavailable TRPCError', async () => {
    const user = await insertTestUser();
    const token = await generateApiToken(user, undefined, { expiresIn: TOKEN_EXPIRY.thirtyDays });
    mockedVerifyUser.mockRejectedValue(
      new TRPCError({ code: 'SERVICE_UNAVAILABLE', message: 'Ownership lookup unavailable' })
    );

    const response = await POST(ticketRequest({ cloudAgentSessionId }, token));

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'Ownership lookup unavailable' });
  });
});
