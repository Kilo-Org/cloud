import type { APIRequestContext, BrowserContext } from '@playwright/test';
import { createDrizzleClient, type DrizzleClient } from '@kilocode/db/client';
import { kilocode_users, web_browser_authorities } from '@kilocode/db/schema';
import { hosted_domain_specials } from '@kilocode/web-shared/lib/auth/constants';
import {
  browserAuthorityCookiePrefixes,
  browserSessionPepperBinding,
} from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { eq } from 'drizzle-orm';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { registerFakeUtsSession } from './fake-uts-server';

export type UtsSessionCookie = {
  name: string;
  value: string;
  domain: string;
  path: string;
  httpOnly: boolean;
  secure: boolean;
  sameSite: 'Lax';
  expires: number;
};

const sha256Hex = (value: string) => createHash('sha256').update(value).digest('hex');

/** A live UTS session and the scoped authority cookies the sign-in callback publishes for it. */
export async function createUtsSessionCookies(
  db: DrizzleClient['db'],
  userId: string,
  pepper: string | null
): Promise<UtsSessionCookie[]> {
  const issuedAt = Math.floor(Date.now() / 1000);
  const expires = issuedAt + 86_400;
  const handle = randomBytes(32).toString('base64url');
  await registerFakeUtsSession(handle, {
    session_id: randomUUID(),
    subject: userId,
    auth_time: issuedAt,
    amr: ['email'],
    issued_at: issuedAt,
    idle_expires_at: expires,
    expires_at: expires,
    ended: false,
  });
  const credential = `${handle}.${browserSessionPepperBinding(pepper)}`;
  const binding = randomBytes(32).toString('base64url');
  const bindingHash = sha256Hex(binding);
  const generation = randomUUID();
  const expiresAt = new Date(expires * 1000).toISOString();
  await db.insert(web_browser_authorities).values({
    binding_hash: bindingHash,
    generation,
    state: 'live',
    family: 'uts',
    user_id: userId,
    credential_hash: sha256Hex(credential),
    expires_at: expiresAt,
    binding_expires_at: expiresAt,
  });
  const names = browserAuthorityCookiePrefixes(false);
  const attributes = {
    domain: 'localhost',
    path: '/',
    httpOnly: true,
    secure: false,
    sameSite: 'Lax' as const,
    expires,
  };
  return [
    { name: `${names.binding}${bindingHash}`, value: binding, ...attributes },
    { name: `${names.session}${generation}`, value: credential, ...attributes },
  ];
}

async function withDb<T>(run: (db: DrizzleClient['db']) => Promise<T>): Promise<T> {
  const connectionString = process.env.POSTGRES_URL;
  const hostname = URL.parse(connectionString ?? '')?.hostname;
  if (!connectionString || !hostname || !['localhost', '127.0.0.1', '[::1]'].includes(hostname)) {
    throw new Error('E2E sign-in requires a loopback POSTGRES_URL');
  }
  const { db, pool } = createDrizzleClient({
    connectionString,
    poolConfig: { max: 1, connectionTimeoutMillis: 30_000 },
  });
  try {
    return await run(db);
  } finally {
    await pool.end();
  }
}

/** An onboarded account; returns its email. */
export async function createE2eUser(label: string, { isAdmin = false } = {}): Promise<string> {
  const id = `${label}-${randomUUID()}`;
  const email = `${id}@example.com`;
  await withDb(db =>
    db.insert(kilocode_users).values({
      id,
      google_user_email: email,
      google_user_name: id,
      google_user_image_url: '',
      hosted_domain: hosted_domain_specials.fake_devonly,
      stripe_customer_id: `cus_${id}`,
      completed_welcome_form: true,
      customer_source: 'Playwright',
      has_validation_stytch: true,
      is_admin: isAdmin,
    })
  );
  return email;
}

/** Replaces the browser's cookies with a new UTS session of the existing account `email`. */
export async function signInAs(context: BrowserContext, email: string): Promise<void> {
  const cookies = await withDb(async db => {
    const [user] = await db
      .select({ id: kilocode_users.id, pepper: kilocode_users.web_session_pepper })
      .from(kilocode_users)
      .where(eq(kilocode_users.google_user_email, email));
    if (!user) throw new Error(`No account for ${email}`);
    return createUtsSessionCookies(db, user.id, user.pepper);
  });
  await context.clearCookies();
  await context.addCookies(cookies);
}

/** The signed-in account. `/api/auth/uts/session` reports status only, never identity. */
export async function signedInUser(request: APIRequestContext) {
  const response = await request.get('/api/user');
  if (!response.ok()) throw new Error(`Test user is not signed in: ${response.status()}`);
  return z.object({ id: z.string() }).parse(await response.json());
}
