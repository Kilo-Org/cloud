/* eslint-disable drizzle/enforce-delete-with-where */
import { eq } from 'drizzle-orm';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { github_signing_key_cleanups, user_github_app_tokens } from '@kilocode/db/schema';
import {
  completeGitHubSigningKeyCleanup,
  enqueueGitHubSigningKeyCleanup,
  processGitHubSigningKeyCleanups,
} from './signing-key-cleanup';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { GitHubSigningKeyKmsError } from './signing-key-kms';

const KEY_ARN_1 = 'arn:aws:kms:us-east-1:111122223333:key/11111111-2222-4333-8444-555555555555';
const KEY_ARN_2 = 'arn:aws:kms:us-east-1:111122223333:key/22222222-2222-4333-8444-555555555555';
const mockKms = {
  createKey: jest.fn(),
  scheduleKeyDeletion: jest.fn<Promise<'scheduled' | 'already_unavailable'>, [string]>(),
};

jest.mock('./signing-key-kms', () => ({
  GitHubSigningKeyKmsError: class GitHubSigningKeyKmsError extends Error {
    constructor(readonly code: string) {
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
      throw new GitHubSigningKeyKmsError('ThrottlingException');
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
      new GitHubSigningKeyKmsError('ThrottlingException')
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

  it('leaves unattempted rows due when the cleanup deadline passes', async () => {
    await enqueueGitHubSigningKeyCleanup(db, KEY_ARN_1, 'removed');
    await enqueueGitHubSigningKeyCleanup(db, KEY_ARN_2, 'removed');
    const now = new Date(Date.now() + 60_000);
    const deadlineMs = now.getTime() + 60_000;
    const clock = jest.spyOn(Date, 'now').mockReturnValue(now.getTime());
    mockKms.scheduleKeyDeletion.mockImplementationOnce(async () => {
      clock.mockReturnValue(deadlineMs);
      throw new GitHubSigningKeyKmsError('ThrottlingException');
    });

    try {
      await expect(processGitHubSigningKeyCleanups({ now, deadlineMs })).resolves.toEqual({
        processed: 1,
        scheduled: 0,
        alreadyUnavailable: 0,
        failed: 1,
      });
      expect(mockKms.scheduleKeyDeletion).toHaveBeenCalledTimes(1);
      const rows = await db.select().from(github_signing_key_cleanups);
      const attemptedArn = mockKms.scheduleKeyDeletion.mock.calls[0][0];
      expect(rows.find(row => row.kms_key_arn === attemptedArn)?.attempts).toBe(1);
      const unattempted = rows.find(row => row.kms_key_arn !== attemptedArn);
      expect(unattempted?.attempts).toBe(0);
      expect(Date.parse(unattempted?.next_attempt_at ?? '')).toBeLessThanOrEqual(now.getTime());
    } finally {
      clock.mockRestore();
    }
  });

  it('deletes rows whose KMS key is already unavailable or gone', async () => {
    await enqueueGitHubSigningKeyCleanup(db, KEY_ARN_1, 'revoked');
    await enqueueGitHubSigningKeyCleanup(db, KEY_ARN_2, 'abandoned');
    mockKms.scheduleKeyDeletion.mockResolvedValue('already_unavailable');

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

  it.each(['WebIdentityRejected', 'InvalidKeyAdminRole', 'KmsKeyNotAllowed'])(
    'preserves and retries a cleanup after %s',
    async code => {
      await enqueueGitHubSigningKeyCleanup(db, KEY_ARN_1, 'replaced');
      mockKms.scheduleKeyDeletion.mockRejectedValueOnce(new GitHubSigningKeyKmsError(code));
      const now = new Date(Date.now() + 60_000);

      await expect(processGitHubSigningKeyCleanups({ now })).resolves.toMatchObject({
        failed: 1,
        alreadyUnavailable: 0,
      });
      await expect(db.select().from(github_signing_key_cleanups)).resolves.toEqual([
        expect.objectContaining({ kms_key_arn: KEY_ARN_1, attempts: 1 }),
      ]);

      mockKms.scheduleKeyDeletion.mockResolvedValueOnce('scheduled');
      const retryAt = new Date(now.getTime() + 60 * 60 * 1000);
      await expect(processGitHubSigningKeyCleanups({ now: retryAt })).resolves.toMatchObject({
        scheduled: 1,
        failed: 0,
      });
      await expect(db.select().from(github_signing_key_cleanups)).resolves.toEqual([]);
    }
  );

  it('protects an active key even if it was queued as abandoned', async () => {
    const user = await insertTestUser();
    const now = new Date(Date.now() + 60_000);
    await db.insert(user_github_app_tokens).values({
      kilo_user_id: user.id,
      github_app_type: 'standard',
      credential_source: 'provided_token',
      github_user_id: '42',
      github_login: 'octocat',
      access_token_encrypted: 'test-envelope',
      signing_key_version: 1,
      signing_key_kms_key_arn: KEY_ARN_1,
      signing_public_key: 'test-public-key',
      signing_key_updated_at: now.toISOString(),
    });
    try {
      await enqueueGitHubSigningKeyCleanup(db, KEY_ARN_1, 'abandoned');
      await expect(completeGitHubSigningKeyCleanup(KEY_ARN_1)).resolves.toBe(false);
      await expect(processGitHubSigningKeyCleanups({ now })).resolves.toMatchObject({
        failed: 1,
        scheduled: 0,
      });
      expect(mockKms.scheduleKeyDeletion).not.toHaveBeenCalled();
    } finally {
      await db
        .delete(user_github_app_tokens)
        .where(eq(user_github_app_tokens.kilo_user_id, user.id));
    }
  });

  it('completes an immediate cleanup and deletes its outbox row only on success', async () => {
    await enqueueGitHubSigningKeyCleanup(db, KEY_ARN_1, 'replaced');
    mockKms.scheduleKeyDeletion.mockRejectedValueOnce(
      new GitHubSigningKeyKmsError('AccessDeniedException')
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

  it('bounds cleanup concurrency and processes more rows than the worker pool', async () => {
    const ROW_COUNT = 12;
    const arns = Array.from(
      { length: ROW_COUNT },
      (_, i) =>
        `arn:aws:kms:us-east-1:111122223333:key/${String(i).padStart(8, '0')}-2222-4333-8444-555555555555`
    );
    for (const arn of arns) {
      await enqueueGitHubSigningKeyCleanup(db, arn, 'replaced');
    }
    const releases: Array<() => void> = [];
    const callWaiters: Array<{ count: number; resolve: () => void }> = [];
    let started = 0;
    let inFlight = 0;
    let peakInFlight = 0;
    let resolveFirstCall: (() => void) | undefined;
    const firstCall = new Promise<void>(resolve => {
      resolveFirstCall = resolve;
    });
    function waitForStartedCalls(count: number): Promise<void> {
      if (started >= count) return Promise.resolve();
      return new Promise(resolve => callWaiters.push({ count, resolve }));
    }
    mockKms.scheduleKeyDeletion.mockImplementation(async () => {
      started += 1;
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      resolveFirstCall?.();
      resolveFirstCall = undefined;
      for (let i = callWaiters.length - 1; i >= 0; i -= 1) {
        if (started >= callWaiters[i].count) {
          callWaiters[i].resolve();
          callWaiters.splice(i, 1);
        }
      }
      await new Promise<void>(resolve => releases.push(resolve));
      inFlight -= 1;
      return 'scheduled';
    });

    const now = new Date(Date.now() + 60_000);
    const tracked = processGitHubSigningKeyCleanups({ now });
    const trackedSettled = tracked.then(
      () => undefined,
      () => undefined
    );
    try {
      await firstCall;
      await new Promise(resolve => setImmediate(resolve));
      expect(mockKms.scheduleKeyDeletion).toHaveBeenCalledTimes(8);
      expect(inFlight).toBe(8);
      expect(peakInFlight).toBe(8);

      while (releases.length > 0) releases.shift()?.();
      await waitForStartedCalls(ROW_COUNT);
      await new Promise(resolve => setImmediate(resolve));
      expect(inFlight).toBe(ROW_COUNT - 8);
      expect(mockKms.scheduleKeyDeletion).toHaveBeenCalledTimes(ROW_COUNT);

      while (releases.length > 0) releases.shift()?.();
      await expect(tracked).resolves.toEqual({
        processed: ROW_COUNT,
        scheduled: ROW_COUNT,
        alreadyUnavailable: 0,
        failed: 0,
      });
      expect(peakInFlight).toBe(8);
      expect(mockKms.scheduleKeyDeletion).toHaveBeenCalledTimes(ROW_COUNT);
      await expect(db.select().from(github_signing_key_cleanups)).resolves.toEqual([]);
    } finally {
      let settled = false;
      void trackedSettled.then(() => {
        settled = true;
      });
      while (!settled) {
        while (releases.length > 0) releases.shift()?.();
        await new Promise(resolve => setImmediate(resolve));
      }
    }
  });

  it('batches abandoned key in-use lookups and skips them when unused', async () => {
    const now = new Date(Date.now() + 60_000);
    await enqueueGitHubSigningKeyCleanup(db, KEY_ARN_1, 'abandoned');
    await enqueueGitHubSigningKeyCleanup(db, KEY_ARN_2, 'abandoned');
    mockKms.scheduleKeyDeletion.mockResolvedValue('scheduled');
    const selectSpy = jest.spyOn(db, 'select');
    try {
      await processGitHubSigningKeyCleanups({ now });
      expect(selectSpy).toHaveBeenCalledTimes(2);

      selectSpy.mockClear();
      await enqueueGitHubSigningKeyCleanup(db, KEY_ARN_1, 'replaced');
      await processGitHubSigningKeyCleanups({ now: new Date(now.getTime() + 60_000) });
      expect(selectSpy).toHaveBeenCalledTimes(1);
    } finally {
      selectSpy.mockRestore();
    }
  });

  it('batches terminal deletions and groups failure updates by backoff tier', async () => {
    const arns = Array.from(
      { length: 7 },
      (_, i) =>
        `arn:aws:kms:us-east-1:111122223333:key/${String(i).padStart(8, '0')}-3333-4333-8444-555555555555`
    );
    const failureAttempts = new Map([
      [arns[2], 0],
      [arns[3], 0],
      [arns[4], 1],
      [arns[5], 2],
      [arns[6], 6],
    ]);
    for (const arn of arns) {
      await enqueueGitHubSigningKeyCleanup(
        db,
        arn,
        failureAttempts.has(arn) ? 'removed' : 'revoked'
      );
    }
    for (const [arn, attempts] of failureAttempts) {
      await db
        .update(github_signing_key_cleanups)
        .set({ attempts })
        .where(eq(github_signing_key_cleanups.kms_key_arn, arn));
    }
    mockKms.scheduleKeyDeletion.mockImplementation(async arn => {
      if (failureAttempts.has(arn)) {
        throw new GitHubSigningKeyKmsError('ThrottlingException');
      }
      return 'scheduled';
    });

    const deleteSpy = jest.spyOn(db, 'delete');
    const updateSpy = jest.spyOn(db, 'update');
    try {
      const now = new Date(Date.now() + 60_000);
      await expect(processGitHubSigningKeyCleanups({ now })).resolves.toEqual({
        processed: 7,
        scheduled: 2,
        alreadyUnavailable: 0,
        failed: 5,
      });
      expect(deleteSpy).toHaveBeenCalledTimes(1);
      expect(updateSpy).toHaveBeenCalledTimes(4);

      const remaining = await db.select().from(github_signing_key_cleanups);
      const byArn = new Map(remaining.map(row => [row.kms_key_arn, row]));
      expect(byArn.get(arns[2])?.attempts).toBe(1);
      expect(byArn.get(arns[3])?.attempts).toBe(1);
      expect(byArn.get(arns[4])?.attempts).toBe(2);
      expect(byArn.get(arns[5])?.attempts).toBe(3);
      expect(byArn.get(arns[6])?.attempts).toBe(7);
    } finally {
      deleteSpy.mockRestore();
      updateSpy.mockRestore();
    }
  });
});
