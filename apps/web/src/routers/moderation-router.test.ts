import { TRPCError } from '@trpc/server';
import { eq } from 'drizzle-orm';

import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  content_moderation_reports,
  user_github_app_tokens,
  user_moderation_blocks,
  user_moderation_mutes,
  user_terms_acceptances,
} from '@kilocode/db/schema';
import {
  CURRENT_UGC_TERMS_VERSION,
  MODERATION_APPEAL_STATUS,
  MODERATION_APPEAL_STATUSES,
  MODERATION_CONTENT_TARGET_KINDS,
  MODERATION_REASON,
  MODERATION_REASONS,
  MODERATION_SURFACE,
  MODERATION_SURFACES,
  MODERATION_TARGET_KIND,
  MODERATION_TARGET_KINDS,
  MODERATION_TRIAGE_STATUS,
  MODERATION_TRIAGE_STATUSES,
  UGC_AGE_POSTURE,
} from '@kilocode/app-shared/moderation';
import { createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { createCallerForRouter } from '@/routers/router-test-caller';
import { moderationRouter } from './moderation-router';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import type { User } from '@kilocode/db/schema';

const testRouter = createTRPCRouter({ moderation: moderationRouter });

let user: User;

describe('moderation shared contract', () => {
  it('keeps the canonical moderation wire values stable', () => {
    expect(UGC_AGE_POSTURE).toBe('13_plus');
    expect(MODERATION_TRIAGE_STATUS).toEqual({
      received: 'received',
      open: 'open',
      actioned: 'actioned',
      rejected: 'rejected',
    });
    expect(MODERATION_TRIAGE_STATUSES).toEqual(['received', 'open', 'actioned', 'rejected']);
    expect(MODERATION_APPEAL_STATUS).toEqual({
      none: 'none',
      submitted: 'submitted',
      accepted: 'accepted',
      rejected: 'rejected',
    });
    expect(MODERATION_APPEAL_STATUSES).toEqual(['none', 'submitted', 'accepted', 'rejected']);
    expect(MODERATION_SURFACE).toEqual({
      ai_output: 'ai_output',
      pr_discussion_content: 'pr_discussion_content',
      pr_discussion_user: 'pr_discussion_user',
    });
    expect(MODERATION_SURFACES).toEqual([
      'ai_output',
      'pr_discussion_content',
      'pr_discussion_user',
    ]);
    expect(MODERATION_TARGET_KIND).toEqual({
      message: 'message',
      comment: 'comment',
      user: 'user',
    });
    expect(MODERATION_TARGET_KINDS).toEqual(['message', 'comment', 'user']);
    expect(MODERATION_CONTENT_TARGET_KINDS).toEqual(['message', 'comment']);
    expect(MODERATION_REASON).toEqual({
      harmful: 'harmful',
      illegal: 'illegal',
      harassment: 'harassment',
      spam: 'spam',
      other: 'other',
    });
    expect(MODERATION_REASONS).toEqual(['harmful', 'illegal', 'harassment', 'spam', 'other']);
  });
});

describe('moderation-router', () => {
  beforeAll(async () => {
    user = await insertTestUser({
      google_user_email: 'moderation-router@example.com',
      google_user_name: 'Moderation Router User',
    });
  });

  afterEach(async () => {
    await db
      .delete(content_moderation_reports)
      .where(eq(content_moderation_reports.kilo_user_id, user.id));
    await db
      .delete(user_moderation_blocks)
      .where(eq(user_moderation_blocks.blocker_user_id, user.id));
    await db
      .delete(user_moderation_mutes)
      .where(eq(user_moderation_mutes.blocker_user_id, user.id));
    await db.delete(user_terms_acceptances).where(eq(user_terms_acceptances.kilo_user_id, user.id));
    await db.delete(user_github_app_tokens).where(eq(user_github_app_tokens.kilo_user_id, user.id));
  });

  it('reports content and returns a receipt with received triage', async () => {
    const caller = await createCallerForRouter(testRouter, user.id);

    const result = await caller.moderation.reportContent({
      surface: 'ai_output',
      targetKind: 'message',
      targetId: 'msg-123',
      modelId: 'openai/gpt-4.1',
      sessionId: 'ses_abc',
      reason: 'other',
      context: { platform: 'mobile', storefront: 'apple' },
    });

    expect(result).toEqual({ receiptId: expect.any(String), triageStatus: 'received' });

    const [row] = await db
      .select()
      .from(content_moderation_reports)
      .where(eq(content_moderation_reports.receipt_id, result.receiptId));
    expect(row).toBeDefined();
    expect(row.kilo_user_id).toBe(user.id);
    expect(row.target_kind).toBe('message');
    expect(row.target_id).toBe('msg-123');
    expect(row.context_json).toEqual({ platform: 'mobile', storefront: 'apple' });
  });

  it('allows a duplicate report of the same target with a new receipt', async () => {
    const caller = await createCallerForRouter(testRouter, user.id);
    const input = {
      surface: 'pr_discussion_content' as const,
      targetKind: 'comment' as const,
      targetId: '12345',
      reason: 'spam' as const,
      context: { platform: 'mobile' },
    };

    const first = await caller.moderation.reportContent(input);
    const second = await caller.moderation.reportContent(input);

    expect(second.receiptId).not.toBe(first.receiptId);
    expect(second.triageStatus).toBe('received');

    const rows = await db
      .select()
      .from(content_moderation_reports)
      .where(eq(content_moderation_reports.target_id, '12345'));
    expect(rows).toHaveLength(2);
  });

  it('rejects a reportContent target kind reserved for reportUser', async () => {
    const caller = await createCallerForRouter(testRouter, user.id);

    await expect(
      caller.moderation.reportContent({
        surface: 'ai_output',
        targetKind: MODERATION_TARGET_KIND.user as never,
        targetId: 'user-1',
        reason: MODERATION_REASON.other,
        context: { platform: 'mobile' },
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  it('rejects a report whose context carries a body key', async () => {
    const caller = await createCallerForRouter(testRouter, user.id);

    await expect(
      caller.moderation.reportContent({
        surface: 'ai_output',
        targetKind: 'message',
        targetId: 'msg-456',
        reason: 'other',
        // @ts-expect-error — `body` is not an allowed context key.
        context: { platform: 'mobile', body: 'secret message text' },
      })
    ).rejects.toBeInstanceOf(TRPCError);
  });

  it('refuses metadata longer than the declared maximum', async () => {
    const caller = await createCallerForRouter(testRouter, user.id);
    const base = {
      surface: 'ai_output' as const,
      targetKind: 'message' as const,
      targetId: 'msg-123',
      reason: 'other' as const,
      context: { platform: 'mobile' },
    };

    const oversizedCalls = [
      () => caller.moderation.reportContent({ ...base, targetId: 't'.repeat(256) }),
      () => caller.moderation.reportContent({ ...base, modelId: 'm'.repeat(201) }),
      () => caller.moderation.reportContent({ ...base, sessionId: 's'.repeat(256) }),
      () => caller.moderation.reportContent({ ...base, context: { platform: 'p'.repeat(65) } }),
      () =>
        caller.moderation.reportContent({
          ...base,
          context: { platform: 'mobile', storefront: 'f'.repeat(65) },
        }),
      () => caller.moderation.reportUser({ targetId: 'u'.repeat(256), reason: 'other' }),
    ];

    for (const call of oversizedCalls) {
      await expect(call()).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    }

    const rows = await db
      .select()
      .from(content_moderation_reports)
      .where(eq(content_moderation_reports.kilo_user_id, user.id));
    expect(rows).toHaveLength(0);
  });

  it('accepts metadata at the declared maximum', async () => {
    const caller = await createCallerForRouter(testRouter, user.id);
    const targetId = 't'.repeat(255);
    const modelId = 'm'.repeat(200);
    const sessionId = 's'.repeat(255);
    const platform = 'p'.repeat(64);
    const storefront = 'f'.repeat(64);

    const { receiptId } = await caller.moderation.reportContent({
      surface: 'ai_output',
      targetKind: 'message',
      targetId,
      modelId,
      sessionId,
      reason: 'other',
      context: { platform, storefront },
    });

    const [row] = await db
      .select()
      .from(content_moderation_reports)
      .where(eq(content_moderation_reports.receipt_id, receiptId));
    expect(row.target_id).toBe(targetId);
    expect(row.model_id).toBe(modelId);
    expect(row.session_id).toBe(sessionId);
    expect(row.context_json).toEqual({ platform, storefront });

    const nulled = await caller.moderation.reportContent({
      surface: 'ai_output',
      targetKind: 'message',
      targetId: 'msg-null',
      modelId: null,
      sessionId: null,
      reason: 'other',
      context: { platform: 'mobile' },
    });
    const [nullRow] = await db
      .select()
      .from(content_moderation_reports)
      .where(eq(content_moderation_reports.receipt_id, nulled.receiptId));
    expect(nullRow.model_id).toBeNull();
    expect(nullRow.session_id).toBeNull();
    expect(nullRow.context_json).toEqual({ platform: 'mobile' });
  });

  it('rejects blocking the caller own GitHub login', async () => {
    await db.insert(user_github_app_tokens).values({
      kilo_user_id: user.id,
      github_app_type: 'standard',
      github_user_id: '101',
      github_login: 'octocat',
      access_token_encrypted: 'opaque-access-envelope',
      access_token_expires_at: '2030-01-01T00:00:00.000Z',
      refresh_token_encrypted: 'opaque-refresh-envelope',
      refresh_token_expires_at: '2030-01-01T00:00:00.000Z',
    });

    const caller = await createCallerForRouter(testRouter, user.id);

    await expect(caller.moderation.blockUser({ githubLogin: 'octocat' })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
  });

  it('rejects blocking the caller own GitHub login with different casing', async () => {
    await db.insert(user_github_app_tokens).values({
      kilo_user_id: user.id,
      github_app_type: 'standard',
      github_user_id: '102',
      github_login: 'octocat',
      access_token_encrypted: 'opaque-access-envelope',
      access_token_expires_at: '2030-01-01T00:00:00.000Z',
      refresh_token_encrypted: 'opaque-refresh-envelope',
      refresh_token_expires_at: '2030-01-01T00:00:00.000Z',
    });

    const caller = await createCallerForRouter(testRouter, user.id);

    await expect(caller.moderation.blockUser({ githubLogin: 'OctoCat' })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
  });

  it('deduplicates a block whose login differs only in casing', async () => {
    const caller = await createCallerForRouter(testRouter, user.id);

    await caller.moderation.blockUser({ githubLogin: 'Alice' });
    await caller.moderation.blockUser({ githubLogin: 'alice' });

    const hidden = await caller.moderation.listHiddenUsers();
    expect(hidden.blockedLogins).toEqual(['alice']);
  });

  it('blocks and mutes other logins and lists hidden users', async () => {
    const caller = await createCallerForRouter(testRouter, user.id);

    await caller.moderation.blockUser({ githubLogin: 'alice' });
    await caller.moderation.muteUser({ githubLogin: 'bob' });

    const hidden = await caller.moderation.listHiddenUsers();
    expect(hidden.blockedLogins).toEqual(['alice']);
    expect(hidden.mutedLogins).toEqual(['bob']);

    await caller.moderation.unblockUser({ githubLogin: 'alice' });
    await caller.moderation.unmuteUser({ githubLogin: 'bob' });

    const after = await caller.moderation.listHiddenUsers();
    expect(after.blockedLogins).toEqual([]);
    expect(after.mutedLogins).toEqual([]);
  });

  it('rejects accepting a non-current terms version', async () => {
    const caller = await createCallerForRouter(testRouter, user.id);

    await expect(
      caller.moderation.acceptTerms({ version: 'stale-version', agePosture: UGC_AGE_POSTURE })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  it('accepts the current terms and reports terms status', async () => {
    const caller = await createCallerForRouter(testRouter, user.id);

    const before = await caller.moderation.getTermsStatus();
    expect(before).toEqual({
      currentVersion: CURRENT_UGC_TERMS_VERSION,
      acceptedVersion: null,
      accepted: false,
      agePosture: null,
    });

    await caller.moderation.acceptTerms({
      version: CURRENT_UGC_TERMS_VERSION,
      agePosture: UGC_AGE_POSTURE,
    });

    const after = await caller.moderation.getTermsStatus();
    expect(after).toEqual({
      currentVersion: CURRENT_UGC_TERMS_VERSION,
      acceptedVersion: CURRENT_UGC_TERMS_VERSION,
      accepted: true,
      agePosture: UGC_AGE_POSTURE,
    });
  });

  it('submits an appeal only for an actioned or rejected report', async () => {
    const caller = await createCallerForRouter(testRouter, user.id);
    const { receiptId } = await caller.moderation.reportContent({
      surface: 'ai_output',
      targetKind: 'message',
      targetId: 'msg-789',
      reason: 'other',
      context: { platform: 'mobile' },
    });

    // A still-`received` or `open` report cannot be appealed.
    await expect(caller.moderation.appealReport({ receiptId })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    await db
      .update(content_moderation_reports)
      .set({ triage_status: 'open' })
      .where(eq(content_moderation_reports.receipt_id, receiptId));
    await expect(caller.moderation.appealReport({ receiptId })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });

    await db
      .update(content_moderation_reports)
      .set({ triage_status: 'actioned' })
      .where(eq(content_moderation_reports.receipt_id, receiptId));

    const result = await caller.moderation.appealReport({ receiptId });
    expect(result).toEqual({ appealStatus: 'submitted' });

    // A report that already has an appeal cannot be appealed again.
    await expect(caller.moderation.appealReport({ receiptId })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });

    const receipt = await caller.moderation.getReportReceipt({ receiptId });
    expect(receipt).toEqual({
      receiptId,
      targetKind: 'message',
      reason: 'other',
      triageStatus: 'actioned',
      appealStatus: 'submitted',
    });
  });

  it('hides a receipt from a non-reporter', async () => {
    const otherUser = await insertTestUser();
    const caller = await createCallerForRouter(testRouter, user.id);
    const { receiptId } = await caller.moderation.reportContent({
      surface: 'ai_output',
      targetKind: 'message',
      targetId: 'msg-999',
      reason: 'other',
      context: { platform: 'mobile' },
    });

    const otherCaller = await createCallerForRouter(testRouter, otherUser.id);
    await expect(otherCaller.moderation.getReportReceipt({ receiptId })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });

  describe('moderation.listReportReceipts', () => {
    const extraUserIds: string[] = [];

    afterEach(async () => {
      for (const userId of extraUserIds.splice(0)) {
        await db
          .delete(content_moderation_reports)
          .where(eq(content_moderation_reports.kilo_user_id, userId));
      }
    });

    /**
     * Inserts a report row with a fixed `created_at`, so the ordering under test
     * is decided by the given values rather than by insert time.
     */
    async function insertReport(input: {
      userId: string;
      createdAt: string;
      targetId: string;
      targetKind?: string;
      reason?: string;
      triageStatus?: string;
      appealStatus?: string;
    }): Promise<string> {
      const [row] = await db
        .insert(content_moderation_reports)
        .values({
          kilo_user_id: input.userId,
          surface: 'ai_output',
          target_kind: input.targetKind ?? 'message',
          target_id: input.targetId,
          reason: input.reason ?? 'other',
          created_at: input.createdAt,
          ...(input.triageStatus === undefined ? {} : { triage_status: input.triageStatus }),
          ...(input.appealStatus === undefined ? {} : { appeal_status: input.appealStatus }),
        })
        .returning({ receiptId: content_moderation_reports.receipt_id });
      return row.receiptId;
    }

    it('lists the caller own receipts newest first', async () => {
      const caller = await createCallerForRouter(testRouter, user.id);
      const oldest = await insertReport({
        userId: user.id,
        createdAt: '2026-01-01T00:00:00.000Z',
        targetId: 'msg-oldest',
        triageStatus: 'actioned',
        appealStatus: 'submitted',
      });
      const middle = await insertReport({
        userId: user.id,
        createdAt: '2026-02-01T00:00:00.000Z',
        targetId: 'msg-middle',
        targetKind: 'comment',
        reason: 'spam',
      });
      const newest = await insertReport({
        userId: user.id,
        createdAt: '2026-03-01T00:00:00.000Z',
        targetId: 'msg-newest',
        reason: 'harassment',
      });

      const page = await caller.moderation.listReportReceipts({});

      expect(
        page.items.map(item => ({
          receiptId: item.receiptId,
          targetKind: item.targetKind,
          reason: item.reason,
          createdAt: new Date(item.createdAt).toISOString(),
          triageStatus: item.triageStatus,
          appealStatus: item.appealStatus,
        }))
      ).toEqual([
        {
          receiptId: newest,
          targetKind: 'message',
          reason: 'harassment',
          createdAt: '2026-03-01T00:00:00.000Z',
          triageStatus: 'received',
          appealStatus: 'none',
        },
        {
          receiptId: middle,
          targetKind: 'comment',
          reason: 'spam',
          createdAt: '2026-02-01T00:00:00.000Z',
          triageStatus: 'received',
          appealStatus: 'none',
        },
        {
          receiptId: oldest,
          targetKind: 'message',
          reason: 'other',
          createdAt: '2026-01-01T00:00:00.000Z',
          triageStatus: 'actioned',
          appealStatus: 'submitted',
        },
      ]);
      expect(page.nextCursor).toBeNull();
    });

    it('returns the older receipt from a cursor page without repeating the first page', async () => {
      const caller = await createCallerForRouter(testRouter, user.id);
      const oldest = await insertReport({
        userId: user.id,
        createdAt: '2026-01-01T00:00:00.000Z',
        targetId: 'msg-oldest',
        targetKind: 'comment',
        reason: 'spam',
      });
      const middle = await insertReport({
        userId: user.id,
        createdAt: '2026-02-01T00:00:00.000Z',
        targetId: 'msg-middle',
      });
      const newest = await insertReport({
        userId: user.id,
        createdAt: '2026-03-01T00:00:00.000Z',
        targetId: 'msg-newest',
      });

      const first = await caller.moderation.listReportReceipts({ limit: 2 });
      expect(first.items.map(item => item.receiptId)).toEqual([newest, middle]);
      if (!first.nextCursor) throw new Error('expected a next cursor for a partial page');

      const second = await caller.moderation.listReportReceipts({
        cursor: first.nextCursor,
        limit: 2,
      });
      expect(second.items.map(item => item.receiptId)).toEqual([oldest]);
      expect(second.nextCursor).toBeNull();

      const newestItem = first.items.find(item => item.receiptId === newest);
      if (!newestItem) throw new Error('expected the newest row on the first page');
      expect(second.items[0]).toMatchObject({
        receiptId: oldest,
        targetKind: 'comment',
        reason: 'spam',
      });
      expect(second.items[0]?.targetKind).not.toBe(newestItem.targetKind);
      expect(second.items[0]?.reason).not.toBe(newestItem.reason);

      const firstPageIds = new Set(first.items.map(item => item.receiptId));
      expect(second.items.filter(item => firstPageIds.has(item.receiptId))).toEqual([]);
    });

    it('pages receipts that share a timestamp without repeating or skipping one', async () => {
      const caller = await createCallerForRouter(testRouter, user.id);
      const sharedCreatedAt = '2026-03-01T00:00:00.000000Z';
      const firstInserted = await insertReport({
        userId: user.id,
        createdAt: sharedCreatedAt,
        targetId: 'msg-tie-a',
      });
      const secondInserted = await insertReport({
        userId: user.id,
        createdAt: sharedCreatedAt,
        targetId: 'msg-tie-b',
      });
      const thirdInserted = await insertReport({
        userId: user.id,
        createdAt: sharedCreatedAt,
        targetId: 'msg-tie-c',
      });

      // The keyset breaks ties on the row `id`, which is a random uuid unrelated
      // to `receipt_id`, so read the row ids to derive the expected page order.
      const rows = await db
        .select({
          id: content_moderation_reports.id,
          receiptId: content_moderation_reports.receipt_id,
        })
        .from(content_moderation_reports)
        .where(eq(content_moderation_reports.kilo_user_id, user.id));
      const expectedOrder = rows
        .slice()
        .sort((a, b) => (a.id < b.id ? 1 : a.id > b.id ? -1 : 0))
        .map(row => row.receiptId);
      expect(expectedOrder.slice().sort()).toEqual(
        [firstInserted, secondInserted, thirdInserted].sort()
      );

      const firstPage = await caller.moderation.listReportReceipts({ limit: 2 });
      expect(firstPage.items).toHaveLength(2);
      if (!firstPage.nextCursor) throw new Error('expected a next cursor for a partial page');

      const secondPage = await caller.moderation.listReportReceipts({
        cursor: firstPage.nextCursor,
        limit: 2,
      });

      const combinedIds = [...firstPage.items, ...secondPage.items].map(item => item.receiptId);
      expect(combinedIds).toEqual(expectedOrder);
      expect(new Set(combinedIds).size).toBe(combinedIds.length);
      expect(secondPage.nextCursor).toBeNull();
    });

    it('never returns another user receipt', async () => {
      const otherUser = await insertTestUser();
      extraUserIds.push(otherUser.id);
      const caller = await createCallerForRouter(testRouter, user.id);
      const otherCaller = await createCallerForRouter(testRouter, otherUser.id);

      const mine = await insertReport({
        userId: user.id,
        createdAt: '2026-01-02T00:00:00.000Z',
        targetId: 'msg-mine',
      });
      const theirs = await insertReport({
        userId: otherUser.id,
        createdAt: '2026-01-03T00:00:00.000Z',
        targetId: 'msg-theirs',
      });

      const myPage = await caller.moderation.listReportReceipts({});
      expect(myPage.items.map(item => item.receiptId)).toEqual([mine]);
      expect(myPage.nextCursor).toBeNull();

      const theirPage = await otherCaller.moderation.listReportReceipts({});
      expect(theirPage.items.map(item => item.receiptId)).toEqual([theirs]);
      expect(theirPage.nextCursor).toBeNull();
    });

    it('rejects a malformed cursor', async () => {
      const caller = await createCallerForRouter(testRouter, user.id);

      await expect(
        caller.moderation.listReportReceipts({ cursor: 'not-a-cursor' })
      ).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: 'Invalid report receipt cursor.',
      });

      await expect(
        caller.moderation.listReportReceipts({ cursor: '2026-01-01 00:00:00+00|not-a-uuid' })
      ).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: 'Invalid report receipt cursor.',
      });
    });

    it('rejects a cursor whose timestamp Postgres would refuse to parse', async () => {
      const caller = await createCallerForRouter(testRouter, user.id);
      const rowId = '8f14e45f-4a1a-4d3c-9b0e-2c6d5a7f1b93';
      // JavaScript parses all three: `0` and `12` as years, and `2026-02-30` by
      // rolling into March. Postgres rejects the impossible day.
      const rejectedTimestamps = ['0', '12', '2026-02-30 00:00:00+00'];

      for (const createdAt of rejectedTimestamps) {
        await expect(
          caller.moderation.listReportReceipts({ cursor: `${createdAt}|${rowId}` })
        ).rejects.toMatchObject({
          code: 'BAD_REQUEST',
          message: 'Invalid report receipt cursor.',
        });
      }
    });

    it('returns an empty page when the caller has no reports', async () => {
      const caller = await createCallerForRouter(testRouter, user.id);

      await expect(caller.moderation.listReportReceipts({})).resolves.toEqual({
        items: [],
        nextCursor: null,
      });
    });
  });
});
