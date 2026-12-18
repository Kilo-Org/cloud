import { randomUUID } from 'node:crypto';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  kilocode_users,
  organization_memberships,
  organizations,
  platform_bot_grants,
  platform_integrations,
} from '@kilocode/db/schema';
import { eq, inArray } from 'drizzle-orm';
import {
  lookupBotGrant,
  retireInstallationBotGrants,
  revokeBotGrant,
  validateBotGrant,
  validateBotGrantPayer,
} from './bot-grants';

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

beforeEach(async () => {
  await db.insert(kilocode_users).values(
    [owner, member].map(id => ({
      id,
      google_user_email: `${id}@example.test`,
      google_user_name: 'Bot Grant User',
      google_user_image_url: '',
      stripe_customer_id: `test-${id}`,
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
