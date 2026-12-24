import { createCallerForUser, createUtsBearerCallerForUser } from '@/routers/test-utils';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { cloud_agent_feedback } from '@kilocode/db/schema';
import { inArray, eq } from 'drizzle-orm';
import type { User } from '@kilocode/db/schema';

let regularUser: User;
let otherUser: User;

async function cleanupFeedback() {
  await db
    .delete(cloud_agent_feedback)
    .where(inArray(cloud_agent_feedback.kilo_user_id, [regularUser.id, otherUser.id]));
}

beforeAll(async () => {
  regularUser = await insertTestUser({
    google_user_email: 'feedback-history-user@example.com',
    google_user_name: 'Feedback History User',
    is_admin: false,
  });
  otherUser = await insertTestUser({
    google_user_email: 'feedback-history-other@example.com',
    google_user_name: 'Feedback History Other',
    is_admin: false,
  });
  await cleanupFeedback();
});

afterEach(cleanupFeedback);

describe('cloudAgentNextFeedback.list', () => {
  it("returns only the caller's own feedback, newest first", async () => {
    await db.insert(cloud_agent_feedback).values([
      {
        kilo_user_id: regularUser.id,
        feedback_text: 'older submission',
        created_at: '2026-01-01 00:00:00.000+00',
      },
      {
        kilo_user_id: regularUser.id,
        feedback_text: 'newer submission',
        created_at: '2026-02-01 00:00:00.000+00',
      },
      {
        kilo_user_id: otherUser.id,
        feedback_text: 'someone else',
        created_at: '2026-03-01 00:00:00.000+00',
      },
    ]);

    const caller = await createCallerForUser(regularUser.id);
    const result = await caller.cloudAgentNextFeedback.list();

    expect(result.map(row => row.feedback_text)).toEqual(['newer submission', 'older submission']);
  });

  it('shows a bound credential only the feedback of its own tenant', async () => {
    const organization = await createTestOrganization('Feedback tenant', regularUser.id, 0);
    await db.insert(cloud_agent_feedback).values([
      { kilo_user_id: regularUser.id, feedback_text: 'personal' },
      {
        kilo_user_id: regularUser.id,
        feedback_text: 'organization',
        organization_id: organization.id,
      },
    ]);
    const read = async (scope: Parameters<typeof createUtsBearerCallerForUser>[1]) =>
      (
        await (
          await createUtsBearerCallerForUser(regularUser.id, scope)
        ).cloudAgentNextFeedback.list()
      )
        .map(row => row.feedback_text)
        .sort();

    expect(await read({ signedOrganizationId: organization.id })).toEqual(['organization']);
    expect(await read({ utsPersonalScopeOnly: true })).toEqual(['personal']);
    expect(await read({})).toEqual(['organization', 'personal']);
  });

  it('defaults to the five newest submissions', async () => {
    await db.insert(cloud_agent_feedback).values(
      Array.from({ length: 6 }, (_, index) => ({
        kilo_user_id: regularUser.id,
        feedback_text: `submission ${index}`,
        created_at: `2026-01-0${index + 1} 00:00:00.000+00`,
      }))
    );

    const caller = await createCallerForUser(regularUser.id);
    const result = await caller.cloudAgentNextFeedback.list();

    expect(result).toHaveLength(5);
    expect(result.map(row => row.feedback_text)).toEqual([
      'submission 5',
      'submission 4',
      'submission 3',
      'submission 2',
      'submission 1',
    ]);
  });

  it('returns ISO timestamps without internal context fields', async () => {
    await db.insert(cloud_agent_feedback).values({
      kilo_user_id: regularUser.id,
      feedback_text: 'shaped submission',
      cloud_agent_session_id: 'agent_123',
      session_type: 'cloud-agent',
      model: 'test-model',
      repository: 'org/repo',
      recent_messages: [{ role: 'user', text: 'hello', ts: 1 }],
      created_at: '2026-01-01 00:00:00.000+00',
    });

    const caller = await createCallerForUser(regularUser.id);
    const [row] = await caller.cloudAgentNextFeedback.list();

    expect(row?.created_at).toBe('2026-01-01T00:00:00.000Z');
    expect(row).not.toHaveProperty('recent_messages');
    expect(row).not.toHaveProperty('session_type');
  });

  it('honours an explicit limit', async () => {
    await db.insert(cloud_agent_feedback).values(
      Array.from({ length: 3 }, (_, index) => ({
        kilo_user_id: regularUser.id,
        feedback_text: `limited ${index}`,
        created_at: `2026-01-0${index + 1} 00:00:00.000+00`,
      }))
    );

    const caller = await createCallerForUser(regularUser.id);
    const result = await caller.cloudAgentNextFeedback.list({ limit: 2 });

    expect(result.map(row => row.feedback_text)).toEqual(['limited 2', 'limited 1']);
  });

  it('caps the maximum limit and rejects out-of-range input', async () => {
    await db.insert(cloud_agent_feedback).values(
      Array.from({ length: 25 }, (_, index) => ({
        kilo_user_id: regularUser.id,
        feedback_text: `capped ${index}`,
        // Distinct, increasing instants so the cap is observable.
        created_at: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
      }))
    );

    const caller = await createCallerForUser(regularUser.id);

    await expect(caller.cloudAgentNextFeedback.list({ limit: 20 })).resolves.toHaveLength(20);
    await expect(caller.cloudAgentNextFeedback.list({ limit: 0 })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    await expect(caller.cloudAgentNextFeedback.list({ limit: 1.5 })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
  });

  it('rejects a limit above the maximum', async () => {
    const caller = await createCallerForUser(regularUser.id);

    await expect(caller.cloudAgentNextFeedback.list({ limit: 21 })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
  });

  it('returns an empty list for a user with no feedback', async () => {
    const caller = await createCallerForUser(regularUser.id);

    await expect(caller.cloudAgentNextFeedback.list()).resolves.toEqual([]);
  });

  it('excludes orphaned rows whose owning user was deleted', async () => {
    const [orphan] = await db
      .insert(cloud_agent_feedback)
      .values({
        kilo_user_id: null,
        feedback_text: 'orphaned owner',
        created_at: '2026-02-01 00:00:00.000+00',
      })
      .returning({ id: cloud_agent_feedback.id });

    try {
      await db.insert(cloud_agent_feedback).values({
        kilo_user_id: regularUser.id,
        feedback_text: 'kept',
        created_at: '2026-01-01 00:00:00.000+00',
      });

      const caller = await createCallerForUser(regularUser.id);
      const result = await caller.cloudAgentNextFeedback.list();

      expect(result.map(row => row.feedback_text)).toEqual(['kept']);
    } finally {
      await db.delete(cloud_agent_feedback).where(eq(cloud_agent_feedback.id, orphan.id));
    }
  });
});
