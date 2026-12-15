import { describe, expect, it } from 'vitest';
import { cloud_agent_code_review_attempts, cloud_agent_code_reviews } from '@kilocode/db/schema';

import { checkBotReviewBinding } from './internal';

const ORGANIZATION_ID = '11111111-1111-4111-8111-111111111111';
const REVIEW_ID = '22222222-2222-4222-8222-222222222222';
const ATTEMPT_ID = '33333333-3333-4333-8333-333333333333';
const PREVIOUS_CLOUD_ID = 'workspace_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const PREVIOUS_SESSION_ID = 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa';
const ATTEMPT_CLOUD_ID = 'workspace_bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ATTEMPT_SESSION_ID = 'ses_bbbbbbbbbbbbbbbbbbbbbbbbbb';

type ReviewFixture = {
  id: string;
  owned_by_organization_id: string;
  session_id: string | null;
  cli_session_id: string | null;
};

type AttemptFixture = {
  id: string;
  code_review_id: string;
  session_id: string | null;
  cli_session_id: string | null;
};

/**
 * Maps each selected projection key from the real joined row, so the attempt lookup sees only the
 * columns its query selected. A mock that returns a prebuilt row regardless of projection would
 * also pass an implementation that inherits the review row's identifiers.
 */
function fakeDb(fixture: { attempt?: AttemptFixture; review?: ReviewFixture }) {
  const db = {
    select: (projection: Record<string, unknown>) => {
      let baseTable: unknown;
      const joinedTables: unknown[] = [];
      const chain = {
        from: (table: unknown) => {
          baseTable = table;
          return chain;
        },
        innerJoin: (table: unknown) => {
          joinedTables.push(table);
          return chain;
        },
        where: () => chain,
        limit: async () => {
          if (baseTable === cloud_agent_code_review_attempts) {
            if (fixture.attempt === undefined) return [];
            if (!joinedTables.includes(cloud_agent_code_reviews)) {
              throw new Error('Attempt lookup must join cloud_agent_code_reviews');
            }
            if (fixture.review === undefined) return [];
            return [projectRow(projection, fixture.attempt, fixture.review)];
          }
          if (baseTable === cloud_agent_code_reviews) {
            if (fixture.review === undefined) return [];
            return [projectRow(projection, undefined, fixture.review)];
          }
          return [];
        },
      };
      return chain;
    },
  };
  return db as never;
}

function projectRow(
  projection: Record<string, unknown>,
  attempt: AttemptFixture | undefined,
  review: ReviewFixture
): Record<string, unknown> {
  const columns = new Map<unknown, unknown>();
  if (attempt !== undefined) {
    columns.set(cloud_agent_code_review_attempts.id, attempt.id);
    columns.set(cloud_agent_code_review_attempts.code_review_id, attempt.code_review_id);
    columns.set(cloud_agent_code_review_attempts.session_id, attempt.session_id);
    columns.set(cloud_agent_code_review_attempts.cli_session_id, attempt.cli_session_id);
  }
  columns.set(cloud_agent_code_reviews.id, review.id);
  columns.set(cloud_agent_code_reviews.owned_by_organization_id, review.owned_by_organization_id);
  columns.set(cloud_agent_code_reviews.session_id, review.session_id);
  columns.set(cloud_agent_code_reviews.cli_session_id, review.cli_session_id);

  const row: Record<string, unknown> = {};
  for (const [key, column] of Object.entries(projection)) {
    if (!columns.has(column)) throw new Error(`Unexpected projection column: ${key}`);
    row[key] = columns.get(column);
  }
  return row;
}

const reviewFixture = (overrides: Partial<ReviewFixture> = {}): ReviewFixture => ({
  id: REVIEW_ID,
  owned_by_organization_id: ORGANIZATION_ID,
  session_id: PREVIOUS_CLOUD_ID,
  cli_session_id: PREVIOUS_SESSION_ID,
  ...overrides,
});

describe('checkBotReviewBinding', () => {
  it('rejects a pending retry attempt that would inherit the review previous attempt session', async () => {
    const db = fakeDb({
      attempt: {
        id: ATTEMPT_ID,
        code_review_id: REVIEW_ID,
        session_id: null,
        cli_session_id: null,
      },
      review: reviewFixture(),
    });

    await expect(
      checkBotReviewBinding(db, {
        organizationID: ORGANIZATION_ID,
        attemptID: ATTEMPT_ID,
        cloudAgentSessionId: PREVIOUS_CLOUD_ID,
      })
    ).resolves.toBe('conflict');
    await expect(
      checkBotReviewBinding(db, {
        organizationID: ORGANIZATION_ID,
        attemptID: ATTEMPT_ID,
        sessionID: PREVIOUS_SESSION_ID,
      })
    ).resolves.toBe('conflict');
  });

  it('requires the requested attempt own session binding', async () => {
    const db = fakeDb({
      attempt: {
        id: ATTEMPT_ID,
        code_review_id: REVIEW_ID,
        session_id: ATTEMPT_CLOUD_ID,
        cli_session_id: ATTEMPT_SESSION_ID,
      },
      review: reviewFixture(),
    });
    await expect(
      checkBotReviewBinding(db, {
        organizationID: ORGANIZATION_ID,
        attemptID: ATTEMPT_ID,
        cloudAgentSessionId: ATTEMPT_CLOUD_ID,
      })
    ).resolves.toBe('ok');
    await expect(
      checkBotReviewBinding(db, {
        organizationID: ORGANIZATION_ID,
        attemptID: ATTEMPT_ID,
        sessionID: ATTEMPT_SESSION_ID,
      })
    ).resolves.toBe('ok');
    await expect(
      checkBotReviewBinding(db, {
        organizationID: ORGANIZATION_ID,
        attemptID: ATTEMPT_ID,
        cloudAgentSessionId: PREVIOUS_CLOUD_ID,
      })
    ).resolves.toBe('conflict');
    await expect(
      checkBotReviewBinding(db, {
        organizationID: ORGANIZATION_ID,
        attemptID: ATTEMPT_ID,
        sessionID: PREVIOUS_SESSION_ID,
      })
    ).resolves.toBe('conflict');
  });

  it('binds a review lookup to the review session identifiers', async () => {
    const db = fakeDb({ review: reviewFixture() });
    await expect(
      checkBotReviewBinding(db, {
        organizationID: ORGANIZATION_ID,
        reviewID: REVIEW_ID,
        cloudAgentSessionId: PREVIOUS_CLOUD_ID,
        sessionID: PREVIOUS_SESSION_ID,
      })
    ).resolves.toBe('ok');
    await expect(
      checkBotReviewBinding(db, {
        organizationID: ORGANIZATION_ID,
        reviewID: REVIEW_ID,
        sessionID: 'ses_bbbbbbbbbbbbbbbbbbbbbbbbbb',
      })
    ).resolves.toBe('conflict');
    await expect(
      checkBotReviewBinding(fakeDb({}), {
        organizationID: ORGANIZATION_ID,
        reviewID: REVIEW_ID,
        cloudAgentSessionId: PREVIOUS_CLOUD_ID,
      })
    ).resolves.toBe('not_found');
  });
});
