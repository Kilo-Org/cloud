import { describe, expect, it } from 'vitest';
import { cloud_agent_code_review_attempts, cloud_agent_code_reviews } from '@kilocode/db/schema';

import { checkBotReviewBinding } from './internal';

function fakeDb(rows: Map<unknown, unknown[]>) {
  const db = {
    select: () => {
      let table: unknown;
      const chain = {
        from: (value: unknown) => {
          table = value;
          return chain;
        },
        innerJoin: () => chain,
        where: () => chain,
        limit: async () => rows.get(table) ?? [],
      };
      return chain;
    },
  };
  return db as never;
}

const ORGANIZATION_ID = '11111111-1111-4111-8111-111111111111';
const REVIEW_ID = '22222222-2222-4222-8222-222222222222';
const ATTEMPT_ID = '33333333-3333-4333-8333-333333333333';
const PREVIOUS_CLOUD_ID = 'workspace_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const PREVIOUS_SESSION_ID = 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa';

describe('checkBotReviewBinding', () => {
  it('rejects a pending retry attempt that would inherit the review previous attempt session', async () => {
    const db = fakeDb(
      new Map([
        [
          cloud_agent_code_review_attempts,
          [
            {
              id: ATTEMPT_ID,
              cloudAgentSessionId: null,
              cliSessionId: null,
            },
          ],
        ],
      ])
    );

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
    const attemptDb = fakeDb(
      new Map([
        [
          cloud_agent_code_review_attempts,
          [{ id: ATTEMPT_ID, cloudAgentSessionId: PREVIOUS_CLOUD_ID, cliSessionId: null }],
        ],
      ])
    );
    await expect(
      checkBotReviewBinding(attemptDb, {
        organizationID: ORGANIZATION_ID,
        attemptID: ATTEMPT_ID,
        cloudAgentSessionId: PREVIOUS_CLOUD_ID,
      })
    ).resolves.toBe('ok');
    await expect(
      checkBotReviewBinding(attemptDb, {
        organizationID: ORGANIZATION_ID,
        attemptID: ATTEMPT_ID,
        cloudAgentSessionId: 'workspace_bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      })
    ).resolves.toBe('conflict');
    await expect(
      checkBotReviewBinding(attemptDb, {
        organizationID: ORGANIZATION_ID,
        attemptID: ATTEMPT_ID,
        sessionID: PREVIOUS_SESSION_ID,
      })
    ).resolves.toBe('conflict');
  });

  it('binds a review lookup to the review session identifiers', async () => {
    const reviewDb = fakeDb(
      new Map([
        [
          cloud_agent_code_reviews,
          [{ cloudAgentSessionId: PREVIOUS_CLOUD_ID, cliSessionId: PREVIOUS_SESSION_ID }],
        ],
      ])
    );
    await expect(
      checkBotReviewBinding(reviewDb, {
        organizationID: ORGANIZATION_ID,
        reviewID: REVIEW_ID,
        cloudAgentSessionId: PREVIOUS_CLOUD_ID,
        sessionID: PREVIOUS_SESSION_ID,
      })
    ).resolves.toBe('ok');
    await expect(
      checkBotReviewBinding(reviewDb, {
        organizationID: ORGANIZATION_ID,
        reviewID: REVIEW_ID,
        sessionID: 'ses_bbbbbbbbbbbbbbbbbbbbbbbbbb',
      })
    ).resolves.toBe('conflict');
    await expect(
      checkBotReviewBinding(fakeDb(new Map()), {
        organizationID: ORGANIZATION_ID,
        reviewID: REVIEW_ID,
        cloudAgentSessionId: PREVIOUS_CLOUD_ID,
      })
    ).resolves.toBe('not_found');
  });
});
