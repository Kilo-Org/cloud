import { randomUUID } from 'node:crypto';
import { computeDatabaseUrl } from '@kilocode/db';
import { Client, db } from '@kilocode/web-shared/lib/drizzle';
import {
  kilocode_users,
  organization_memberships,
  organizations,
  platform_bot_grants,
  platform_integrations,
  uts_web_authority_outbox,
  uts_web_authority_versions,
} from '@kilocode/db/schema';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import {
  existingBrowserSessionSetup,
  type BrowserSessionSetup,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import type * as BrowserSessionModule from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { browserSessionPepperBinding } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import {
  readBrowserAuthority,
  type BrowserAuthority,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import type * as WebBrowserAuthorityModule from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import type { KiloWebClient } from '@kilocode/web-shared/lib/uts-bff/kilo-web-client';
import { STS_ISSUERS } from '@kilocode/sts-contracts';
import { stsServiceTokenFrom } from '@kilocode/web-shared/lib/sts-service-tokens';
import { webStsDeployment } from '@/lib/internal-api-auth';
import {
  enrollBotGrant,
  flushPendingBotGrantRevocations,
  lookupBotGrant,
  retireInstallationBotGrants,
  revokeBotGrant,
  validateBotGrant,
  validateBotGrantPayer,
} from './bot-grants';

jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => ({
  ...jest.requireActual<typeof BrowserSessionModule>(
    '@kilocode/web-shared/lib/uts-bff/browser-session'
  ),
  existingBrowserSessionSetup: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/uts-bff/web-browser-authority', () => ({
  ...jest.requireActual<typeof WebBrowserAuthorityModule>(
    '@kilocode/web-shared/lib/uts-bff/web-browser-authority'
  ),
  readBrowserAuthority: jest.fn(),
}));

jest.mock('@/lib/internal-api-auth', () => ({ webStsDeployment: jest.fn() }));
jest.mock('@kilocode/web-shared/lib/sts-service-tokens', () => ({
  stsServiceTokenFrom: jest.fn(),
}));

const organizationId = randomUUID();
const owner = `oauth/${randomUUID()}`;
const member = `oauth/${randomUUID()}`;
const integrationId = randomUUID();
const ownerGrant = randomUUID();
const memberGrant = randomUUID();
const providerInstallation = randomUUID();
const installation = { platform: 'slack' as const, integrationId, organizationId };
const ownerProof = { ...installation, subject: owner, grantId: ownerGrant };
const memberProof = { ...installation, subject: member, grantId: memberGrant };
const sessionHandle = 'h'.repeat(43);
const sessionPepper = 'bot-grant-session-pepper';
const sessionCredential = `${sessionHandle}.${browserSessionPepperBinding(sessionPepper)}`;
const mockCreateWorkflowGrant = jest.fn<
  ReturnType<KiloWebClient['createWorkflowGrant']>,
  Parameters<KiloWebClient['createWorkflowGrant']>
>();
const enrollRequest = new Request('https://example.test/api/chat/link-account', {
  headers: { cookie: 'kilo-web-authority=test' },
});

function authorizeBrowserSession(userId: string) {
  jest.mocked(readBrowserAuthority).mockResolvedValue({
    kind: 'current',
    authority: { family: 'uts', user_id: userId } as BrowserAuthority,
    credential: sessionCredential,
  });
}

function browserSessionSetup(): BrowserSessionSetup {
  return {
    environment: 'development',
    issuer: 'https://example.test',
    redirectUri: 'https://example.test/api/auth/uts/callback',
    appOrigin: 'https://example.test',
    cookies: { session: 'kilo-web-session', transaction: 'kilo-web-tx' },
    client: { createWorkflowGrant: mockCreateWorkflowGrant } as unknown as KiloWebClient,
  };
}

function mockRevokeFetch(resolve: (grantId: string) => number | Promise<number>) {
  return jest.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
    const { grant_id: grantId } = JSON.parse(String(init?.body)) as { grant_id: string };
    return new Response(null, { status: await resolve(grantId) });
  });
}

beforeEach(async () => {
  mockCreateWorkflowGrant.mockReset();
  mockCreateWorkflowGrant.mockResolvedValue({ kind: 'ok', value: randomUUID() });
  jest.mocked(existingBrowserSessionSetup).mockReturnValue(browserSessionSetup());
  jest.mocked(readBrowserAuthority).mockReset();
  jest.mocked(webStsDeployment).mockResolvedValue({
    environment: 'development',
    issuer: STS_ISSUERS.development,
    origin: 'https://example.test',
  });
  jest.mocked(stsServiceTokenFrom).mockReset();
  jest.mocked(stsServiceTokenFrom).mockResolvedValue('fixture-service-token');
  await db.insert(kilocode_users).values(
    [owner, member].map(id => ({
      id,
      google_user_email: `${id}@example.test`,
      google_user_name: 'Bot Grant User',
      google_user_image_url: '',
      stripe_customer_id: `test-${id}`,
      web_session_pepper: sessionPepper,
    }))
  );
  await db.insert(organizations).values({ id: organizationId, name: 'Bot Grant Org' });
  await db.insert(organization_memberships).values([
    { organization_id: organizationId, kilo_user_id: owner, role: 'owner' },
    { organization_id: organizationId, kilo_user_id: member, role: 'member' },
  ]);
  await db.insert(platform_integrations).values({
    id: integrationId,
    owned_by_organization_id: organizationId,
    platform: 'slack',
    integration_type: 'oauth',
    platform_installation_id: providerInstallation,
    integration_status: 'active',
  });
  await db.insert(platform_bot_grants).values(
    [
      { grant_id: ownerGrant, provider_account_id: 'actor-owner', kilo_user_id: owner },
      { grant_id: memberGrant, provider_account_id: 'actor-member', kilo_user_id: member },
    ].map(row => ({
      ...row,
      environment: 'development',
      platform: 'slack',
      platform_integration_id: integrationId,
      provider_installation_id: providerInstallation,
      organization_id: organizationId,
    }))
  );
});

afterEach(async () => {
  jest.restoreAllMocks();
  await db
    .delete(platform_bot_grants)
    .where(eq(platform_bot_grants.platform_integration_id, integrationId));
  await db.delete(platform_integrations).where(eq(platform_integrations.id, integrationId));
  await db
    .delete(organization_memberships)
    .where(eq(organization_memberships.organization_id, organizationId));
  await db.delete(organizations).where(eq(organizations.id, organizationId));
  await db.delete(kilocode_users).where(inArray(kilocode_users.id, [owner, member]));
});

it('confines each linked actor to its own grant, subject, installation, and tenant', async () => {
  await expect(
    lookupBotGrant({ ...installation, subject: owner, providerAccountId: 'actor-owner' })
  ).resolves.toBe(ownerGrant);
  await expect(
    lookupBotGrant({ ...installation, subject: member, providerAccountId: 'actor-member' })
  ).resolves.toBe(memberGrant);
  await expect(
    lookupBotGrant({ ...installation, subject: owner, providerAccountId: 'actor-member' })
  ).resolves.toBeNull();
  await expect(validateBotGrant(ownerProof)).resolves.toBe(true);
  await expect(validateBotGrant(memberProof)).resolves.toBe(true);
  for (const proof of [
    { ...ownerProof, subject: member },
    { ...ownerProof, grantId: memberGrant },
    { ...ownerProof, integrationId: randomUUID() },
    { ...ownerProof, organizationId: randomUUID() },
    { ...ownerProof, organizationId: null },
    { ...ownerProof, platform: 'github' as const },
  ])
    await expect(validateBotGrant(proof)).resolves.toBe(false);
});

it('returns the joined payer for a live grant and rejects the same mismatches', async () => {
  const payer = await validateBotGrantPayer(memberProof);
  expect(payer?.id).toBe(member);
  expect(payer?.google_user_email).toBe(`${member}@example.test`);
  await expect(validateBotGrantPayer({ ...memberProof, subject: owner })).resolves.toBeNull();
  await expect(
    validateBotGrantPayer({ ...memberProof, grantId: randomUUID() })
  ).resolves.toBeNull();

  await db
    .update(kilocode_users)
    .set({ blocked_at: new Date().toISOString() })
    .where(eq(kilocode_users.id, member));
  try {
    await expect(validateBotGrantPayer(memberProof)).resolves.toBeNull();
  } finally {
    await db.update(kilocode_users).set({ blocked_at: null }).where(eq(kilocode_users.id, member));
  }
});

it('keeps user and installation rows unlocked while creating the workflow grant', async () => {
  authorizeBrowserSession(owner);
  const blocker = new Client({ connectionString: computeDatabaseUrl() });
  await blocker.connect();
  const grantId = randomUUID();
  let probeError: unknown;
  mockCreateWorkflowGrant.mockImplementation(async () => {
    try {
      await blocker.query('SELECT 1 FROM kilocode_users WHERE id = $1 FOR UPDATE NOWAIT', [owner]);
      await blocker.query('SELECT 1 FROM platform_integrations WHERE id = $1 FOR UPDATE NOWAIT', [
        integrationId,
      ]);
    } catch (error) {
      probeError = error;
    }
    return { kind: 'ok', value: grantId };
  });
  try {
    await expect(
      enrollBotGrant(enrollRequest, {
        ...installation,
        subject: owner,
        providerInstallationId: providerInstallation,
        providerAccountId: 'actor-owner',
      })
    ).resolves.toBe('linked');
  } finally {
    await blocker.end().catch(() => undefined);
  }

  expect(probeError).toBeUndefined();
  const rows = await db
    .select({
      grant_id: platform_bot_grants.grant_id,
      kilo_user_id: platform_bot_grants.kilo_user_id,
      revoked_at: platform_bot_grants.revoked_at,
    })
    .from(platform_bot_grants)
    .where(eq(platform_bot_grants.platform_integration_id, integrationId));
  expect(rows.find(row => row.grant_id === ownerGrant)?.revoked_at).not.toBeNull();
  expect(rows.find(row => row.grant_id === grantId)).toMatchObject({
    kilo_user_id: owner,
    revoked_at: null,
  });
});

it('denies and records a revoked tombstone when the actor is claimed during the workflow grant request', async () => {
  authorizeBrowserSession(owner);
  const grantId = randomUUID();
  const concurrentGrantId = randomUUID();
  mockCreateWorkflowGrant.mockImplementation(async () => {
    await db.transaction(async tx => {
      await tx
        .update(platform_bot_grants)
        .set({ revoked_at: sql`now()` })
        .where(
          and(eq(platform_bot_grants.grant_id, ownerGrant), isNull(platform_bot_grants.revoked_at))
        );
      await tx.insert(platform_bot_grants).values({
        grant_id: concurrentGrantId,
        environment: 'development',
        platform: 'slack',
        platform_integration_id: integrationId,
        provider_installation_id: providerInstallation,
        provider_account_id: 'actor-owner',
        kilo_user_id: member,
        organization_id: organizationId,
      });
    });
    return { kind: 'ok', value: grantId };
  });

  await expect(
    enrollBotGrant(enrollRequest, {
      ...installation,
      subject: owner,
      providerInstallationId: providerInstallation,
      providerAccountId: 'actor-owner',
    })
  ).resolves.toBe('denied');

  const [tombstone] = await db
    .select()
    .from(platform_bot_grants)
    .where(eq(platform_bot_grants.grant_id, grantId));
  expect(tombstone).toMatchObject({
    environment: 'development',
    platform: 'slack',
    platform_integration_id: integrationId,
    provider_installation_id: providerInstallation,
    provider_account_id: 'actor-owner',
    kilo_user_id: null,
    organization_id: organizationId,
  });
  expect(tombstone?.revoked_at).not.toBeNull();
  const [active] = await db
    .select({ grant_id: platform_bot_grants.grant_id, revoked_at: platform_bot_grants.revoked_at })
    .from(platform_bot_grants)
    .where(
      and(
        eq(platform_bot_grants.platform_integration_id, integrationId),
        eq(platform_bot_grants.provider_account_id, 'actor-owner'),
        isNull(platform_bot_grants.revoked_at)
      )
    );
  expect(active).toEqual({ grant_id: concurrentGrantId, revoked_at: null });
});

it('denies ineligible preflight checks before requesting a workflow grant', async () => {
  authorizeBrowserSession(owner);

  await expect(
    enrollBotGrant(enrollRequest, {
      ...installation,
      subject: owner,
      providerInstallationId: providerInstallation,
      providerAccountId: 'actor-member',
    })
  ).resolves.toBe('denied');

  await db
    .update(kilocode_users)
    .set({ web_session_pepper: 'rotated-session-pepper' })
    .where(eq(kilocode_users.id, owner));

  await expect(
    enrollBotGrant(enrollRequest, {
      ...installation,
      subject: owner,
      providerInstallationId: providerInstallation,
      providerAccountId: 'actor-owner',
    })
  ).resolves.toBe('denied');

  expect(mockCreateWorkflowGrant).not.toHaveBeenCalled();
});

it('maps non-ok workflow grant outcomes without opening a transaction', async () => {
  authorizeBrowserSession(owner);

  mockCreateWorkflowGrant.mockResolvedValueOnce({ kind: 'invalid_session' });
  await expect(
    enrollBotGrant(enrollRequest, {
      ...installation,
      subject: owner,
      providerInstallationId: providerInstallation,
      providerAccountId: 'actor-owner',
    })
  ).resolves.toBe('denied');

  mockCreateWorkflowGrant.mockResolvedValueOnce({
    kind: 'failed',
    reason: 'refused',
    error: null,
    httpStatus: 403,
  });
  await expect(
    enrollBotGrant(enrollRequest, {
      ...installation,
      subject: owner,
      providerInstallationId: providerInstallation,
      providerAccountId: 'actor-owner',
    })
  ).resolves.toBe('denied');

  mockCreateWorkflowGrant.mockResolvedValueOnce({
    kind: 'failed',
    reason: 'upstream_error',
    error: null,
    httpStatus: 503,
  });
  await expect(
    enrollBotGrant(enrollRequest, {
      ...installation,
      subject: owner,
      providerInstallationId: providerInstallation,
      providerAccountId: 'actor-owner',
    })
  ).resolves.toBe('unavailable');
});

it('rejects a superseded grant and does not revive retired consent after unsuspension', async () => {
  const replacement = randomUUID();
  await db.transaction(async tx => {
    await tx
      .update(platform_bot_grants)
      .set({ revoked_at: new Date().toISOString() })
      .where(eq(platform_bot_grants.grant_id, ownerGrant));
    await tx.insert(platform_bot_grants).values({
      grant_id: replacement,
      environment: 'development',
      platform: 'slack',
      platform_integration_id: integrationId,
      provider_installation_id: providerInstallation,
      provider_account_id: 'actor-owner',
      kilo_user_id: owner,
      organization_id: organizationId,
    });
  });
  await revokeBotGrant({ ...ownerProof, providerAccountId: 'actor-owner' });
  await revokeBotGrant({ ...ownerProof, providerAccountId: 'actor-owner' });
  await expect(validateBotGrant(ownerProof)).resolves.toBe(false);
  await expect(validateBotGrant({ ...ownerProof, grantId: replacement })).resolves.toBe(true);
  await expect(validateBotGrant(memberProof)).resolves.toBe(true);

  await db.transaction(async tx => {
    await tx
      .update(platform_integrations)
      .set({ integration_status: 'suspended' })
      .where(eq(platform_integrations.id, integrationId));
    await retireInstallationBotGrants(tx, [integrationId]);
  });
  await db
    .update(platform_integrations)
    .set({ integration_status: 'active' })
    .where(eq(platform_integrations.id, integrationId));
  await expect(validateBotGrant({ ...ownerProof, grantId: replacement })).resolves.toBe(false);
  await expect(validateBotGrant(memberProof)).resolves.toBe(false);
});

it('clears cascade-deleted 404 revocations and unblocks the queue behind twenty poison rows', async () => {
  const deletedUser = `oauth/${randomUUID()}`;
  const old = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString();
  await db.insert(kilocode_users).values({
    id: deletedUser,
    google_user_email: `${deletedUser}@example.test`,
    google_user_name: 'Deleted Bot Grant User',
    google_user_image_url: '',
    stripe_customer_id: `test-${deletedUser}`,
  });
  await db.insert(uts_web_authority_versions).values({
    stream: 'user',
    subject: deletedUser,
    source_version: 1,
    deleted: true,
  });
  const poisonRows = Array.from({ length: 20 }, (_, index) => {
    const authorityDeleted = index === 19;
    return {
      grant_id: randomUUID(),
      environment: 'development',
      platform_integration_id: integrationId,
      platform: 'slack',
      provider_installation_id: providerInstallation,
      provider_account_id: authorityDeleted ? 'actor-deleted-user' : null,
      kilo_user_id: authorityDeleted ? deletedUser : null,
      organization_id: organizationId,
      revoked_at: old,
      next_retire_attempt_at: old,
    };
  });
  await db.insert(platform_bot_grants).values(poisonRows);
  await db
    .update(platform_bot_grants)
    .set({ revoked_at: new Date(Date.now() - 60 * 60 * 1000).toISOString() })
    .where(eq(platform_bot_grants.grant_id, memberGrant));
  const poisonIds: string[] = poisonRows.map(row => row.grant_id);
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  mockRevokeFetch(grantId => (poisonIds.includes(grantId) ? 404 : 204));

  try {
    await flushPendingBotGrantRevocations();
    const remainingPoison = await db
      .select({ grant_id: platform_bot_grants.grant_id })
      .from(platform_bot_grants)
      .where(inArray(platform_bot_grants.grant_id, poisonIds));
    expect(remainingPoison).toEqual([]);
    expect(
      await db
        .select({ grant_id: platform_bot_grants.grant_id })
        .from(platform_bot_grants)
        .where(eq(platform_bot_grants.grant_id, memberGrant))
    ).toHaveLength(1);
    expect(warn).not.toHaveBeenCalled();

    await flushPendingBotGrantRevocations();
    expect(
      await db
        .select({ grant_id: platform_bot_grants.grant_id })
        .from(platform_bot_grants)
        .where(eq(platform_bot_grants.grant_id, memberGrant))
    ).toEqual([]);
    const [ownerRow] = await db
      .select({
        grant_id: platform_bot_grants.grant_id,
        revoked_at: platform_bot_grants.revoked_at,
      })
      .from(platform_bot_grants)
      .where(eq(platform_bot_grants.grant_id, ownerGrant));
    expect(ownerRow).toEqual({ grant_id: ownerGrant, revoked_at: null });
    expect(warn).not.toHaveBeenCalled();
  } finally {
    await db.delete(platform_bot_grants).where(eq(platform_bot_grants.kilo_user_id, deletedUser));
    await db
      .delete(uts_web_authority_versions)
      .where(eq(uts_web_authority_versions.subject, deletedUser));
    await db.delete(kilocode_users).where(eq(kilocode_users.id, deletedUser));
  }
});

it('backs off non-cascaded 404 revocations without modifying revoked_at', async () => {
  const pendingUser = `oauth/${randomUUID()}`;
  const revokedAt = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
  await db.insert(kilocode_users).values({
    id: pendingUser,
    google_user_email: `${pendingUser}@example.test`,
    google_user_name: 'Pending Deletion Bot Grant User',
    google_user_image_url: '',
    stripe_customer_id: `test-${pendingUser}`,
  });
  await db.insert(uts_web_authority_versions).values({
    stream: 'user',
    subject: pendingUser,
    source_version: 9,
    deleted: true,
  });
  await db.insert(uts_web_authority_outbox).values({
    operation_id: randomUUID(),
    stream: 'user',
    subject: pendingUser,
    source_version: 9,
    kind: 'revoke',
    body: { reason: 'account_deleted' },
  });
  await db
    .update(platform_bot_grants)
    .set({ revoked_at: revokedAt })
    .where(eq(platform_bot_grants.grant_id, ownerGrant));
  const raceGrant = randomUUID();
  const pendingGrant = randomUUID();
  await db.insert(platform_bot_grants).values([
    {
      grant_id: raceGrant,
      environment: 'development',
      platform_integration_id: integrationId,
      platform: 'slack',
      provider_installation_id: providerInstallation,
      provider_account_id: 'actor-race',
      kilo_user_id: null,
      organization_id: organizationId,
      revoked_at: revokedAt,
      next_retire_attempt_at: revokedAt,
    },
    {
      grant_id: pendingGrant,
      environment: 'development',
      platform_integration_id: integrationId,
      platform: 'slack',
      provider_installation_id: providerInstallation,
      provider_account_id: 'actor-pending',
      kilo_user_id: pendingUser,
      organization_id: organizationId,
      revoked_at: revokedAt,
      next_retire_attempt_at: revokedAt,
    },
  ]);
  const grantIds = [ownerGrant, raceGrant, pendingGrant];
  const before = await db
    .select({ grant_id: platform_bot_grants.grant_id, revoked_at: platform_bot_grants.revoked_at })
    .from(platform_bot_grants)
    .where(inArray(platform_bot_grants.grant_id, grantIds));
  const revokedById = new Map(before.map(row => [row.grant_id, row.revoked_at]));
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  mockRevokeFetch(() => 404);

  try {
    await flushPendingBotGrantRevocations();
    const rows = await db
      .select({
        grant_id: platform_bot_grants.grant_id,
        revoked_at: platform_bot_grants.revoked_at,
        next_retire_attempt_at: platform_bot_grants.next_retire_attempt_at,
      })
      .from(platform_bot_grants)
      .where(inArray(platform_bot_grants.grant_id, grantIds));
    expect(rows).toHaveLength(3);
    const backedOffAfter = Date.now() + 55 * 60 * 1000;
    for (const row of rows) {
      expect(row.revoked_at).toBe(revokedById.get(row.grant_id));
      expect(new Date(row.next_retire_attempt_at).getTime()).toBeGreaterThan(backedOffAfter);
    }
    expect(warn).toHaveBeenCalledWith('bot_grant_revoke_unavailable');

    await db
      .delete(uts_web_authority_outbox)
      .where(eq(uts_web_authority_outbox.subject, pendingUser));
    await db
      .update(platform_bot_grants)
      .set({ next_retire_attempt_at: revokedAt })
      .where(eq(platform_bot_grants.grant_id, pendingGrant));
    await flushPendingBotGrantRevocations();
    expect(
      await db
        .select({ grant_id: platform_bot_grants.grant_id })
        .from(platform_bot_grants)
        .where(eq(platform_bot_grants.grant_id, pendingGrant))
    ).toEqual([]);
    expect(
      await db
        .select({ grant_id: platform_bot_grants.grant_id })
        .from(platform_bot_grants)
        .where(inArray(platform_bot_grants.grant_id, [ownerGrant, raceGrant]))
    ).toHaveLength(2);
  } finally {
    await db
      .delete(uts_web_authority_outbox)
      .where(eq(uts_web_authority_outbox.subject, pendingUser));
    await db.delete(platform_bot_grants).where(eq(platform_bot_grants.kilo_user_id, pendingUser));
    await db
      .delete(uts_web_authority_versions)
      .where(eq(uts_web_authority_versions.subject, pendingUser));
    await db.delete(kilocode_users).where(eq(kilocode_users.id, pendingUser));
  }
});

it('backs off transient revoke failures without modifying revoked_at', async () => {
  const revokedAt = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
  await db
    .update(platform_bot_grants)
    .set({ revoked_at: revokedAt })
    .where(inArray(platform_bot_grants.grant_id, [ownerGrant, memberGrant]));
  const before = await db
    .select({ grant_id: platform_bot_grants.grant_id, revoked_at: platform_bot_grants.revoked_at })
    .from(platform_bot_grants)
    .where(inArray(platform_bot_grants.grant_id, [ownerGrant, memberGrant]));
  const revokedById = new Map(before.map(row => [row.grant_id, row.revoked_at]));
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  mockRevokeFetch(grantId => {
    if (grantId === ownerGrant) throw new Error('network unavailable');
    return 503;
  });

  await flushPendingBotGrantRevocations();
  const rows = await db
    .select({
      grant_id: platform_bot_grants.grant_id,
      revoked_at: platform_bot_grants.revoked_at,
      next_retire_attempt_at: platform_bot_grants.next_retire_attempt_at,
    })
    .from(platform_bot_grants)
    .where(inArray(platform_bot_grants.grant_id, [ownerGrant, memberGrant]));
  expect(rows).toHaveLength(2);
  const backedOffAfter = Date.now() + 55 * 60 * 1000;
  for (const row of rows) {
    expect(row.revoked_at).toBe(revokedById.get(row.grant_id));
    expect(new Date(row.next_retire_attempt_at).getTime()).toBeGreaterThan(backedOffAfter);
  }
  expect(warn).toHaveBeenCalledWith('bot_grant_revoke_unavailable');
});

it('warns without backing off rows when STS token acquisition fails', async () => {
  const old = new Date(Date.now() - 5 * 60 * 1000).toISOString();
  const [updated] = await db
    .update(platform_bot_grants)
    .set({ revoked_at: old, next_retire_attempt_at: old })
    .where(eq(platform_bot_grants.grant_id, ownerGrant))
    .returning({ next_retire_attempt_at: platform_bot_grants.next_retire_attempt_at });
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  const fetchSpy = mockRevokeFetch(() => 204);
  jest.mocked(stsServiceTokenFrom).mockRejectedValueOnce(new Error('sts unavailable'));

  await flushPendingBotGrantRevocations();
  const [row] = await db
    .select({ next_retire_attempt_at: platform_bot_grants.next_retire_attempt_at })
    .from(platform_bot_grants)
    .where(eq(platform_bot_grants.grant_id, ownerGrant));
  expect(row?.next_retire_attempt_at).toBe(updated?.next_retire_attempt_at);
  expect(fetchSpy).not.toHaveBeenCalled();
  expect(warn).toHaveBeenCalledWith('bot_grant_revoke_unavailable');
});

it('does not warn when a 404 row was concurrently deleted by another worker', async () => {
  const revokedAt = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  await db
    .update(platform_bot_grants)
    .set({ revoked_at: revokedAt })
    .where(eq(platform_bot_grants.grant_id, ownerGrant));
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  mockRevokeFetch(async grantId => {
    await db.delete(platform_bot_grants).where(eq(platform_bot_grants.grant_id, grantId));
    return 404;
  });

  await flushPendingBotGrantRevocations();
  expect(warn).not.toHaveBeenCalled();
});
