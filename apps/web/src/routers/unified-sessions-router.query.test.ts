import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { cliSessions, cli_sessions_v2, type User } from '@kilocode/db/schema';
import { inArray, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { unifiedSessionsRouter } from './unified-sessions-router';

const dialect = new PgDialect();

describe('unifiedSessionsRouter query shape', () => {
  let user: User;
  let needle: string;
  const v1Ids: string[] = [];
  const v2Ids: string[] = [];

  const timestamps = [
    '2026-01-01T00:00:01.000Z',
    '2026-01-01T00:00:03.000Z',
    '2026-01-01T00:00:02.000Z',
    '2026-01-01T00:00:04.000Z',
  ];

  beforeAll(async () => {
    user = await insertTestUser();
    needle = `unifiedquery${crypto.randomUUID().replaceAll('-', '')}`;

    const v1First = crypto.randomUUID();
    const v1Second = crypto.randomUUID();
    const v2First = `ses_unified_query_${crypto.randomUUID()}`;
    const v2Second = `ses_unified_query_${crypto.randomUUID()}`;
    v1Ids.push(v1First, v1Second);
    v2Ids.push(v2First, v2Second);

    await db.insert(cliSessions).values([
      {
        session_id: v1First,
        kilo_user_id: user.id,
        title: `${needle} one`,
        created_at: timestamps[0],
        updated_at: timestamps[0],
      },
      {
        session_id: v1Second,
        kilo_user_id: user.id,
        title: `${needle} three`,
        created_at: timestamps[1],
        updated_at: timestamps[1],
      },
    ]);
    await db.insert(cli_sessions_v2).values([
      {
        session_id: v2First,
        kilo_user_id: user.id,
        title: `${needle} two`,
        created_at: timestamps[2],
        updated_at: timestamps[2],
      },
      {
        session_id: v2Second,
        kilo_user_id: user.id,
        title: `${needle} four`,
        created_at: timestamps[3],
        updated_at: timestamps[3],
      },
    ]);
  });

  afterAll(async () => {
    await db.delete(cliSessions).where(inArray(cliSessions.session_id, v1Ids));
    await db.delete(cli_sessions_v2).where(inArray(cli_sessions_v2.session_id, v2Ids));
  });

  function caller() {
    return unifiedSessionsRouter.createCaller({ user, headersList: new Headers() });
  }

  async function captureSessionQueries<T>(
    run: () => Promise<T>
  ): Promise<{ result: T; texts: string[] }> {
    const executeSpy = jest.spyOn(db, 'execute');
    try {
      const result = await run();
      const texts = executeSpy.mock.calls
        .map(call => dialect.sqlToQuery(call[0] as SQL).sql)
        .filter(
          text =>
            text.includes('"cli_sessions"') &&
            text.includes('"cli_sessions_v2"') &&
            text.includes('UNION ALL')
        );
      return { result, texts };
    } finally {
      executeSpy.mockRestore();
    }
  }

  it('runs search as one materialized-CTE query with exact pagination and totals', async () => {
    const firstPage = await captureSessionQueries(() =>
      caller().search({ search_string: needle, limit: 2, offset: 1 })
    );

    expect(firstPage.texts).toHaveLength(1);
    expect(firstPage.texts[0]).toMatch(/WITH matched AS MATERIALIZED/i);
    expect(firstPage.texts[0]).toMatch(
      /LEFT JOIN paged ON true\s+ORDER BY paged\.updated_at DESC/i
    );
    expect(firstPage.result.total).toBe(4);
    expect(firstPage.result.results.map(row => row.title)).toEqual([
      `${needle} three`,
      `${needle} two`,
    ]);
    expect(firstPage.result.results.every(row => !('count' in row))).toBe(true);

    const pastEnd = await captureSessionQueries(() =>
      caller().search({ search_string: needle, limit: 2, offset: 4 })
    );
    expect(pastEnd.texts).toHaveLength(1);
    expect(pastEnd.result.total).toBe(4);
    expect(pastEnd.result.results).toEqual([]);

    const noMatch = await captureSessionQueries(() =>
      caller().search({ search_string: `${needle}-missing`, limit: 2, offset: 0 })
    );
    expect(noMatch.texts).toHaveLength(1);
    expect(noMatch.result.total).toBe(0);
    expect(noMatch.result.results).toEqual([]);
  });

  it('pushes bounded ordering and limiting into each list UNION ALL branch', async () => {
    const first = await captureSessionQueries(() =>
      caller().list({ orderBy: 'created_at', limit: 2 })
    );

    expect(first.texts).toHaveLength(1);
    const queryText = first.texts[0] ?? '';
    expect(queryText.match(/ORDER BY created_at DESC/g)).toHaveLength(3);
    expect(queryText.match(/LIMIT \$\d+/g)).toHaveLength(3);
    expect(first.result.cliSessions.map(row => row.title)).toEqual([
      `${needle} four`,
      `${needle} three`,
    ]);
    expect(first.result.nextCursor).toBe('2026-01-01T00:00:03.000Z');

    const second = await captureSessionQueries(() =>
      caller().list({
        orderBy: 'created_at',
        limit: 2,
        cursor: first.result.nextCursor ?? undefined,
      })
    );
    expect(second.texts).toHaveLength(1);
    expect(second.result.cliSessions.map(row => row.title)).toEqual([
      `${needle} two`,
      `${needle} one`,
    ]);
    expect(second.result.nextCursor).toBeNull();
  });
});
