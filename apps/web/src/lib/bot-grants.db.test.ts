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
import { UTS_ENDPOINTS, UTS_WORK_GRANT_REVOKE_PATH } from '@kilocode/uts-contracts';
import { STS_ISSUERS } from '@kilocode/sts-contracts';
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
import { webStsDeployment } from '@/lib/internal-api-auth';
import { stsServiceTokenFrom } from '@kilocode/web-shared/lib/sts-service-tokens';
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

jest.mock('@/lib/internal-api-auth', () => ({
  webStsDeployment: jest.fn(),
}));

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

beforeEach(async () => {
  mockCreateWorkflowGrant.mockReset();
  mockCreateWorkflowGrant.mockResolvedValue({ kind: 'ok', value: randomUUID() });
  jest.mocked(existingBrowserSessionSetup).mockReturnValue(browserSessionSetup());
  jest.mocked(readBrowserAuthority).mockReset();
  jest.mocked(stsServiceTokenFrom).mockReset().mockResolvedValue('fixture-service-token');
  jest.mocked(webStsDeployment).mockReset().mockResolvedValue({
    environment: 'development',
    issuer: STS_ISSUERS.development,
    origin: 'https://example.test',
  });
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
    authorizer_id: owner,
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

const OLD_TIMESTAMP = '2020-01-01T00:00:00.000+00';

async function insertRevokedBotGrant(input: {
  grant_id: string;
  authorizer_id?: string | null;
  kilo_user_id?: string | null;
  revoked_at?: string;
  revoke_due_at?: string;
}) {
  await db.insert(platform_bot_grants).values({
    grant_id: input.grant_id,
    environment: 'development',
    platform: 'slack',
    platform_integration_id: integrationId,
    provider_installation_id: providerInstallation,
    provider_account_id: `revoked-${input.grant_id}`,
    kilo_user_id: input.kilo_user_id ?? null,
    authorizer_id: input.authorizer_id ?? null,
    organization_id: organizationId,
    revoked_at: input.revoked_at ?? OLD_TIMESTAMP,
    revoke_due_at: input.revoke_due_at ?? OLD_TIMESTAMP,
  });
}

function mockRevokeStatuses(statuses: Map<string, number>) {
  return jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    expect(String(input)).toBe(`${UTS_ENDPOINTS.development.issuer}${UTS_WORK_GRANT_REVOKE_PATH}`);
    expect(init?.method).toBe('POST');
    expect(init?.headers).toEqual({
      Authorization: 'Bearer fixture-service-token',
      'Content-Type': 'application/json',
    });
    const body = JSON.parse(String(init?.body)) as { grant_id: string; target: string };
    expect(body.target).toBe(`installation:${integrationId}`);
    return new Response(null, { status: statuses.get(body.grant_id) ?? 500 });
  });
}

it('deletes acknowledged revocations and backs off unconfirmed and failed rows', async () => {
  const acknowledged = randomUUID();
  const unconfirmed = randomUUID();
  const failed = randomUUID();
  const deferred = randomUUID();
  await insertRevokedBotGrant({ grant_id: acknowledged });
  await insertRevokedBotGrant({ grant_id: unconfirmed });
  await insertRevokedBotGrant({ grant_id: failed });
  await insertRevokedBotGrant({
    grant_id: deferred,
    revoke_due_at: new Date(Date.now() + 25 * 60 * 60 * 1000).toISOString(),
  });

  const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  const fetchSpy = mockRevokeStatuses(
    new Map([
      [acknowledged, 204],
      [unconfirmed, 404],
      [failed, 503],
      [deferred, 204],
    ])
  );
  try {
    await flushPendingBotGrantRevocations();
    const rows = await db
      .select({
        grant_id: platform_bot_grants.grant_id,
        revoke_due_at: platform_bot_grants.revoke_due_at,
      })
      .from(platform_bot_grants)
      .where(inArray(platform_bot_grants.grant_id, [acknowledged, unconfirmed, failed, deferred]));
    expect(rows.map(row => row.grant_id).sort()).toEqual([deferred, unconfirmed, failed].sort());
    const threshold = Date.now() + 24 * 60 * 60 * 1000;
    for (const row of rows) {
      expect(new Date(row.revoke_due_at).getTime()).toBeGreaterThan(threshold);
    }
    const fetched = fetchSpy.mock.calls.map(
      ([, init]) => (JSON.parse(String(init?.body)) as { grant_id: string }).grant_id
    );
    expect(fetched).toHaveLength(3);
    expect(fetched).not.toContain(deferred);
    expect(warn).toHaveBeenCalledWith('bot_grant_revoke_unavailable');
    expect(stsServiceTokenFrom).toHaveBeenCalledTimes(1);
  } finally {
    fetchSpy.mockRestore();
    warn.mockRestore();
  }
});

it('deletes confirmed cascade-deleted 404s but keeps unconfirmed/rolled-back rows', async () => {
  const confirmed = `oauth/confirmed-${randomUUID()}`;
  const pending = `oauth/pending-${randomUUID()}`;
  const rolledBack = `oauth/rolled-back-${randomUUID()}`;
  const confirmedGrant = randomUUID();
  const pendingGrant = randomUUID();
  const rolledBackGrant = randomUUID();
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  let fetchSpy: ReturnType<typeof mockRevokeStatuses> | undefined;
  try {
    await db.insert(uts_web_authority_versions).values([
      { stream: 'user', subject: confirmed, source_version: 1, deleted: true },
      { stream: 'user', subject: pending, source_version: 1, deleted: true },
      { stream: 'user', subject: rolledBack, source_version: 1, deleted: false },
    ]);
    await db.insert(uts_web_authority_outbox).values({
      operation_id: randomUUID(),
      stream: 'user',
      subject: pending,
      source_version: 1,
      kind: 'account_deleted',
      body: {},
    });
    await insertRevokedBotGrant({ grant_id: confirmedGrant, authorizer_id: confirmed });
    await insertRevokedBotGrant({ grant_id: pendingGrant, authorizer_id: pending });
    await insertRevokedBotGrant({ grant_id: rolledBackGrant, authorizer_id: rolledBack });

    fetchSpy = mockRevokeStatuses(
      new Map([
        [confirmedGrant, 404],
        [pendingGrant, 404],
        [rolledBackGrant, 404],
      ])
    );
    await flushPendingBotGrantRevocations();

    const rows = await db
      .select({
        grant_id: platform_bot_grants.grant_id,
        revoke_due_at: platform_bot_grants.revoke_due_at,
      })
      .from(platform_bot_grants)
      .where(
        inArray(platform_bot_grants.grant_id, [confirmedGrant, pendingGrant, rolledBackGrant])
      );
    expect(rows.map(row => row.grant_id).sort()).toEqual([pendingGrant, rolledBackGrant].sort());
    const threshold = Date.now() + 24 * 60 * 60 * 1000;
    for (const row of rows) {
      expect(new Date(row.revoke_due_at).getTime()).toBeGreaterThan(threshold);
    }
    expect(warn).toHaveBeenCalledWith('bot_grant_revoke_unavailable');
  } finally {
    fetchSpy?.mockRestore();
    warn.mockRestore();
    await db.delete(uts_web_authority_outbox).where(eq(uts_web_authority_outbox.subject, pending));
    await db
      .delete(uts_web_authority_versions)
      .where(inArray(uts_web_authority_versions.subject, [confirmed, pending, rolledBack]));
  }
});

it('backs off poison 404 rows so fresher revocations still drain in the same run', async () => {
  const poisonIds = Array.from({ length: 25 }, () => randomUUID());
  for (const grantId of poisonIds) await insertRevokedBotGrant({ grant_id: grantId });
  const freshGrant = randomUUID();
  await insertRevokedBotGrant({
    grant_id: freshGrant,
    kilo_user_id: owner,
    authorizer_id: owner,
    revoked_at: '2021-01-01T00:00:00.000+00',
    revoke_due_at: '2021-01-01T00:00:00.000+00',
  });

  const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  const statuses = new Map<string, number>(poisonIds.map(id => [id, 404] as const));
  statuses.set(freshGrant, 204);
  const fetchSpy = mockRevokeStatuses(statuses);
  try {
    await flushPendingBotGrantRevocations();
    const fetched = fetchSpy.mock.calls.map(
      ([, init]) => (JSON.parse(String(init?.body)) as { grant_id: string }).grant_id
    );
    expect(fetched).toContain(freshGrant);

    const rows = await db
      .select({
        grant_id: platform_bot_grants.grant_id,
        revoke_due_at: platform_bot_grants.revoke_due_at,
      })
      .from(platform_bot_grants)
      .where(inArray(platform_bot_grants.grant_id, [...poisonIds, freshGrant]));
    expect(rows.map(row => row.grant_id)).not.toContain(freshGrant);
    expect(rows).toHaveLength(poisonIds.length);
    const threshold = Date.now() + 24 * 60 * 60 * 1000;
    for (const row of rows) {
      expect(new Date(row.revoke_due_at).getTime()).toBeGreaterThan(threshold);
    }
    expect(stsServiceTokenFrom).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith('bot_grant_revoke_unavailable');
  } finally {
    fetchSpy.mockRestore();
    warn.mockRestore();
  }
});
