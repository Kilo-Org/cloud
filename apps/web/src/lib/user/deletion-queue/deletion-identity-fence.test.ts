import {
  UserDeletionCloudSubjectResolution,
  UserDeletionRequestStatus,
} from '@kilocode/db/schema-types';
import { user_deletion_requests } from '@kilocode/db/schema';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import {
  authPassesDeletionFence,
  assertNoActiveDeletionFence,
} from '@/lib/user/deletion-queue/deletion-identity-fence';
import { hmacDeletionEmail } from '@/lib/user/deletion-queue/deletion-hmac';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import { captureException } from '@sentry/nextjs';

jest.mock('@sentry/nextjs', () => ({
  captureException: jest.fn(),
}));

describe('deletion identity fence', () => {
  beforeEach(async () => {
    await cleanupDbForTest();
  });

  afterEach(() => {
    globalThis.__kilocodeServerSecretRead = undefined;
    jest.restoreAllMocks();
    jest.mocked(captureException).mockClear();
  });

  it('blocks auth when an active deletion covers the email', async () => {
    const user = await insertTestUser({ google_user_email: 'fenced@example.com' });
    await db.insert(user_deletion_requests).values({
      user_id: user.id,
      status: UserDeletionRequestStatus.InProgress,
      target_email: user.google_user_email,
      target_email_hmac: await hmacDeletionEmail(user.google_user_email.toLowerCase()),
      cloud_subject_resolution: UserDeletionCloudSubjectResolution.CurrentUser,
    });

    await expect(assertNoActiveDeletionFence({ email: user.google_user_email })).rejects.toThrow(
      /active user deletion/
    );
    await expect(authPassesDeletionFence({ email: user.google_user_email })).resolves.toBe(false);
  });

  it('checks active deletion by user ID even when the incoming email is different', async () => {
    const user = await insertTestUser({ google_user_email: 'fenced-id@example.com' });
    await db.insert(user_deletion_requests).values({
      user_id: user.id,
      status: UserDeletionRequestStatus.InProgress,
      target_email: user.google_user_email,
      target_email_hmac: await hmacDeletionEmail(user.google_user_email),
      cloud_subject_resolution: UserDeletionCloudSubjectResolution.CurrentUser,
    });

    await expect(
      authPassesDeletionFence({ email: 'different@example.com', userId: user.id })
    ).resolves.toBe(false);
  });

  it.each([undefined, 'malformed-key'])('blocks auth for a missing or malformed key', async key => {
    jest.replaceProperty(process, 'env', { ...process.env });
    if (key === undefined) delete process.env.USER_DELETION_AUDIT_HMAC_KEY;
    else process.env.USER_DELETION_AUDIT_HMAC_KEY = key;
    const select = jest.fn(() => {
      throw new Error('the database must not be queried');
    });

    await expect(
      authPassesDeletionFence({ email: 'anyone@example.com', executor: { select } })
    ).resolves.toBe(false);
    expect(select).not.toHaveBeenCalled();
  });

  it.each(['missing', 'not_granted', 'denied', 'unavailable'])(
    'blocks auth when the selected reader reports %s',
    async reason => {
      const readError = Object.assign(new Error('synthetic read error with private details'), {
        reason,
      });
      installServerSecretRead(async () => {
        throw readError;
      });
      const select = jest.fn(() => {
        throw new Error('the database must not be queried');
      });

      await expect(
        authPassesDeletionFence({
          email: 'anyone@example.com',
          userId: 'other-user',
          executor: { select },
        })
      ).resolves.toBe(false);
      expect(select).not.toHaveBeenCalled();
      expect(captureException).toHaveBeenCalledWith(
        new Error('Deletion fence credential unavailable'),
        {
          tags: { source: 'deletion-identity-fence' },
        }
      );
    }
  );

  it('lets auth continue when the fence lookup throws unexpectedly', async () => {
    await expect(
      authPassesDeletionFence({
        email: 'anyone@example.com',
        executor: {
          select: () => {
            throw new Error('relation "user_deletion_requests" does not exist');
          },
        } as never,
      })
    ).resolves.toBe(true);
  });
});
