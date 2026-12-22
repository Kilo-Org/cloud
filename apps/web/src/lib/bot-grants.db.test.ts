import { randomUUID } from 'node:crypto';
import { computeDatabaseUrl } from '@kilocode/db';
import { Client, db } from '@kilocode/web-shared/lib/drizzle';
import {
  github_app_installations,
  kilocode_users,
  organization_memberships,
  organizations,
  platform_bot_grants,
  platform_integrations,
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
import {
  enrollBotGrant,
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

it('requires a live workflow GitHub installation and an unsuspended integration', async () => {
  const githubIntegrationId = randomUUID();
  const githubInstallationId = randomUUID();
  const githubInstallationNumericId = '991234567';
  const githubProviderAccount = 'github-account';
  const githubGrantId = randomUUID();
  const canonical = {
    id: githubInstallationId,
    github_app_type: 'standard' as const,
    installation_id: githubInstallationNumericId,
    lifecycle_state: 'active' as const,
  };
  const githubInstallation = {
    platform: 'github' as const,
    integrationId: githubIntegrationId,
    organizationId,
  };
  const githubProof = {
    ...githubInstallation,
    subject: owner,
    grantId: githubGrantId,
  };
  await db.insert(github_app_installations).values(canonical);
  await db.insert(platform_integrations).values({
    id: githubIntegrationId,
    owned_by_organization_id: organizationId,
    platform: 'github',
    integration_type: 'app',
    platform_installation_id: githubInstallationNumericId,
    github_installation_id: githubInstallationId,
    github_connection_role: 'workflow',
    integration_status: 'active',
  });
  await db.insert(platform_bot_grants).values({
    grant_id: githubGrantId,
    environment: 'development',
    platform: 'github',
    platform_integration_id: githubIntegrationId,
    provider_installation_id: githubInstallationNumericId,
    provider_account_id: githubProviderAccount,
    kilo_user_id: owner,
    organization_id: organizationId,
  });
  try {
    await expect(validateBotGrant(githubProof)).resolves.toBe(true);
    await expect(
      lookupBotGrant({
        ...githubInstallation,
        subject: owner,
        providerAccountId: githubProviderAccount,
      })
    ).resolves.toBe(githubGrantId);

    await db
      .update(platform_integrations)
      .set({ integration_type: 'oauth', github_connection_role: null })
      .where(eq(platform_integrations.id, githubIntegrationId));
    await expect(validateBotGrant(githubProof)).resolves.toBe(false);
    await expect(validateBotGrantPayer(githubProof)).resolves.toBeNull();

    await db
      .update(platform_integrations)
      .set({ integration_type: 'app', github_connection_role: 'workflow' })
      .where(eq(platform_integrations.id, githubIntegrationId));
    await db
      .update(github_app_installations)
      .set({ github_app_type: 'lite' })
      .where(eq(github_app_installations.id, githubInstallationId));
    await expect(validateBotGrant(githubProof)).resolves.toBe(false);
    await expect(validateBotGrantPayer(githubProof)).resolves.toBeNull();

    await db
      .update(platform_integrations)
      .set({ github_app_type: 'lite' })
      .where(eq(platform_integrations.id, githubIntegrationId));
    await expect(validateBotGrant(githubProof)).resolves.toBe(true);
    await expect(validateBotGrantPayer(githubProof)).resolves.not.toBeNull();

    await db
      .update(platform_integrations)
      .set({ github_connection_role: 'agent_only' })
      .where(eq(platform_integrations.id, githubIntegrationId));
    await expect(validateBotGrant(githubProof)).resolves.toBe(false);
    await expect(validateBotGrantPayer(githubProof)).resolves.toBeNull();

    await db
      .update(platform_integrations)
      .set({
        github_connection_role: 'workflow',
        suspended_at: new Date().toISOString(),
      })
      .where(eq(platform_integrations.id, githubIntegrationId));
    await expect(validateBotGrant(githubProof)).resolves.toBe(false);

    await db
      .update(platform_integrations)
      .set({ suspended_at: null })
      .where(eq(platform_integrations.id, githubIntegrationId));
    await db
      .update(github_app_installations)
      .set({ suspended_at: new Date().toISOString() })
      .where(eq(github_app_installations.id, githubInstallationId));
    await expect(validateBotGrant(githubProof)).resolves.toBe(false);
    await expect(validateBotGrantPayer(githubProof)).resolves.toBeNull();
  } finally {
    await db
      .delete(platform_bot_grants)
      .where(eq(platform_bot_grants.platform_integration_id, githubIntegrationId));
    await db.delete(platform_integrations).where(eq(platform_integrations.id, githubIntegrationId));
    await db
      .delete(github_app_installations)
      .where(eq(github_app_installations.id, githubInstallationId));
  }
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
