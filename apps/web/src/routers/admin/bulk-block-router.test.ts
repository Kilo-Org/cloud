import { afterEach, describe, expect, test } from '@jest/globals';
import { kilocode_users } from '@kilocode/db/schema';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import {
  defineTestUserInsert,
  insertTestUser,
} from '@kilocode/web-shared/tests/helpers/user.helper';
import { createSessionCallerForUser } from '@/routers/test-utils';
import { buildRecentBlocksQuery } from './bulk-block-router';

describe('admin.bulkBlock.recentBlocks', () => {
  afterEach(cleanupDbForTest);

  test('groups blocked users by reason, date, and actor', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const actor = await insertTestUser({
      google_user_email: `actor-${crypto.randomUUID()}@example.com`,
    });

    await db.insert(kilocode_users).values([
      defineTestUserInsert({
        blocked_reason: 'spam',
        blocked_at: '2025-01-03T10:00:00.000Z',
        blocked_by_kilo_user_id: actor.id,
      }),
      defineTestUserInsert({
        blocked_reason: 'spam',
        blocked_at: '2025-01-03T14:00:00.000Z',
        blocked_by_kilo_user_id: actor.id,
      }),
      defineTestUserInsert({
        blocked_reason: 'spam',
        blocked_at: '2025-01-03T12:00:00.000Z',
        blocked_by_kilo_user_id: null,
      }),
      defineTestUserInsert({
        blocked_reason: 'spam',
        blocked_at: '2025-01-03T12:30:00.000Z',
        blocked_by_kilo_user_id: 'missing-block-actor',
      }),
      defineTestUserInsert({
        blocked_reason: 'fraud',
        blocked_at: null,
        updated_at: '2025-01-04T12:00:00.000Z',
        blocked_by_kilo_user_id: null,
      }),
      defineTestUserInsert({
        blocked_reason: 'abuse',
        blocked_at: '2025-01-02T12:00:00.000Z',
        blocked_by_kilo_user_id: 'missing-block-actor',
      }),
      defineTestUserInsert({
        blocked_reason: null,
        blocked_at: null,
        updated_at: '2025-01-05T12:00:00.000Z',
        blocked_by_kilo_user_id: actor.id,
      }),
    ]);

    const caller = await createSessionCallerForUser(admin.id);
    const rows = await caller.admin.bulkBlock.recentBlocks();

    expect(rows.map(row => row.date)).toEqual([
      '2025-01-04',
      '2025-01-03',
      '2025-01-03',
      '2025-01-03',
      '2025-01-02',
    ]);
    expect(rows).not.toContainEqual(
      expect.objectContaining({ blocked_reason: '', date: '2025-01-05' })
    );

    const byKey = new Map(
      rows.map(row => [
        `${row.blocked_reason}|${row.date}|${row.blocked_by_kilo_user_id ?? 'none'}`,
        row,
      ])
    );
    expect(byKey.get(`spam|2025-01-03|${actor.id}`)).toEqual({
      blocked_reason: 'spam',
      date: '2025-01-03',
      blocked_by_kilo_user_id: actor.id,
      blocked_by_email: actor.google_user_email,
      blocked_count: 2,
    });
    expect(byKey.get('spam|2025-01-03|none')).toMatchObject({
      blocked_by_email: null,
      blocked_count: 1,
    });
    expect(byKey.get('spam|2025-01-03|missing-block-actor')).toMatchObject({
      blocked_by_email: null,
      blocked_count: 1,
    });
    expect(byKey.get('fraud|2025-01-04|none')).toEqual({
      blocked_reason: 'fraud',
      date: '2025-01-04',
      blocked_by_kilo_user_id: null,
      blocked_by_email: null,
      blocked_count: 1,
    });
    expect(byKey.get('abuse|2025-01-02|missing-block-actor')).toEqual({
      blocked_reason: 'abuse',
      date: '2025-01-02',
      blocked_by_kilo_user_id: 'missing-block-actor',
      blocked_by_email: null,
      blocked_count: 1,
    });
  });

  test('orders by newest date and caps results at 200 groups', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const newer = Array.from({ length: 200 }, (_, index) =>
      defineTestUserInsert({
        blocked_reason: `newer-reason-${index}`,
        blocked_at: '2025-03-01T12:00:00.000Z',
        blocked_by_kilo_user_id: null,
      })
    );
    const older = Array.from({ length: 5 }, (_, index) =>
      defineTestUserInsert({
        blocked_reason: `older-reason-${index}`,
        blocked_at: '2025-02-01T12:00:00.000Z',
        blocked_by_kilo_user_id: null,
      })
    );
    await db.insert(kilocode_users).values([...older, ...newer]);

    const caller = await createSessionCallerForUser(admin.id);
    const rows = await caller.admin.bulkBlock.recentBlocks();

    expect(rows).toHaveLength(200);
    expect(rows.every(row => row.date === '2025-03-01')).toBe(true);
    expect(rows.every(row => row.blocked_count === 1)).toBe(true);
  });

  test('aggregates before the actor join and keeps the outer date order in SQL', () => {
    const { sql } = buildRecentBlocksQuery(db).toSQL();
    const normalized = sql.replace(/\s+/g, ' ').trim();

    expect(normalized).toContain('with "recent_groups" as (');
    expect(normalized).toMatch(/where "kilocode_users"\."blocked_reason" is not null/i);
    expect(normalized).toMatch(
      /left join "kilocode_users"(?: as)? "blocked_by_user" on "recent_groups"\."blocked_by_kilo_user_id" = "blocked_by_user"\."id"/i
    );
    expect(normalized).toMatch(/order by "recent_groups"\."date" desc$/i);
  });
});
