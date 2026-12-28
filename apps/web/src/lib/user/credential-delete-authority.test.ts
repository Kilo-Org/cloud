import '@/tests/setup/mock-device-session-realtime';

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/config.server'),
  APPLE_CLIENT_ID: 'web-client',
  APPLE_APP_BUNDLE_ID: '',
}));
jest.mock('@/lib/auth/apple-jwks', () => ({
  ...jest.requireActual('@/lib/auth/apple-jwks'),
  verifyAppleJwtWithJwks: jest.fn(),
}));
jest.mock('@/lib/bot/state', () => ({ getBotState: jest.fn(() => ({})) }));
const mockPurgeKiloUserLinks = jest.fn(async (..._args: unknown[]) => 0);
jest.mock('@/lib/bot-identity', () => ({
  purgeKiloUserLinks: (...args: unknown[]) => mockPurgeKiloUserLinks(...args),
}));
// The real hold reserves, re-plans and commits against the database; only the UTS round trip is a
// stand-in that prepares every request.
jest.mock('@kilocode/web-shared/lib/uts-bff/web-authority-hold', () => {
  const actual = jest.requireActual<typeof WebAuthorityHoldModule>(
    '@kilocode/web-shared/lib/uts-bff/web-authority-hold'
  );
  return {
    ...actual,
    runHeldWebAuthorityMutation: jest.fn(
      (mutation: Parameters<typeof actual.runHeldWebAuthorityMutation>[0]) =>
        actual.runHeldWebAuthorityMutation(mutation, {
          ready: async () => true,
          command: async (action, request) => ({
            outcome: action === 'prepare' ? 'prepared' : 'committed',
            intent_id: request.intent_id,
            batch_digest: 'b'.repeat(64),
            applied_count: 0,
          }),
          cancel: async () => null,
          effect: async () => true,
        })
    ),
  };
});

import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import type jwt from 'jsonwebtoken';
import { and, eq, inArray } from 'drizzle-orm';
import { clearUtsCopyFixtures } from '@/tests/helpers/uts-copy-fixtures';
import { z } from 'zod';
import {
  external_side_effect_outbox,
  kilocode_users,
  passkey_credentials,
  user_auth_provider,
  uts_web_authority_intents,
  uts_web_authority_outbox,
  uts_web_authority_versions,
} from '@kilocode/db/schema';
import type { User } from '@kilocode/db/schema';
import { botIdentityPurgeOutboxId } from '@kilocode/db/external-side-effect-outbox';
import { createSoftDeletedBlockedReason } from '@kilocode/db/user-soft-delete';
import type * as WebAuthorityHoldModule from '@kilocode/web-shared/lib/uts-bff/web-authority-hold';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { withWebAuthorityWriter } from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { verifyAppleJwtWithJwks } from '@/lib/auth/apple-jwks';
import { deletePasskey, removeHeldPasskey } from '@/lib/auth/passkey';
import { POST as appleNotification } from '@/app/api/auth/apple-notifications/route';
import {
  anonymizeCloudUserData,
  settleWorkosMethod,
  softDeleteUser,
  unlinkAuthProviderFromUser,
} from '@/lib/user';
import { resetAccountToMagicLink } from '@/lib/user/account-recovery';

const subjects: string[] = [];

afterEach(async () => {
  const done = subjects.splice(0);
  if (done.length === 0) return;
  await db
    .delete(uts_web_authority_intents)
    .where(inArray(uts_web_authority_intents.subject, done));
  // Keyed by subject: a deleted account's import row no longer carries its user id.
  await clearUtsCopyFixtures(done);
});

type Mode = 'unheld' | 'held';

async function withAuthority<T>(mode: Mode, work: () => Promise<T>) {
  const previous = process.env;
  process.env = {
    ...previous,
    UTS_BROWSER_SESSIONS: 'on',
    UTS_WEB_AUTHORITY_HOLD: mode === 'held' ? 'on' : 'off',
  };
  try {
    return await work();
  } finally {
    process.env = previous;
  }
}

const credentialIdOf = (userId: string) => Buffer.from(userId).toString('base64url');

const APPLE_LINKED_AT = '2023-11-14T22:13:19.000Z';
const APPLE_EVENT_TIME = 1_700_000_000;

async function seedAccount(mode: Mode) {
  const user = await insertTestUser({ google_user_email: `guard-${randomUUID()}@example.com` });
  subjects.push(user.id);
  await db.insert(user_auth_provider).values([
    {
      kilo_user_id: user.id,
      provider: 'google',
      provider_account_id: `google-${user.id}`,
      email: user.google_user_email,
      avatar_url: '',
    },
    {
      kilo_user_id: user.id,
      provider: 'github',
      provider_account_id: `github-${user.id}`,
      email: `someone-else-${user.id}@example.net`,
      avatar_url: '',
    },
    {
      kilo_user_id: user.id,
      provider: 'apple',
      provider_account_id: `apple-${user.id}`,
      email: user.google_user_email,
      avatar_url: '',
      created_at: APPLE_LINKED_AT,
    },
  ]);
  await db.insert(passkey_credentials).values({
    kilo_user_id: user.id,
    credential_id: credentialIdOf(user.id),
    public_key: 'public-key',
  });
  if (mode === 'held') {
    await db
      .insert(uts_web_authority_versions)
      .values({ stream: 'user', subject: user.id, source_version: 40, hold_required: true });
  }
  return user;
}

async function methodsOf(userId: string) {
  const rows = await db
    .select({ provider: user_auth_provider.provider })
    .from(user_auth_provider)
    .where(eq(user_auth_provider.kilo_user_id, userId));
  return rows.map(row => row.provider).sort();
}

async function passkeysOf(userId: string) {
  return db
    .select({ id: passkey_credentials.id })
    .from(passkey_credentials)
    .where(eq(passkey_credentials.kilo_user_id, userId));
}

/** The authority effects the deleting transaction handed UTS for the subject. */
async function effectsOf(mode: Mode, subject: string): Promise<unknown[]> {
  if (mode === 'unheld') {
    return db
      .select({ kind: uts_web_authority_outbox.kind, body: uts_web_authority_outbox.body })
      .from(uts_web_authority_outbox)
      .where(eq(uts_web_authority_outbox.subject, subject));
  }
  const intents = await db
    .select({ request: uts_web_authority_intents.request })
    .from(uts_web_authority_intents)
    .where(
      and(
        eq(uts_web_authority_intents.subject, subject),
        eq(uts_web_authority_intents.phase, 'committed')
      )
    );
  return intents.flatMap(({ request }) => committedRequest.parse(request).effects);
}

const committedRequest = z.object({ effects: z.array(z.unknown()) });

function effect(kind: string, body: Record<string, unknown>) {
  return expect.objectContaining({ kind, body: expect.objectContaining(body) });
}

function appleRevocation(sub: string) {
  // The app-wide `jsonwebtoken` augmentation requires kiloUserId/version on JwtPayload, which
  // Apple's payload does not carry.
  const payload = {
    events: JSON.stringify({ type: 'consent-revoked', sub, event_time: APPLE_EVENT_TIME }),
  } as unknown as jwt.JwtPayload;
  jest.mocked(verifyAppleJwtWithJwks).mockResolvedValue(payload);
  const form = new FormData();
  form.set('payload', 'apple-jwt');
  return new NextRequest('http://localhost/api/auth/apple-notifications', {
    method: 'POST',
    body: form,
  });
}

function settleUnprovenWorkosClaim(user: User) {
  return withWebAuthorityWriter(tx =>
    settleWorkosMethod(
      tx,
      user,
      {
        google_user_email: user.google_user_email,
        google_user_name: 'SSO User',
        google_user_image_url: '',
        hosted_domain: 'example.com',
        provider: 'workos',
        provider_account_id: `workos-${user.id}`,
        organization_id: 'org_1',
        connection_id: 'conn_1',
      },
      { workosConnectionId: 'conn_1', hashOpenAiIdentity: id => id }
    )
  );
}

describe.each<Mode>(['unheld', 'held'])('%s Web credential delete hands UTS its effect', mode => {
  it('provider unlink removes the identity in UTS', async () => {
    const user = await seedAccount(mode);

    await expect(
      withAuthority(mode, () => unlinkAuthProviderFromUser(user.id, 'github'))
    ).resolves.toMatchObject({ success: true });

    expect(await methodsOf(user.id)).toEqual(['apple', 'google']);
    expect(await effectsOf(mode, user.id)).toContainEqual(
      effect('credential-removal', {
        credential: { kind: 'identity', provider: 'github', provider_subject: `github-${user.id}` },
      })
    );
  });

  it('passkey delete removes the passkey in UTS', async () => {
    const user = await seedAccount(mode);
    const credentialId = credentialIdOf(user.id);

    await withAuthority(mode, () =>
      mode === 'held'
        ? removeHeldPasskey({ userId: user.id, credentialId, authorize: async () => true })
        : deletePasskey(user.id, credentialId)
    );

    expect(await passkeysOf(user.id)).toEqual([]);
    expect(await effectsOf(mode, user.id)).toContainEqual(
      effect('credential-removal', { credential: { kind: 'passkey', credential_id: credentialId } })
    );
  });

  it('Apple revocation removes the Apple identity in UTS', async () => {
    const user = await seedAccount(mode);

    const response = await withAuthority(mode, () =>
      appleNotification(appleRevocation(`apple-${user.id}`))
    );

    expect(response.status).toBe(200);
    expect(await methodsOf(user.id)).toEqual(['github', 'google']);
    expect(await effectsOf(mode, user.id)).toContainEqual(
      effect('credential-removal', {
        credential: { kind: 'identity', provider: 'apple', provider_subject: `apple-${user.id}` },
      })
    );
  });

  it('admin reset to magic link resets the credentials in UTS', async () => {
    const user = await seedAccount(mode);

    await withAuthority(mode, () => resetAccountToMagicLink(user.id));

    expect(await methodsOf(user.id)).toEqual(['email']);
    expect(await passkeysOf(user.id)).toEqual([]);
    expect(await effectsOf(mode, user.id)).toContainEqual(
      effect('credential-reset', { primary_email: user.google_user_email })
    );
  });

  it('account soft delete revokes the account in UTS', async () => {
    const user = await seedAccount(mode);

    await withAuthority(mode, () => softDeleteUser(user.id));

    expect(await methodsOf(user.id)).toEqual([]);
    expect(await passkeysOf(user.id)).toEqual([]);
    expect(await effectsOf(mode, user.id)).toContainEqual(
      effect('revoke', { reason: 'account_deleted' })
    );
  });
});

describe('held account deletion skipped by its plan', () => {
  it('records a bot-identity purge marker when cleanup fails without a committed marker', async () => {
    const user = await seedAccount('held');
    await db
      .update(kilocode_users)
      .set({ blocked_reason: createSoftDeletedBlockedReason() })
      .where(eq(kilocode_users.id, user.id));
    mockPurgeKiloUserLinks.mockRejectedValueOnce(new Error('synthetic redis failure'));
    try {
      await withAuthority('held', () => expect(softDeleteUser(user.id)).resolves.toBeUndefined());

      const markers = await db
        .select()
        .from(external_side_effect_outbox)
        .where(
          and(
            eq(external_side_effect_outbox.operation, 'purge_bot_identity_links'),
            eq(external_side_effect_outbox.invitation_id, botIdentityPurgeOutboxId(user.id))
          )
        );
      expect(markers).toEqual([
        expect.objectContaining({
          status: 'pending',
          payload: { userId: user.id },
        }),
      ]);
    } finally {
      await db
        .delete(external_side_effect_outbox)
        .where(eq(external_side_effect_outbox.invitation_id, botIdentityPurgeOutboxId(user.id)));
    }
  });
});

describe('unheld account-wide Web credential delete hands UTS its effect', () => {
  it('WorkOS relink of an unproven claim replaces every method and passkey in UTS', async () => {
    const user = await seedAccount('unheld');

    await withAuthority('unheld', () => settleUnprovenWorkosClaim(user));

    expect(await methodsOf(user.id)).toEqual(['workos']);
    expect(await passkeysOf(user.id)).toEqual([]);
    expect(await effectsOf('unheld', user.id)).toContainEqual(
      effect('workos-relink', { provider_subject: `workos-${user.id}`, delete_passkeys: true })
    );
  });

  it('account erasure from the deletion queue revokes the account in UTS', async () => {
    const user = await seedAccount('unheld');

    await withAuthority('unheld', () =>
      withWebAuthorityWriter(tx => anonymizeCloudUserData(tx, user.id))
    );

    expect(await methodsOf(user.id)).toEqual([]);
    expect(await passkeysOf(user.id)).toEqual([]);
    expect(await effectsOf('unheld', user.id)).toContainEqual(
      effect('revoke', { reason: 'account_deleted' })
    );
  });
});
