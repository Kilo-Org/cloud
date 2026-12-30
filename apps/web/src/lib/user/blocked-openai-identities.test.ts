import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { blocked_openai_identities, user_auth_provider, type User } from '@kilocode/db/schema';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { withWebAuthorityWriter } from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  createOrUpdateUser,
  getUserAuthProviders,
  linkAuthProviderToUser,
  settleWorkosMethod,
  softDeleteUser,
  unlinkAuthProviderFromUser,
} from '@/lib/user';
import { isRetryableRecoveryError, resetAccountToMagicLink } from './account-recovery';
import {
  assertOpenAiIdentitiesReservable,
  prepareOpenAiIdentityHasher,
} from './blocked-openai-identities';
import { DeletionHmacCredentialUnavailableError } from './deletion-queue/deletion-hmac';

const refused = { success: false, error: 'ACCOUNT-ALREADY-LINKED' };

beforeEach(async () => {
  await cleanupDbForTest();
  await db.execute(sql`TRUNCATE ${blocked_openai_identities}`);
});

function chatGptMethod() {
  return {
    provider: 'openai' as const,
    provider_account_id: `https://auth.openai.com#${randomUUID()}`,
    email: `chatgpt-${randomUUID()}@example.com`,
    avatar_url: '',
    display_name: null,
    hosted_domain: null,
  };
}

async function accountWithChatGpt() {
  const user = await insertTestUser();
  const method = chatGptMethod();
  await db.insert(user_auth_provider).values([
    {
      kilo_user_id: user.id,
      provider: 'google',
      provider_account_id: `google-${user.id}`,
      email: user.google_user_email,
      avatar_url: '',
    },
    { ...method, kilo_user_id: user.id },
  ]);
  return { user, method };
}

const link = (user: User, method: ReturnType<typeof chatGptMethod>) =>
  linkAuthProviderToUser({ ...method, kilo_user_id: user.id });

const removals: [string, (user: User) => Promise<unknown>][] = [
  ['unlinking', user => unlinkAuthProviderFromUser(user.id, 'openai')],
  ['a sign-in reset', user => resetAccountToMagicLink(user.id)],
  [
    'an enterprise SSO settlement',
    async user => {
      const hashOpenAiIdentity = await prepareOpenAiIdentityHasher();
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
          },
          { workosConnectionId: 'conn_1', hashOpenAiIdentity }
        )
      );
    },
  ],
];

it.each(removals)('keeps a ChatGPT identity with its account after %s', async (_name, remove) => {
  const { user, method } = await accountWithChatGpt();
  await remove(user);
  expect((await getUserAuthProviders(user.id)).map(row => row.provider)).not.toContain('openai');

  const other = await insertTestUser();
  await expect(link(other, method)).resolves.toEqual(refused);
  await expect(
    createOrUpdateUser(
      {
        provider: method.provider,
        provider_account_id: method.provider_account_id,
        google_user_email: `changed-${randomUUID()}@example.com`,
        google_user_name: 'Test user',
        google_user_image_url: '',
        hosted_domain: null,
      },
      undefined,
      true
    )
  ).resolves.toMatchObject(refused);

  await expect(link(user, method)).resolves.toMatchObject({ success: true });
});

it('keeps the owner through repeated unlinks and lets it switch ChatGPT accounts', async () => {
  const { user, method } = await accountWithChatGpt();
  await unlinkAuthProviderFromUser(user.id, 'openai');
  await link(user, method);
  await unlinkAuthProviderFromUser(user.id, 'openai');

  await expect(link(user, chatGptMethod())).resolves.toMatchObject({ success: true });
  const other = await insertTestUser();
  await expect(link(other, method)).resolves.toEqual(refused);
});

it('drops the user reference and refuses every past identity after deletion', async () => {
  const { user, method: first } = await accountWithChatGpt();
  await unlinkAuthProviderFromUser(user.id, 'openai');
  const second = chatGptMethod();
  await link(user, second);

  await softDeleteUser(user.id);

  const reservations = await db.select().from(blocked_openai_identities);
  expect(reservations.map(row => row.kilo_user_id)).toEqual([null, null]);
  const other = await insertTestUser();
  await expect(link(other, first)).resolves.toEqual(refused);
  await expect(link(other, second)).resolves.toEqual(refused);
});

it('keeps the link and does not spend the approval when the key is unavailable', async () => {
  const { user } = await accountWithChatGpt();
  const consumeApproval = jest.fn(async () => null);
  const env = jest.replaceProperty(process, 'env', {
    ...process.env,
    USER_DELETION_AUDIT_HMAC_KEY: '',
  });
  try {
    await expect(
      unlinkAuthProviderFromUser(user.id, 'openai', { consumeApproval })
    ).resolves.toMatchObject({ success: false, error: { code: 'SERVICE_UNAVAILABLE' } });
  } finally {
    env.restore();
  }
  expect(consumeApproval).not.toHaveBeenCalled();
  expect((await getUserAuthProviders(user.id)).map(row => row.provider)).toContain('openai');
});

it('serializes an unlink with a concurrent link on another account', async () => {
  const { user, method } = await accountWithChatGpt();
  const other = await insertTestUser();
  const [unlinked, linked] = await Promise.all([
    unlinkAuthProviderFromUser(user.id, 'openai'),
    link(other, method),
  ]);
  expect(unlinked).toMatchObject({ success: true });
  expect(linked).toEqual(refused);
  const owners = await db
    .select({ id: user_auth_provider.kilo_user_id })
    .from(user_auth_provider)
    .where(eq(user_auth_provider.provider_account_id, method.provider_account_id));
  expect(owners).toEqual([]);
});

it('refuses deletion and a sign-in reset without the key only when ChatGPT is linked', async () => {
  const { user } = await accountWithChatGpt();
  const unlinked = await insertTestUser();
  const env = jest.replaceProperty(process, 'env', {
    ...process.env,
    USER_DELETION_AUDIT_HMAC_KEY: '',
  });
  try {
    const hashIdentity = await prepareOpenAiIdentityHasher();
    await expect(assertOpenAiIdentitiesReservable(unlinked.id, hashIdentity)).resolves.toBe(
      undefined
    );
    await expect(softDeleteUser(user.id)).rejects.toThrow(DeletionHmacCredentialUnavailableError);
    const reset = await resetAccountToMagicLink(user.id).catch((error: unknown) => error);
    expect(isRetryableRecoveryError(reset)).toBe(true);
  } finally {
    env.restore();
  }
  expect((await getUserAuthProviders(user.id)).map(row => row.provider)).toContain('openai');
});
