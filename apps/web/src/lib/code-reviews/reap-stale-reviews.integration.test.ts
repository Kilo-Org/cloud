import { readFileSync } from 'node:fs';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  analytics_event_outbox,
  cloud_agent_code_review_attempts,
  cloud_agent_code_reviews,
  operation_ledgers,
  platform_integrations,
  type User,
} from '@kilocode/db/schema';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { admitOperation } from '@kilocode/db/operation-ledger';

import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  reapStaleCodeReviews,
  REAP_STALE_REVIEW_HOURS,
  staleReviewCondition,
} from './reap-stale-reviews';

const REPO = `test-org/reap-stale-${Date.now()}`;

/**
 * Runs the reaper against the real test database, unlike the unit suite, whose
 * drizzle mock swallows the WHERE clauses. This is what pins the parts only the
 * database can prove: the staleness predicate, and that the optimistic-lock
 * claim matches a microsecond-precision `updated_at` written by DB-side now()
 * after a select/bind round trip. If a driver or ORM upgrade ever changes
 * timestamp parsing precision, this suite fails instead of every reap silently
 * claiming nothing.
 */
describe('reapStaleCodeReviews against the database', () => {
  let user: User;
  const createdReviewIds: string[] = [];

  beforeAll(async () => {
    user = await insertTestUser();
  });

  afterAll(async () => {
    if (createdReviewIds.length > 0) {
      await db
        .delete(cloud_agent_code_reviews)
        .where(inArray(cloud_agent_code_reviews.id, createdReviewIds));
    }
    await db.delete(analytics_event_outbox).where(sql`true`);
    await db.delete(operation_ledgers).where(sql`true`);
  });

  async function insertReview(
    params: { status: string; hoursOld: number },
    overrides: Partial<typeof cloud_agent_code_reviews.$inferInsert> = {}
  ): Promise<string> {
    // Timestamps come from DB-side now() so they carry microsecond precision,
    // like every defaultNow()/`$onUpdateFn` row in production. App-side ISO
    // strings would only exercise the easy millisecond case.
    const age = sql.raw(`now() - interval '${params.hoursOld} hours'`);
    const [row] = await db
      .insert(cloud_agent_code_reviews)
      .values({
        owned_by_user_id: user.id,
        repo_full_name: REPO,
        pr_number: Math.floor(Math.random() * 1_000_000),
        pr_url: 'https://github.com/test-org/reap-stale/pull/1',
        pr_title: 'Reap integration fixture',
        pr_author: 'test-author',
        base_ref: 'main',
        head_ref: 'feature',
        head_sha: 'a'.repeat(40),
        platform: 'github',
        status: params.status,
        created_at: age as never,
        updated_at: age as never,
        ...overrides,
      })
      .returning({ id: cloud_agent_code_reviews.id });
    createdReviewIds.push(row.id);
    return row.id;
  }

  it('claims a stale pending review and leaves a fresh one alone', async () => {
    const staleId = await insertReview({ status: 'pending', hoursOld: 72 });
    const freshId = await insertReview({ status: 'pending', hoursOld: 1 });

    const summary = await reapStaleCodeReviews(500);

    const [staleRow] = await db
      .select()
      .from(cloud_agent_code_reviews)
      .where(eq(cloud_agent_code_reviews.id, staleId));
    expect(staleRow.status).toBe('failed');
    expect(staleRow.terminal_reason).toBe('abandoned');
    expect(staleRow.completed_at).not.toBeNull();

    const [freshRow] = await db
      .select()
      .from(cloud_agent_code_reviews)
      .where(eq(cloud_agent_code_reviews.id, freshId));
    expect(freshRow.status).toBe('pending');
    expect(freshRow.terminal_reason).toBeNull();

    expect(summary.terminalized).toBeGreaterThanOrEqual(1);
    // The fresh row is under the threshold, so it must not appear in the
    // remaining-depth count either.
    expect(summary.remaining).toBe(0);
  });

  it('closes the review’s own non-terminal attempts with it', async () => {
    const reviewId = await insertReview({ status: 'running', hoursOld: 72 });
    await db.insert(cloud_agent_code_review_attempts).values({
      code_review_id: reviewId,
      attempt_number: 1,
      status: 'running',
    });

    await reapStaleCodeReviews(500);

    const attempts = await db
      .select()
      .from(cloud_agent_code_review_attempts)
      .where(eq(cloud_agent_code_review_attempts.code_review_id, reviewId));
    expect(attempts).toHaveLength(1);
    expect(attempts[0].status).toBe('failed');
    expect(attempts[0].terminal_reason).toBe('abandoned');
  });

  it('does not reselect rows it already terminalized', async () => {
    const staleAgeHours = REAP_STALE_REVIEW_HOURS + 24;
    const reviewId = await insertReview({ status: 'queued', hoursOld: staleAgeHours });

    await reapStaleCodeReviews(500);
    const [terminalizedRow] = await db
      .select()
      .from(cloud_agent_code_reviews)
      .where(eq(cloud_agent_code_reviews.id, reviewId));
    expect(terminalizedRow.status).toBe('failed');

    // Age the terminalized row past the staleness threshold so the selection
    // predicate, not a fresh timestamp, is what keeps it out of a later run.
    const age = sql.raw(`now() - interval '${staleAgeHours} hours'`);
    await db
      .update(cloud_agent_code_reviews)
      .set({
        started_at: age as never,
        updated_at: age as never,
        completed_at: age as never,
      })
      .where(eq(cloud_agent_code_reviews.id, reviewId));
    const [agedRow] = await db
      .select({
        status: cloud_agent_code_reviews.status,
        updated_at: cloud_agent_code_reviews.updated_at,
        completed_at: cloud_agent_code_reviews.completed_at,
        isPastStalenessCutoff: sql<boolean>`COALESCE(
          ${cloud_agent_code_reviews.started_at},
          ${cloud_agent_code_reviews.updated_at},
          ${cloud_agent_code_reviews.created_at}
        ) < now() - interval '${sql.raw(String(REAP_STALE_REVIEW_HOURS))} hours'`,
      })
      .from(cloud_agent_code_reviews)
      .where(eq(cloud_agent_code_reviews.id, reviewId));

    // If the row were not actually aged past the cutoff, a later run would skip
    // it on timestamp alone and never exercise the terminal-status exclusion.
    expect(agedRow.status).toBe('failed');
    expect(agedRow.isPastStalenessCutoff).toBe(true);

    await reapStaleCodeReviews(500);

    // Scope the assertion to this fixture: other stale rows in the shared
    // database can legitimately be selected without being terminalized if a
    // concurrent writer touches them mid-run. Querying with the production
    // predicate proves terminal rows are excluded structurally, rather than
    // reconstructing an equivalent predicate in the test.
    const [stillSelectedRow] = await db
      .select({ id: cloud_agent_code_reviews.id })
      .from(cloud_agent_code_reviews)
      .where(and(eq(cloud_agent_code_reviews.id, reviewId), staleReviewCondition()));
    expect(stillSelectedRow).toBeUndefined();

    const [row] = await db
      .select()
      .from(cloud_agent_code_reviews)
      .where(eq(cloud_agent_code_reviews.id, reviewId));
    expect(row.status).toBe('failed');
    expect(row.completed_at).toBe(agedRow.completed_at);
    expect(row.updated_at).toBe(agedRow.updated_at);
  });

  it('settles the admitted ledger row and emits one code_review_settled outbox row', async () => {
    await db.delete(analytics_event_outbox).where(sql`true`);
    await db.delete(operation_ledgers).where(sql`true`);

    const reviewId = await insertReview({ status: 'running', hoursOld: 72 });
    await admitOperation(db, {
      userId: user.id,
      domain: 'code_review',
      intent: 'manual',
      operationKey: `review:${reviewId}`,
      taxonomy: 'never-replay',
      leaseSeconds: 60,
    });

    await reapStaleCodeReviews(500);

    const rows = await db
      .select()
      .from(analytics_event_outbox)
      .where(eq(analytics_event_outbox.event_name, 'code_review_settled'));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.distinct_id).toBe(user.google_user_email);
    expect(rows[0]?.properties).toMatchObject({ outcome: 'failed' });
  });

  it('backfills only rows with corroborated original GitLab instance provenance', async () => {
    const instance = 'https://gitlab.example.com/work';
    const before = '2026-01-01T00:00:00.000Z';
    const created = '2026-01-02T00:00:00.000Z';
    const after = '2026-01-03T00:00:00.000Z';
    const fixtures = await db
      .insert(platform_integrations)
      .values(
        [before, after].map(updated_at => ({
          owned_by_user_id: user.id,
          platform: 'gitlab',
          integration_type: 'pat',
          platform_installation_id: `reap-${crypto.randomUUID()}`,
          metadata: { gitlab_instance_url: instance },
          updated_at,
        }))
      )
      .returning({ id: platform_integrations.id });
    const ids = await Promise.all(
      [
        { integration: fixtures[0], url: instance },
        { integration: fixtures[1], url: instance },
        { integration: fixtures[0], url: 'https://other.gitlab.example.com' },
      ].map(({ integration, url }, index) =>
        insertReview(
          { status: 'failed', hoursOld: 1 },
          {
            platform: 'gitlab',
            platform_integration_id: integration.id,
            created_at: created,
            pr_number: 321 + index,
            pr_url: `${url}/${REPO}/-/merge_requests/${321 + index}`,
          }
        )
      )
    );
    const migration = readFileSync(
      '../../packages/db/src/migrations/0412_gitlab_publisher_instance.sql',
      'utf8'
    );
    await db.transaction(async tx => {
      for (const statement of migration.split('--> statement-breakpoint')) {
        await tx.execute(sql.raw(statement));
      }
    });
    const stored = await db
      .select({
        id: cloud_agent_code_reviews.id,
        instance: cloud_agent_code_reviews.gitlab_instance_url,
      })
      .from(cloud_agent_code_reviews)
      .where(inArray(cloud_agent_code_reviews.id, ids));
    const byId = new Map(stored.map(row => [row.id, row.instance]));
    expect(ids.map(id => byId.get(id))).toEqual([instance, instance, null]);
  });
});
