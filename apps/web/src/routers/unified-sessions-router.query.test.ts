import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { unifiedSessionsRouter } from './unified-sessions-router';

const mockExecute = jest.fn();

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: {
    execute: (query: SQL) => mockExecute(query),
  },
}));

const dialect = new PgDialect();

function queryOf(query: SQL): { sql: string; params: unknown[] } {
  return dialect.sqlToQuery(query);
}

function createCaller() {
  return unifiedSessionsRouter.createCaller({
    user: { id: 'user-1' },
    headersList: new Headers(),
  } as unknown as Parameters<typeof unifiedSessionsRouter.createCaller>[0]);
}

function session(id: string, timestamp: string) {
  return {
    session_id: id,
    title: id,
    git_url: null,
    cloud_agent_session_id: null,
    created_on_platform: 'unknown',
    organization_id: null,
    created_at: timestamp,
    updated_at: timestamp,
    version: 0,
    last_mode: null,
    last_model: null,
    git_branch: null,
    parent_session_id: null,
    status: null,
    status_updated_at: null,
    source: 'v2' as const,
  };
}

describe('unifiedSessions query shape', () => {
  beforeEach(() => {
    mockExecute.mockReset();
  });

  it('searches with one materialized CTE query and strips the count column', async () => {
    mockExecute.mockResolvedValue({
      rows: [
        { ...session('s1', '2026-01-02T00:00:00.000Z'), total: 3 },
        { ...session('s2', '2026-01-01T00:00:00.000Z'), total: 3 },
      ],
    });

    const result = await createCaller().search({
      search_string: 'needle',
      organizationId: null,
      limit: 2,
      offset: 5,
    });

    expect(mockExecute).toHaveBeenCalledTimes(1);
    const { sql: text } = queryOf(mockExecute.mock.calls[0][0] as SQL);
    expect(text).toContain('WITH matched AS MATERIALIZED');
    expect(text).toContain('COUNT(*)::int AS total');
    expect(text.match(/FROM "cli_sessions"/g)).toHaveLength(1);
    expect(text.match(/FROM "cli_sessions_v2"/g)).toHaveLength(1);
    expect(text).toMatch(/ORDER BY updated_at DESC\s+LIMIT \$\d+\s+OFFSET \$\d+/);
    expect(text).toMatch(/LEFT JOIN paged ON true\s+ORDER BY paged\.updated_at DESC/);

    expect(result.total).toBe(3);
    expect(result.results.map(row => row.session_id)).toEqual(['s1', 's2']);
    for (const row of result.results) {
      expect(row).not.toHaveProperty('total');
    }
  });

  it('returns total with empty results when the page is beyond the match count', async () => {
    mockExecute.mockResolvedValue({
      rows: [
        {
          total: 3,
          session_id: null,
          title: null,
          git_url: null,
          cloud_agent_session_id: null,
          created_on_platform: null,
          organization_id: null,
          created_at: null,
          updated_at: null,
          version: null,
          last_mode: null,
          last_model: null,
          git_branch: null,
          parent_session_id: null,
          status: null,
          status_updated_at: null,
          source: null,
        },
      ],
    });

    const result = await createCaller().search({
      search_string: 'needle',
      organizationId: null,
      limit: 10,
      offset: 50,
    });

    expect(result.total).toBe(3);
    expect(result.results).toEqual([]);
  });

  it('returns zero total and empty results when nothing matches', async () => {
    mockExecute.mockResolvedValue({
      rows: [
        {
          total: 0,
          session_id: null,
          title: null,
          git_url: null,
          cloud_agent_session_id: null,
          created_on_platform: null,
          organization_id: null,
          created_at: null,
          updated_at: null,
          version: null,
          last_mode: null,
          last_model: null,
          git_branch: null,
          parent_session_id: null,
          status: null,
          status_updated_at: null,
          source: null,
        },
      ],
    });

    const result = await createCaller().search({
      search_string: 'missing',
      organizationId: null,
    });

    expect(result.total).toBe(0);
    expect(result.results).toEqual([]);
  });

  it('pushes ORDER BY updated_at DESC LIMIT into both list branches', async () => {
    mockExecute.mockResolvedValue({
      rows: [
        session('s1', '2026-01-04T00:00:00.000Z'),
        session('s2', '2026-01-03T00:00:00.000Z'),
        session('s3', '2026-01-02T00:00:00.000Z'),
        session('s4', '2026-01-01T00:00:00.000Z'),
      ],
    });

    const result = await createCaller().list({
      organizationId: null,
      orderBy: 'updated_at',
      limit: 3,
    });

    const { sql: text } = queryOf(mockExecute.mock.calls[0][0] as SQL);
    expect(text).toMatch(
      /\(SELECT[\s\S]*FROM "cli_sessions"[\s\S]*ORDER BY "cli_sessions"\."updated_at" DESC\s+LIMIT \$\d+\)\s+UNION ALL\s+\(SELECT[\s\S]*FROM "cli_sessions_v2"[\s\S]*ORDER BY "cli_sessions_v2"\."updated_at" DESC\s+LIMIT \$\d+\)/
    );
    expect(text).toMatch(/\) unified\s+ORDER BY updated_at DESC\s+LIMIT \$\d+/);
    expect(result.cliSessions.map(row => row.session_id)).toEqual(['s1', 's2', 's3']);
    expect(result.nextCursor).toBe('2026-01-02T00:00:00.000Z');
  });

  it('pushes ORDER BY created_at DESC LIMIT into both list branches with cursor', async () => {
    mockExecute.mockResolvedValue({ rows: [] });

    await createCaller().list({
      organizationId: null,
      orderBy: 'created_at',
      cursor: '2026-02-01T00:00:00.000Z',
      limit: 4,
    });

    const { sql: text, params } = queryOf(mockExecute.mock.calls[0][0] as SQL);
    expect(text).toMatch(
      /\(SELECT[\s\S]*FROM "cli_sessions"[\s\S]*"cli_sessions"\."created_at" < \$\d+[\s\S]*ORDER BY "cli_sessions"\."created_at" DESC\s+LIMIT \$\d+\)/
    );
    expect(text).toMatch(
      /\(SELECT[\s\S]*FROM "cli_sessions_v2"[\s\S]*"cli_sessions_v2"\."created_at" < \$\d+[\s\S]*ORDER BY "cli_sessions_v2"\."created_at" DESC\s+LIMIT \$\d+\)/
    );
    expect(text).toMatch(/\) unified\s+ORDER BY created_at DESC\s+LIMIT \$\d+/);
    expect(params).toContain('2026-02-01T00:00:00.000Z');
  });
});
