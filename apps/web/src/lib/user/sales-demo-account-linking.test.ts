import { randomUUID } from 'node:crypto';
import { eq, inArray } from 'drizzle-orm';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { kilocode_users, transactional_email_log, user_auth_provider } from '@kilocode/db/schema';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createOrUpdateUser } from './index';

describe('createOrUpdateUser account matching guards', () => {
  const createdUserIds: string[] = [];

  afterEach(async () => {
    if (createdUserIds.length === 0) return;
    await db
      .delete(user_auth_provider)
      .where(inArray(user_auth_provider.kilo_user_id, createdUserIds));
    await db
      .delete(transactional_email_log)
      .where(inArray(transactional_email_log.user_id, createdUserIds));
    await db.delete(kilocode_users).where(inArray(kilocode_users.id, createdUserIds));
    createdUserIds.length = 0;
  });

  it('refuses email auto-linking into a synthetic sales-demo member', async () => {
    const suffix = randomUUID();
    const email = `sales-demo-link-${suffix}@harborline.ai`;
    const existing = await insertTestUser({
      id: `sales-demo-member-test-${suffix}`,
      google_user_email: email,
      normalized_email: email,
      google_user_name: 'Ava Chen',
      google_user_image_url: 'https://example.com/existing.png',
      hosted_domain: null,
    });
    createdUserIds.push(existing.id);

    const result = await createOrUpdateUser(
      {
        google_user_email: email,
        google_user_name: 'Incoming Name',
        google_user_image_url: 'https://example.com/incoming.png',
        hosted_domain: 'example.com',
        provider: 'github',
        provider_account_id: `github-${suffix}`,
        display_name: 'incoming',
      },
      undefined,
      true
    );

    expect(result).toEqual({ success: false, error: 'BLOCKED' });

    const providers = await db
      .select({ provider_account_id: user_auth_provider.provider_account_id })
      .from(user_auth_provider)
      .where(eq(user_auth_provider.kilo_user_id, existing.id));
    expect(providers).toHaveLength(0);

    const [persisted] = await db
      .select()
      .from(kilocode_users)
      .where(eq(kilocode_users.id, existing.id))
      .limit(1);
    expect(persisted?.google_user_name).toBe('Ava Chen');
    expect(persisted?.google_user_image_url).toBe(existing.google_user_image_url);
    expect(persisted?.hosted_domain).toBeNull();
  });

  it('refuses email auto-linking into a blocked account', async () => {
    const suffix = randomUUID();
    const email = `blocked-autolink-${suffix}@example.com`;
    const existing = await insertTestUser({
      google_user_email: email,
      normalized_email: email,
      google_user_name: 'Blocked Person',
      google_user_image_url: 'https://example.com/existing.png',
      hosted_domain: null,
      blocked_reason: 'abuse',
    });
    createdUserIds.push(existing.id);

    const result = await createOrUpdateUser(
      {
        google_user_email: email,
        google_user_name: 'Incoming Name',
        google_user_image_url: 'https://example.com/incoming.png',
        hosted_domain: 'example.com',
        provider: 'github',
        provider_account_id: `github-${suffix}`,
        display_name: 'incoming',
      },
      undefined,
      true
    );

    expect(result).toEqual({ success: false, error: 'BLOCKED' });

    const providers = await db
      .select({ provider_account_id: user_auth_provider.provider_account_id })
      .from(user_auth_provider)
      .where(eq(user_auth_provider.kilo_user_id, existing.id));
    expect(providers).toHaveLength(0);

    const [persisted] = await db
      .select()
      .from(kilocode_users)
      .where(eq(kilocode_users.id, existing.id))
      .limit(1);
    expect(persisted?.google_user_name).toBe('Blocked Person');
    expect(persisted?.google_user_image_url).toBe(existing.google_user_image_url);
    expect(persisted?.hosted_domain).toBeNull();
  });

  it('refuses an existing provider sign-in for a synthetic sales-demo member', async () => {
    const suffix = randomUUID();
    const email = `sales-demo-provider-${suffix}@harborline.ai`;
    const providerAccountId = `github-${suffix}`;
    const existing = await insertTestUser({
      id: `sales-demo-member-test-${suffix}`,
      google_user_email: email,
      normalized_email: email,
      google_user_name: 'Ava Chen',
      google_user_image_url: 'https://example.com/existing.png',
      hosted_domain: null,
    });
    createdUserIds.push(existing.id);
    await db.insert(user_auth_provider).values({
      kilo_user_id: existing.id,
      provider: 'github',
      provider_account_id: providerAccountId,
      email,
      avatar_url: 'https://example.com/provider.png',
      display_name: 'Original Display',
      hosted_domain: null,
    });

    const result = await createOrUpdateUser(
      {
        google_user_email: email,
        google_user_name: 'Incoming Name',
        google_user_image_url: 'https://example.com/incoming.png',
        hosted_domain: 'example.com',
        provider: 'github',
        provider_account_id: providerAccountId,
        display_name: 'incoming',
      },
      undefined,
      false
    );

    expect(result).toEqual({ success: false, error: 'BLOCKED' });

    const [persisted] = await db
      .select()
      .from(kilocode_users)
      .where(eq(kilocode_users.id, existing.id))
      .limit(1);
    expect(persisted?.google_user_name).toBe('Ava Chen');
    expect(persisted?.google_user_image_url).toBe(existing.google_user_image_url);
    expect(persisted?.hosted_domain).toBeNull();

    const [provider] = await db
      .select()
      .from(user_auth_provider)
      .where(eq(user_auth_provider.kilo_user_id, existing.id));
    expect(provider?.display_name).toBe('Original Display');
    expect(provider?.avatar_url).toBe('https://example.com/provider.png');
  });

  it('refuses an existing provider sign-in for a blocked account', async () => {
    const suffix = randomUUID();
    const email = `blocked-provider-${suffix}@example.com`;
    const providerAccountId = `github-${suffix}`;
    const existing = await insertTestUser({
      google_user_email: email,
      normalized_email: email,
      google_user_name: 'Blocked Person',
      google_user_image_url: 'https://example.com/existing.png',
      hosted_domain: null,
      blocked_reason: 'abuse',
    });
    createdUserIds.push(existing.id);
    await db.insert(user_auth_provider).values({
      kilo_user_id: existing.id,
      provider: 'github',
      provider_account_id: providerAccountId,
      email,
      avatar_url: 'https://example.com/provider.png',
      display_name: 'Original Display',
      hosted_domain: null,
    });

    const result = await createOrUpdateUser(
      {
        google_user_email: email,
        google_user_name: 'Incoming Name',
        google_user_image_url: 'https://example.com/incoming.png',
        hosted_domain: 'example.com',
        provider: 'github',
        provider_account_id: providerAccountId,
        display_name: 'incoming',
      },
      undefined,
      false
    );

    expect(result).toEqual({ success: false, error: 'BLOCKED' });

    const [persisted] = await db
      .select()
      .from(kilocode_users)
      .where(eq(kilocode_users.id, existing.id))
      .limit(1);
    expect(persisted?.google_user_name).toBe('Blocked Person');
    expect(persisted?.google_user_image_url).toBe(existing.google_user_image_url);
    expect(persisted?.hosted_domain).toBeNull();

    const [provider] = await db
      .select()
      .from(user_auth_provider)
      .where(eq(user_auth_provider.kilo_user_id, existing.id));
    expect(provider?.display_name).toBe('Original Display');
    expect(provider?.avatar_url).toBe('https://example.com/provider.png');
  });
});
