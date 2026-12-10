import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'crypto';
import { createDrizzleClient } from '@kilocode/db/client';
import { kilocode_users, organization_memberships, organizations } from '@kilocode/db/schema';
import { and, eq, inArray } from 'drizzle-orm';
import { resolveAutoAnalysisActor, securityScanBotUserId } from './queries.js';

const connectionString =
  process.env.POSTGRES_URL ?? 'postgres://postgres:postgres@localhost:5432/postgres';
let client: ReturnType<typeof createDrizzleClient>;
const userIds: string[] = [];
const organizationIds: string[] = [];

async function insertUser(values: Partial<typeof kilocode_users.$inferInsert> = {}) {
  const id = values.id ?? `security-actor-${randomUUID()}`;
  userIds.push(id);
  await client.db.insert(kilocode_users).values({
    id,
    google_user_email: `${id}@example.com`,
    google_user_name: 'Security actor test',
    google_user_image_url: 'https://example.com/avatar.png',
    stripe_customer_id: `cus_${randomUUID()}`,
    api_token_pepper: randomUUID(),
    ...values,
  });
  return id;
}

async function insertOrganizationWithOwner() {
  const organizationId = randomUUID();
  organizationIds.push(organizationId);
  userIds.push(securityScanBotUserId(organizationId));
  await client.db
    .insert(organizations)
    .values({ id: organizationId, name: `Security actor ${organizationId}` });
  const ownerId = await insertUser();
  await client.db
    .insert(organization_memberships)
    .values({ organization_id: organizationId, kilo_user_id: ownerId, role: 'owner' });
  return { organizationId, ownerId };
}

describe('resolveAutoAnalysisActor', () => {
  beforeAll(() => {
    client = createDrizzleClient({ connectionString, ssl: false });
  });

  afterEach(async () => {
    const orgs = organizationIds.splice(0);
    const users = userIds.splice(0);
    if (orgs.length > 0) {
      await client.db
        .delete(organization_memberships)
        .where(inArray(organization_memberships.organization_id, orgs));
      await client.db.delete(organizations).where(inArray(organizations.id, orgs));
    }
    if (users.length > 0) {
      await client.db.delete(kilocode_users).where(inArray(kilocode_users.id, users));
    }
  });

  afterAll(async () => {
    await client.pool.end();
  });

  it('runs a personal owner as that user', async () => {
    const userId = await insertUser();

    const actor = await resolveAutoAnalysisActor(client.db as never, { type: 'user', id: userId });

    expect(actor).toMatchObject({ mode: 'owner', user: { id: userId } });
  });

  it('runs an organization as its Security Scan Bot, never an owner', async () => {
    const { organizationId, ownerId } = await insertOrganizationWithOwner();

    const actor = await resolveAutoAnalysisActor(client.db as never, {
      type: 'org',
      id: organizationId,
    });

    const botId = securityScanBotUserId(organizationId);
    expect(actor?.mode).toBe('organization_bot');
    expect(actor?.user.id).toBe(botId);
    expect(actor?.user.id).not.toBe(ownerId);
    expect(actor?.user.api_token_pepper).toMatch(/^[0-9a-f]{64}$/);

    const [bot] = await client.db
      .select({ isBot: kilocode_users.is_bot })
      .from(kilocode_users)
      .where(eq(kilocode_users.id, botId));
    expect(bot?.isBot).toBe(true);
    const memberships = await client.db
      .select({ role: organization_memberships.role })
      .from(organization_memberships)
      .where(
        and(
          eq(organization_memberships.organization_id, organizationId),
          eq(organization_memberships.kilo_user_id, botId)
        )
      );
    expect(memberships).toEqual([{ role: 'member' }]);
  });

  it('reuses the existing bot across concurrent resolutions', async () => {
    const { organizationId } = await insertOrganizationWithOwner();
    const owner = { type: 'org' as const, id: organizationId };

    const actors = await Promise.all(
      Array.from({ length: 5 }, () => resolveAutoAnalysisActor(client.db as never, owner))
    );

    const peppers = new Set(actors.map(actor => actor?.user.api_token_pepper));
    expect(peppers.size).toBe(1);
    expect(actors.every(actor => actor?.user.id === securityScanBotUserId(organizationId))).toBe(
      true
    );
  });

  it('gives a bot without a pepper one', async () => {
    const { organizationId } = await insertOrganizationWithOwner();
    await insertUser({
      id: securityScanBotUserId(organizationId),
      is_bot: true,
      api_token_pepper: null,
    });

    const actor = await resolveAutoAnalysisActor(client.db as never, {
      type: 'org',
      id: organizationId,
    });

    expect(actor?.user.api_token_pepper).toMatch(/^[0-9a-f]{64}$/);
  });

  it('adds a missing membership for an existing bot', async () => {
    const { organizationId } = await insertOrganizationWithOwner();
    const botId = await insertUser({ id: securityScanBotUserId(organizationId), is_bot: true });

    const actor = await resolveAutoAnalysisActor(client.db as never, {
      type: 'org',
      id: organizationId,
    });

    expect(actor?.user.id).toBe(botId);
    const memberships = await client.db
      .select({ role: organization_memberships.role })
      .from(organization_memberships)
      .where(
        and(
          eq(organization_memberships.organization_id, organizationId),
          eq(organization_memberships.kilo_user_id, botId)
        )
      );
    expect(memberships).toEqual([{ role: 'member' }]);
  });

  it.each([
    ['blocked_reason', { blocked_reason: 'test' }],
    ['blocked_at', { blocked_at: '2026-01-01T00:00:00.000Z' }],
  ])('does not fall back to a human when the bot has %s', async (_, blocked) => {
    const { organizationId } = await insertOrganizationWithOwner();
    await insertUser({ id: securityScanBotUserId(organizationId), is_bot: true, ...blocked });

    const actor = await resolveAutoAnalysisActor(client.db as never, {
      type: 'org',
      id: organizationId,
    });

    expect(actor).toBeNull();
  });

  it('refuses a bot whose membership has another role', async () => {
    const { organizationId } = await insertOrganizationWithOwner();
    const botId = await insertUser({ id: securityScanBotUserId(organizationId), is_bot: true });
    await client.db
      .insert(organization_memberships)
      .values({ organization_id: organizationId, kilo_user_id: botId, role: 'billing_manager' });

    const actor = await resolveAutoAnalysisActor(client.db as never, {
      type: 'org',
      id: organizationId,
    });

    expect(actor).toBeNull();
  });

  it('creates no bot for a deleted organization', async () => {
    const { organizationId } = await insertOrganizationWithOwner();
    await client.db
      .update(organizations)
      .set({ deleted_at: '2026-01-01T00:00:00.000Z' })
      .where(eq(organizations.id, organizationId));

    const actor = await resolveAutoAnalysisActor(client.db as never, {
      type: 'org',
      id: organizationId,
    });

    expect(actor).toBeNull();
    const bots = await client.db
      .select({ id: kilocode_users.id })
      .from(kilocode_users)
      .where(eq(kilocode_users.id, securityScanBotUserId(organizationId)));
    expect(bots).toEqual([]);
  });

  it('refuses a non-bot user that holds the bot id', async () => {
    const { organizationId } = await insertOrganizationWithOwner();
    await insertUser({ id: securityScanBotUserId(organizationId), is_bot: false });

    const actor = await resolveAutoAnalysisActor(client.db as never, {
      type: 'org',
      id: organizationId,
    });

    expect(actor).toBeNull();
  });
});
