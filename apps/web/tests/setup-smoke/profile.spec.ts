import { expect, test } from '@playwright/test';
import { createDrizzleClient } from '@kilocode/db/client';
import { kilocode_users, user_auth_provider } from '@kilocode/db/schema';
import { hosted_domain_specials } from '@kilocode/web-shared/lib/auth/constants';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { z } from 'zod';

const localIssuer = 'http://localhost:8800';

async function localSignInCode(email: string) {
  // Keep the fixture key out of the browser and Playwright's request traces.
  const key = await readFile('../../.wrangler/dev-auth/uts.fixture-handoff', 'utf8');
  const response = await fetch(`${localIssuer}/__dev/mail?to=${encodeURIComponent(email)}`, {
    headers: { authorization: `Bearer ${key.trim()}` },
    redirect: 'error',
  });
  if (!response.ok) throw new Error(`Local UTS mailbox returned ${response.status}`);
  return z.object({ code: z.string().regex(/^\d{6}$/) }).parse(await response.json()).code;
}

test.describe('local setup smoke', () => {
  test.use({ storageState: { cookies: [], origins: [] } });

  test('signs in through local UTS and renders the profile page', async ({ page }) => {
    test.setTimeout(90_000);
    const uniqueId = randomUUID().slice(0, 8);
    const userId = `setup-smoke-${uniqueId}`;
    const testEmail = `${userId}@example.com`;
    const postgresUrl = process.env.POSTGRES_URL;
    if (!postgresUrl) throw new Error('POSTGRES_URL must be set for setup smoke tests');

    const { db, pool } = createDrizzleClient({
      connectionString: postgresUrl,
      poolConfig: {
        connectionTimeoutMillis: Number.parseInt(process.env.POSTGRES_CONNECT_TIMEOUT ?? '30000'),
        max: 1,
      },
    });

    try {
      await db.insert(kilocode_users).values({
        id: userId,
        google_user_email: testEmail,
        normalized_email: testEmail,
        google_user_name: userId,
        google_user_image_url: '',
        hosted_domain: hosted_domain_specials.email,
        stripe_customer_id: `cus_setup_smoke_${uniqueId}`,
        completed_welcome_form: true,
        customer_source: 'Setup smoke test',
        has_validation_stytch: true,
      });
      await db.insert(user_auth_provider).values({
        kilo_user_id: userId,
        provider: 'email',
        provider_account_id: testEmail,
        email: testEmail,
        avatar_url: '',
      });
    } finally {
      await pool.end();
    }

    await page.goto('/users/sign_in?callbackPath=%2Fprofile');
    expect(new URL(page.url()).origin).toBe(localIssuer);
    await page.getByLabel('Email address').fill(testEmail);
    await page.getByRole('button', { name: 'Continue with email' }).click();
    await expect(page.getByRole('heading', { name: 'Check your email' })).toBeVisible();
    expect(new URL(page.url()).origin).toBe(localIssuer);
    await page.getByLabel('Code digit 1 of 6').fill(await localSignInCode(testEmail));
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.waitForURL(url => url.pathname === '/profile', { timeout: 30_000 });

    const profileCard = page.getByRole('region', { name: 'User profile' });
    await expect(profileCard).toBeVisible({ timeout: 30_000 });
    await expect(page.getByRole('link', { name: 'Your Profile' })).toBeVisible();
    await expect(profileCard.getByRole('button', { name: 'Edit profile' })).toBeVisible();
    await expect(profileCard.getByText(testEmail, { exact: true })).toBeVisible();

    await expect(page.getByText('Platform routing mode', { exact: true })).toBeVisible();
  });
});
