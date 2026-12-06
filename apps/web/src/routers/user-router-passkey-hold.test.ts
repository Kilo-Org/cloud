import { beforeEach, describe, expect, it } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { device_sessions, kilocode_users, passkey_credentials } from '@kilocode/db/schema';
import type { User } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { getUserFromSessionForCredentialIssuance } from '@kilocode/web-shared/lib/user/server';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createNativeCallerForUser, createSessionCallerForUser } from '@/routers/test-utils';
import { mintPasskeyManagementAuthorization } from '@/lib/auth/passkey-management';
import type * as DrizzleModule from '@kilocode/web-shared/lib/drizzle';
import type * as WebAuthorityHoldModule from '@kilocode/web-shared/lib/uts-bff/web-authority-hold';

jest.mock('@kilocode/web-shared/lib/email', () => {
  const actual = jest.requireActual('@kilocode/web-shared/lib/email');
  return {
    ...actual,
    sendPasskeyRemovedEmail: jest.fn(async () => ({ sent: true })),
  };
});

jest.mock('@kilocode/web-shared/lib/notifications-worker-client', () => ({
  refreshGlanceableScope: jest.fn(),
  dispatchAccountSecurityPush: jest.fn(async () => true),
}));

jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/user/server'),
  getUserFromSessionForCredentialIssuance: jest.fn(),
}));

// Every enrolled account answers the passkey-removal authorizers below. The real hold adds a UTS
// round trip between the plan and apply callbacks; the stand-in keeps both callbacks, which carry
// the authorizers under test, and drops the round trip.
jest.mock('@kilocode/web-shared/lib/uts-bff/web-authority-hold', () => {
  const actual = jest.requireActual<typeof WebAuthorityHoldModule>(
    '@kilocode/web-shared/lib/uts-bff/web-authority-hold'
  );
  const drizzle = jest.requireActual<typeof DrizzleModule>('@kilocode/web-shared/lib/drizzle');
  type Mutation = {
    plan: (tx: unknown) => Promise<unknown>;
    apply: (tx: unknown) => Promise<{ value: unknown }>;
  };
  return {
    ...actual,
    requiresWebAuthorityHold: jest.fn(async () => true),
    runHeldWebAuthorityMutation: jest.fn(async (mutation: Mutation) =>
      drizzle.db.transaction(async (tx: unknown) => {
        if (!(await mutation.plan(tx))) return null;
        return (await mutation.apply(tx)).value;
      })
    ),
  };
});

const mockSession = jest.mocked(getUserFromSessionForCredentialIssuance);

const DAY_MS = 86_400_000;

let owner: User;

beforeAll(async () => {
  owner = await insertTestUser();
});

beforeEach(async () => {
  mockSession.mockReset();
  await db
    .update(kilocode_users)
    .set({ account_deletion_requested_at: null, blocked_at: null, blocked_reason: null })
    .where(eq(kilocode_users.id, owner.id));
  await db.delete(passkey_credentials).where(eq(passkey_credentials.kilo_user_id, owner.id));
});

async function stampDeletionRequested(daysAgo: number) {
  await db
    .update(kilocode_users)
    .set({
      account_deletion_requested_at: new Date(Date.now() - daysAgo * DAY_MS).toISOString(),
    })
    .where(eq(kilocode_users.id, owner.id));
}

async function insertPasskey() {
  const [row] = await db
    .insert(passkey_credentials)
    .values({
      kilo_user_id: owner.id,
      credential_id: `credential-${randomUUID()}`,
      public_key: 'cose-public-key-bytes',
      name: 'Work laptop',
    })
    .returning({ id: passkey_credentials.id });
  return row.id;
}

async function insertNativeSession() {
  const [row] = await db
    .insert(device_sessions)
    .values({ kilo_user_id: owner.id })
    .returning({ id: device_sessions.id });
  return row.id;
}

async function storedPasskeys() {
  return db
    .select()
    .from(passkey_credentials)
    .where(eq(passkey_credentials.kilo_user_id, owner.id));
}

describe('passkey removal while Web holds the account authority', () => {
  it.each([
    ['a deletion request support can still act on', 1],
    ['a request inside the hold', 13],
  ])('refuses a native grant while the account holds %s', async (_label, daysAgo) => {
    const row = await insertPasskey();
    const deviceSessionId = await insertNativeSession();
    const caller = await createNativeCallerForUser(owner.id, deviceSessionId);
    const grant = await mintPasskeyManagementAuthorization({
      userId: owner.id,
      binding: { kind: 'device-session', deviceSessionId: deviceSessionId },
      operation: 'remove',
    });
    await stampDeletionRequested(daysAgo);

    await expect(
      caller.user.deletePasskey({ id: row, managementAuthorization: grant.token })
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    expect(await storedPasskeys()).toHaveLength(1);
  });

  it('removes a passkey with a native grant once the deletion hold has expired', async () => {
    const row = await insertPasskey();
    const deviceSessionId = await insertNativeSession();
    const caller = await createNativeCallerForUser(owner.id, deviceSessionId);
    const grant = await mintPasskeyManagementAuthorization({
      userId: owner.id,
      binding: { kind: 'device-session', deviceSessionId: deviceSessionId },
      operation: 'remove',
    });
    await stampDeletionRequested(15);

    await expect(
      caller.user.deletePasskey({ id: row, managementAuthorization: grant.token })
    ).resolves.toEqual({ success: true });
    expect(await storedPasskeys()).toHaveLength(0);
  });

  it('refuses a browser session while the account holds a deletion request', async () => {
    const row = await insertPasskey();
    await stampDeletionRequested(1);
    mockSession.mockResolvedValue({
      user: owner,
      authFailedResponse: null,
      webSessionId: 'test-web-session',
      webSessionPepper: null,
    });

    const caller = await createSessionCallerForUser(owner.id);
    await expect(caller.user.deletePasskey({ id: row })).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
    });
    expect(await storedPasskeys()).toHaveLength(1);
  });

  it('refuses a UTS browser session while the account holds a deletion request', async () => {
    const row = await insertPasskey();
    await stampDeletionRequested(1);
    mockSession.mockResolvedValue({
      user: owner,
      authFailedResponse: null,
      browserSessionFamily: 'uts',
      webSessionId: 'test-web-session',
      webSessionPepper: null,
    });

    const caller = await createSessionCallerForUser(owner.id, { browserSessionFamily: 'uts' });
    await expect(caller.user.deletePasskey({ id: row })).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
    });
    expect(await storedPasskeys()).toHaveLength(1);
  });

  it('removes a passkey from a UTS browser session once the deletion hold has expired', async () => {
    const row = await insertPasskey();
    await stampDeletionRequested(15);
    mockSession.mockResolvedValue({
      user: owner,
      authFailedResponse: null,
      browserSessionFamily: 'uts',
      webSessionId: 'test-web-session',
      webSessionPepper: null,
    });

    const caller = await createSessionCallerForUser(owner.id, { browserSessionFamily: 'uts' });
    await expect(caller.user.deletePasskey({ id: row })).resolves.toEqual({ success: true });
    expect(await storedPasskeys()).toHaveLength(0);
  });

  it('refuses a UTS browser session whose pepper no longer matches the account row', async () => {
    const rotated = await insertTestUser({ web_session_pepper: 'new-pepper' });
    const [passkey] = await db
      .insert(passkey_credentials)
      .values({
        kilo_user_id: rotated.id,
        credential_id: `credential-${randomUUID()}`,
        public_key: 'cose-public-key-bytes',
        name: 'Work laptop',
      })
      .returning({ id: passkey_credentials.id });
    mockSession.mockResolvedValue({
      user: rotated,
      authFailedResponse: null,
      browserSessionFamily: 'uts',
      webSessionId: 'test-web-session',
      webSessionPepper: 'old-pepper',
    });

    const caller = await createSessionCallerForUser(rotated.id, {
      browserSessionFamily: 'uts',
      webSessionPepper: 'old-pepper',
    });
    await expect(caller.user.deletePasskey({ id: passkey.id })).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
    });
    const stored = await db
      .select()
      .from(passkey_credentials)
      .where(eq(passkey_credentials.kilo_user_id, rotated.id));
    expect(stored).toHaveLength(1);
  });

  it('removes a passkey from a browser session once the deletion hold has expired', async () => {
    const row = await insertPasskey();
    await stampDeletionRequested(15);
    mockSession.mockResolvedValue({
      user: owner,
      authFailedResponse: null,
      webSessionId: 'test-web-session',
      webSessionPepper: null,
    });

    const caller = await createSessionCallerForUser(owner.id);
    await expect(caller.user.deletePasskey({ id: row })).resolves.toEqual({ success: true });
    expect(await storedPasskeys()).toHaveLength(0);
  });
});
