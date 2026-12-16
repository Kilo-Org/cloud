/* eslint-disable drizzle/enforce-delete-with-where */
import { eq } from 'drizzle-orm';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { github_signing_key_cleanups } from '@kilocode/db/schema';
import {
  completeGitHubSigningKeyCleanup,
  enqueueGitHubSigningKeyCleanup,
  processGitHubSigningKeyCleanups,
} from './signing-key-cleanup';
import { GitHubSigningKeyKmsError } from './signing-key-kms';

const KEY_ARN_1 = 'arn:aws:kms:us-east-1:111122223333:key/11111111-2222-4333-8444-555555555555';
const KEY_ARN_2 = 'arn:aws:kms:us-east-1:111122223333:key/22222222-2222-4333-8444-555555555555';
const mockKms = {
  createKey: jest.fn(),
  scheduleKeyDeletion: jest.fn<Promise<'scheduled' | 'already_unavailable'>, [string]>(),
};

jest.mock('./signing-key-kms', () => ({
  GitHubSigningKeyKmsError: class GitHubSigningKeyKmsError extends Error {
    constructor(
      readonly code: string,
      readonly retryable: boolean
    ) {
      super(code);
      this.name = 'GitHubSigningKeyKmsError';
    }
  },
  getGitHubSigningKeyManager: () => mockKms,
}));

afterEach(async () => {
  mockKms.scheduleKeyDeletion.mockReset();
  await db.delete(github_signing_key_cleanups);
});

describe('GitHub signing key cleanup outbox (simulated KMS manager)', () => {
  it('processes due rows, removes terminal rows, and backs off retryable failures', async () => {
    await enqueueGitHubSigningKeyCleanup(db, KEY_ARN_1, 'replaced');
    await enqueueGitHubSigningKeyCleanup(db, KEY_ARN_2, 'removed');
    const now = new Date(Date.now() + 60_000);
    mockKms.scheduleKeyDeletion.mockImplementation(async keyArn => {
      if (keyArn === KEY_ARN_1) return 'scheduled';
      throw new GitHubSigningKeyKmsError('ThrottlingException', true);
    });

    const summary = await processGitHubSigningKeyCleanups({ now });
    expect(summary).toEqual({
      processed: 2,
      scheduled: 1,
      alreadyUnavailable: 0,
      failed: 1,
    });
    const remaining = await db.select().from(github_signing_key_cleanups);
    expect(remaining).toHaveLength(1);
    expect(remaining[0]).toMatchObject({
      kms_key_arn: KEY_ARN_2,
      attempts: 1,
      reason: 'removed',
    });
    expect(new Date(remaining[0].next_attempt_at).getTime()).toBeGreaterThan(now.getTime());
  });

  it('backs off retryable failures from 1 hour to a 24 hour cap', async () => {
    const HOUR_MS = 60 * 60 * 1000;
    await enqueueGitHubSigningKeyCleanup(db, KEY_ARN_1, 'replaced');
    mockKms.scheduleKeyDeletion.mockRejectedValue(
      new GitHubSigningKeyKmsError('ThrottlingException', true)
    );

    const first = new Date(Date.now() + 60_000);
    await processGitHubSigningKeyCleanups({ now: first });
    let [row] = await db.select().from(github_signing_key_cleanups);
    expect(row.attempts).toBe(1);
    expect(new Date(row.next_attempt_at).getTime() - first.getTime()).toBe(1 * HOUR_MS);

    const second = new Date(first.getTime() + HOUR_MS);
    await processGitHubSigningKeyCleanups({ now: second });
    [row] = await db.select().from(github_signing_key_cleanups);
    expect(row.attempts).toBe(2);
    expect(new Date(row.next_attempt_at).getTime() - second.getTime()).toBe(2 * HOUR_MS);

    const later = new Date(second.getTime() + 24 * HOUR_MS);
    await db
      .update(github_signing_key_cleanups)
      .set({ attempts: 40, next_attempt_at: later.toISOString() })
      .where(eq(github_signing_key_cleanups.kms_key_arn, KEY_ARN_1));
    await processGitHubSigningKeyCleanups({ now: later });
    [row] = await db.select().from(github_signing_key_cleanups);
    expect(row.attempts).toBe(41);
    expect(new Date(row.next_attempt_at).getTime() - later.getTime()).toBe(24 * HOUR_MS);
  });

  it('deletes rows whose KMS key is already unavailable or gone', async () => {
    await enqueueGitHubSigningKeyCleanup(db, KEY_ARN_1, 'revoked');
    await enqueueGitHubSigningKeyCleanup(db, KEY_ARN_2, 'abandoned');
    mockKms.scheduleKeyDeletion.mockImplementation(async keyArn => {
      if (keyArn === KEY_ARN_1) return 'already_unavailable';
      throw new GitHubSigningKeyKmsError('NotFoundException', false);
    });

    const summary = await processGitHubSigningKeyCleanups({
      now: new Date(Date.now() + 60_000),
    });
    expect(summary).toEqual({
      processed: 2,
      scheduled: 0,
      alreadyUnavailable: 2,
      failed: 0,
    });
    await expect(db.select().from(github_signing_key_cleanups)).resolves.toEqual([]);
  });

  it('completes an immediate cleanup and deletes its outbox row only on success', async () => {
    await enqueueGitHubSigningKeyCleanup(db, KEY_ARN_1, 'replaced');
    mockKms.scheduleKeyDeletion.mockRejectedValueOnce(
      new GitHubSigningKeyKmsError('AccessDeniedException', true)
    );
    await expect(completeGitHubSigningKeyCleanup(KEY_ARN_1)).resolves.toBe(false);
    await expect(
      db
        .select()
        .from(github_signing_key_cleanups)
        .where(eq(github_signing_key_cleanups.kms_key_arn, KEY_ARN_1))
    ).resolves.toHaveLength(1);

    mockKms.scheduleKeyDeletion.mockResolvedValueOnce('scheduled');
    await expect(completeGitHubSigningKeyCleanup(KEY_ARN_1)).resolves.toBe(true);
    await expect(db.select().from(github_signing_key_cleanups)).resolves.toEqual([]);
  });
});
