import { drizzle } from 'drizzle-orm/pg-proxy';
import { describe, expect, it } from 'vitest';

import type { WorkerDb } from '@kilocode/db/client';
import {
  DEFAULT_SESSION_TITLE_PATTERN,
  formatDefaultSessionTitle,
  isDefaultSessionTitle,
} from '@kilocode/session-ingest-contracts';

import type { SessionEventDbRow } from '../session-events';
import { applyReportedSessionTitle, type ReportedSessionTitleInput } from './session-title';

const PLACEHOLDER = 'New session - 2026-01-01T00:00:00.000Z';
const REAL_TITLE = 'Investigate flaky deploy';
const EXISTING_UPDATED_AT = '2026-01-01 00:00:00+00';

const RETURNED_ROW: SessionEventDbRow = {
  session_id: 'ses_12345678901234567890123456',
  created_at: '2026-01-01 00:00:00+00',
  updated_at: EXISTING_UPDATED_AT,
  title: REAL_TITLE,
  created_on_platform: 'cli',
  organization_id: 'org_1',
  git_url: 'https://example.com/repo.git',
  git_branch: 'main',
  parent_session_id: 'ses_parent',
  cloud_agent_worktree_id: 'worktree_1',
  status: 'idle',
  status_updated_at: '2026-01-01 00:00:01+00',
};

function rowArray(row: SessionEventDbRow): unknown[] {
  return [
    row.session_id,
    row.created_at,
    row.updated_at,
    row.title,
    row.created_on_platform,
    row.organization_id,
    row.git_url,
    row.git_branch,
    row.parent_session_id,
    row.cloud_agent_worktree_id,
    row.status,
    row.status_updated_at,
  ];
}

type Query = { sql: string; params: unknown[] };

function makeDb(options: {
  existing: { title: string | null; updated_at: string } | null;
  updatedRows?: SessionEventDbRow[];
}) {
  const queries: Query[] = [];
  const db = drizzle(async (sql, params) => {
    queries.push({ sql, params: [...params] });
    if (sql.trimStart().toLowerCase().startsWith('select')) {
      return {
        rows: options.existing ? [[options.existing.title, options.existing.updated_at]] : [],
      };
    }
    if (sql.includes('update "cli_sessions_v2"')) {
      return { rows: (options.updatedRows ?? [RETURNED_ROW]).map(rowArray) };
    }
    throw new Error(`Unexpected query: ${sql}`);
  });

  return { db: db as unknown as Pick<WorkerDb, 'select' | 'update'>, queries };
}

describe('default session title contract', () => {
  const instant = new Date('2026-01-01T00:00:00.000Z');

  it.each(['root', 'child'] as const)(
    'generates a %s placeholder that the detector recognizes',
    kind => {
      const title = formatDefaultSessionTitle(kind, instant);
      expect(isDefaultSessionTitle(title)).toBe(true);
    }
  );

  it('keeps a RegExp source compatible with the SQL placeholder check', () => {
    expect(DEFAULT_SESSION_TITLE_PATTERN.source).toBe(
      '^(New session - |Child session - )\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$'
    );
  });
});

const input = (title: string, generated: boolean): ReportedSessionTitleInput => ({
  title,
  generated,
});

const baseParams = {
  sessionId: RETURNED_ROW.session_id,
  kiloUserId: 'usr_1',
};

describe('applyReportedSessionTitle', () => {
  it('projects only required columns in the SELECT and UPDATE RETURNING', async () => {
    const { db, queries } = makeDb({
      existing: { title: PLACEHOLDER, updated_at: EXISTING_UPDATED_AT },
    });

    const result = await applyReportedSessionTitle(db, {
      ...baseParams,
      input: input(REAL_TITLE, false),
    });

    expect(result).toEqual({ kind: 'applied', row: RETURNED_ROW });
    expect(queries).toHaveLength(2);

    const selectSql = queries[0]!.sql;
    expect(selectSql).toMatch(/^select "title", "updated_at" from "cli_sessions_v2"/);
    expect(selectSql).not.toContain('live_summary');
    expect(selectSql).not.toContain('briefing_excerpt');

    const updateSql = queries[1]!.sql;
    expect(updateSql).toContain(
      'returning "session_id", "created_at", "updated_at", "title", "created_on_platform", "organization_id", "git_url", "git_branch", "parent_session_id", "cloud_agent_worktree_id", "status", "status_updated_at"'
    );
    expect(updateSql).not.toContain('"live_summary"');
    expect(updateSql).not.toContain('"briefing_excerpt"');
    expect(queries[1]!.params.slice(0, 2)).toEqual([REAL_TITLE, EXISTING_UPDATED_AT]);
  });

  it('returns not_found without updating when the session is missing', async () => {
    const { db, queries } = makeDb({ existing: null });

    await expect(
      applyReportedSessionTitle(db, { ...baseParams, input: input(REAL_TITLE, false) })
    ).resolves.toEqual({ kind: 'not_found' });
    expect(queries).toHaveLength(1);
    expect(queries[0]!.sql).toMatch(/^select /);
  });

  it('refuses a generated title once the session has a real title', async () => {
    const { db, queries } = makeDb({
      existing: { title: REAL_TITLE, updated_at: EXISTING_UPDATED_AT },
    });

    await expect(
      applyReportedSessionTitle(db, { ...baseParams, input: input('Generated title', true) })
    ).resolves.toEqual({ kind: 'refused' });
    expect(queries).toHaveLength(1);
  });

  it('refuses a non-generated placeholder that would reset a real title', async () => {
    const { db, queries } = makeDb({
      existing: { title: REAL_TITLE, updated_at: EXISTING_UPDATED_AT },
    });

    await expect(
      applyReportedSessionTitle(db, { ...baseParams, input: input(PLACEHOLDER, false) })
    ).resolves.toEqual({ kind: 'refused' });
    expect(queries).toHaveLength(1);
  });

  it('refuses a generated title when the conditional update matches no row', async () => {
    const { db, queries } = makeDb({
      existing: { title: PLACEHOLDER, updated_at: EXISTING_UPDATED_AT },
      updatedRows: [],
    });

    await expect(
      applyReportedSessionTitle(db, { ...baseParams, input: input('Generated title', true) })
    ).resolves.toEqual({ kind: 'refused' });
    expect(queries).toHaveLength(2);
    expect(queries[1]!.sql).toContain('update "cli_sessions_v2"');
    expect(queries[1]!.sql).toContain('returning ');
  });

  it('applies a generated title while the session still has its placeholder', async () => {
    const generatedRow = { ...RETURNED_ROW, title: 'Generated title' };
    const { db } = makeDb({
      existing: { title: PLACEHOLDER, updated_at: EXISTING_UPDATED_AT },
      updatedRows: [generatedRow],
    });

    await expect(
      applyReportedSessionTitle(db, { ...baseParams, input: input('Generated title', true) })
    ).resolves.toEqual({ kind: 'applied', row: generatedRow });
  });

  it('matches padded placeholders in the atomic update predicate', async () => {
    const generatedRow = { ...RETURNED_ROW, title: 'Generated title' };
    const { db, queries } = makeDb({
      existing: { title: `  ${PLACEHOLDER}  `, updated_at: EXISTING_UPDATED_AT },
      updatedRows: [generatedRow],
    });

    await expect(
      applyReportedSessionTitle(db, { ...baseParams, input: input('Generated title', true) })
    ).resolves.toEqual({ kind: 'applied', row: generatedRow });
    expect(queries).toHaveLength(2);
    expect(queries[1]!.sql).toMatch(
      /regexp_replace\("cli_sessions_v2"\."title",\s*\$\d+,\s*''\s*,\s*'g'\)\s*~\s*\$\d+/
    );
  });

  it('matches padded placeholders in the atomic update predicate for placeholder reports', async () => {
    const { db, queries } = makeDb({
      existing: { title: `  ${PLACEHOLDER}  `, updated_at: EXISTING_UPDATED_AT },
    });

    await expect(
      applyReportedSessionTitle(db, {
        ...baseParams,
        input: input(` ${PLACEHOLDER} `, false),
      })
    ).resolves.toEqual({ kind: 'applied', row: RETURNED_ROW });
    expect(queries).toHaveLength(2);
    expect(queries[1]!.sql).toMatch(
      /regexp_replace\("cli_sessions_v2"\."title",\s*\$\d+,\s*''\s*,\s*'g'\)\s*~\s*\$\d+/
    );
  });

  it('trims the full JavaScript whitespace set in the SQL placeholder predicate', async () => {
    const { db, queries } = makeDb({
      existing: { title: `\t\n${PLACEHOLDER}\r\v\f`, updated_at: EXISTING_UPDATED_AT },
    });

    await expect(
      applyReportedSessionTitle(db, {
        ...baseParams,
        input: input(`\u00A0${PLACEHOLDER}\u3000`, false),
      })
    ).resolves.toEqual({ kind: 'applied', row: RETURNED_ROW });
    expect(queries).toHaveLength(2);

    const params = queries[1]!.params;
    const trimPattern = params.find(
      param => typeof param === 'string' && param.includes('\\u0009')
    );
    expect(trimPattern).toBeDefined();
    const trimmed = `\t\n${PLACEHOLDER}\r\v\f`.replace(new RegExp(trimPattern as string, 'g'), '');
    expect(trimmed).toBe(PLACEHOLDER);
    expect(DEFAULT_SESSION_TITLE_PATTERN.test(trimmed)).toBe(true);
  });

  it('requires active organization access in both the read and write predicates', async () => {
    const { db, queries } = makeDb({
      existing: { title: PLACEHOLDER, updated_at: EXISTING_UPDATED_AT },
    });

    await expect(
      applyReportedSessionTitle(db, { ...baseParams, input: input(REAL_TITLE, false) })
    ).resolves.toEqual({ kind: 'applied', row: RETURNED_ROW });
    expect(queries).toHaveLength(2);
    for (const query of queries) {
      expect(query.sql).toContain('organization_memberships');
      expect(query.sql).toContain('"organizations"');
      expect(query.sql).toMatch(/"organization_id"\s+is\s+null/i);
    }
  });
});
