import { afterEach, describe, expect, it } from '@jest/globals';
import { and, eq } from 'drizzle-orm';
import {
  credit_transactions,
  device_auth_requests,
  kilocode_users,
  type User,
} from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  approveDeviceAuthRequest,
  consumeDeviceAuthByDeviceCode,
  createDeviceAuthRequest,
} from '@/lib/device-auth/device-auth';
import { grantOpenclawSignupBonus } from './signup-bonus';

const PLUGIN = { platform: 'openclaw', method: 'plugin' } as const;
const users: User[] = [];

/** An account created `offsetMs` after now, so a pairing started now is older or newer than it. */
async function signup(offsetMs: number, validated = true): Promise<User> {
  const user = await insertTestUser({
    has_validation_stytch: validated,
    created_at: new Date(Date.now() + offsetMs).toISOString(),
  });
  users.push(user);
  return user;
}

async function bonusCount(user: User): Promise<number> {
  return db.$count(
    credit_transactions,
    and(
      eq(credit_transactions.kilo_user_id, user.id),
      eq(credit_transactions.credit_category, 'openclaw-security-advisor-signup-bonus')
    )
  );
}

async function pair(user: User): Promise<void> {
  const request = await createDeviceAuthRequest({});
  await approveDeviceAuthRequest(request.userCode, user.id);
  const redeemed = await consumeDeviceAuthByDeviceCode(request.deviceCode);
  expect(redeemed.status).toBe('approved');
}

describe('grantOpenclawSignupBonus', () => {
  afterEach(async () => {
    for (const user of users.splice(0)) {
      await db.delete(credit_transactions).where(eq(credit_transactions.kilo_user_id, user.id));
      await db.delete(device_auth_requests).where(eq(device_auth_requests.kilo_user_id, user.id));
      await db.delete(kilocode_users).where(eq(kilocode_users.id, user.id));
    }
  });

  it('pays once, and only after the device redeems the approved pairing', async () => {
    const user = await signup(60_000);
    const request = await createDeviceAuthRequest({});
    await grantOpenclawSignupBonus(user, PLUGIN);
    await approveDeviceAuthRequest(request.userCode, user.id);
    await grantOpenclawSignupBonus(user, PLUGIN);
    expect(await bonusCount(user)).toBe(0);

    await consumeDeviceAuthByDeviceCode(request.deviceCode);
    await grantOpenclawSignupBonus(user, PLUGIN);
    await grantOpenclawSignupBonus(user, PLUGIN);
    expect(await bonusCount(user)).toBe(1);
  });

  it('pays nothing to an account that existed before the pairing', async () => {
    const user = await signup(-60_000);
    await pair(user);
    await grantOpenclawSignupBonus(user, PLUGIN);
    expect(await bonusCount(user)).toBe(0);
  });

  it('pays nothing to an account that failed signup validation', async () => {
    const user = await signup(60_000, false);
    await pair(user);
    await grantOpenclawSignupBonus(user, PLUGIN);
    expect(await bonusCount(user)).toBe(0);
  });

  it.each([
    { platform: 'kiloclaw', method: 'plugin' },
    { platform: 'openclaw', method: 'api' },
  ] as const)('pays nothing for a $platform $method scan', async source => {
    const user = await signup(60_000);
    await pair(user);
    await grantOpenclawSignupBonus(user, source);
    expect(await bonusCount(user)).toBe(0);
  });
});
