import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pg-proxy';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { WorkerDb } from '@kilocode/db/client';
import { cli_sessions_v2 } from '@kilocode/db/schema';
import {
  DEFAULT_SESSION_TITLE_PATTERN,
  formatDefaultSessionTitle,
  isDefaultSessionTitle,
} from '@kilocode/session-ingest-contracts';

import type { SessionEventDbRow } from '../session-events';
import { applyReportedSessionTitle, type ReportedSessionTitleInput } from './session-title';

const legacySso = vi.hoisted(() => ({ checkLegacyOrganizationSso: vi.fn() }));
vi.mock('./legacy-organization-sso', () => ({
  checkLegacyOrganizationSso: legacySso.checkLegacyOrganizationSso,
}));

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
type ExistingRow = {
  title: string | null;
  updated_at: string;
  organization_id?: string | null;
};

function makeDb(
  options: {
    existing?: ExistingRow | null;
    updatedRows?: SessionEventDbRow[];
  } = {}
) {
  const queries: Query[] = [];
  const db = drizzle(async (sql, params) => {
    queries.push({ sql, params: [...params] });
    const normalized = sql.trimStart().toLowerCase();
    if (normalized.startsWith('select')) {
      const existing = options.existing ?? null;
      if (!existing) return { rows: [] };
      if (normalized.startsWith('select "session_id"')) {
        return { rows: [[RETURNED_ROW.session_id]] };
      }
      if (normalized.startsWith('select "title", "updated_at", "organization_id"')) {
        return {
          rows: [[existing.title, existing.updated_at, existing.organization_id ?? null]],
        };
      }
      return { rows: [[existing.title, existing.updated_at]] };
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

function expectPreservedUpdatedAt(sql: string, params: unknown[]) {
  expect(sql).toMatch(/"updated_at"\s*=\s*"cli_sessions_v2"\."updated_at"/i);
  expect(params).not.toContain(EXISTING_UPDATED_AT);
}

describe('applyReportedSessionTitle', () => {
  beforeEach(() => {
    legacySso.checkLegacyOrganizationSso.mockReset();
  });

  it('applies a real non-generated title with one update statement', async () => {
    const { db, queries } = makeDb({
      existing: { title: PLACEHOLDER, updated_at: EXISTING_UPDATED_AT },
    });

    const result = await applyReportedSessionTitle(db, {
      ...baseParams,
      input: input(REAL_TITLE, false),
    });

    expect(result).toEqual({ kind: 'applied', row: RETURNED_ROW });
    expect(queries).toHaveLength(1);
    const updateQuery = queries[0]!;
    expect(updateQuery.sql).toMatch(/^update "cli_sessions_v2" set "title" = \$1,/);
    expectPreservedUpdatedAt(updateQuery.sql, updateQuery.params);
    expect(updateQuery.params[0]).toBe(REAL_TITLE);
    expect(updateQuery.sql).toContain(
      'returning "session_id", "created_at", "updated_at", "title", "created_on_platform", "organization_id", "git_url", "git_branch", "parent_session_id", "cloud_agent_worktree_id", "status", "status_updated_at"'
    );
    expect(updateQuery.sql).not.toContain('"live_summary"');
    expect(updateQuery.sql).not.toContain('"briefing_excerpt"');
    expect(updateQuery.sql).toContain('organization_memberships');
    expect(updateQuery.sql).toContain('"organizations"');
    expect(updateQuery.sql).toMatch(/"organization_id"\s+is\s+null/i);
  });

  it('applies a placeholder non-generated title with one guarded update statement', async () => {
    const placeholderRow = { ...RETURNED_ROW, title: PLACEHOLDER };
    const { db, queries } = makeDb({
      existing: { title: PLACEHOLDER, updated_at: EXISTING_UPDATED_AT },
      updatedRows: [placeholderRow],
    });

    const result = await applyReportedSessionTitle(db, {
      ...baseParams,
      input: input(PLACEHOLDER, false),
    });

    expect(result).toEqual({ kind: 'applied', row: placeholderRow });
    expect(queries).toHaveLength(1);
    const updateQuery = queries[0]!;
    expect(updateQuery.sql).toMatch(/^update "cli_sessions_v2" set "title" = \$1,/);
    expectPreservedUpdatedAt(updateQuery.sql, updateQuery.params);
    expect(updateQuery.params[0]).toBe(PLACEHOLDER);
    expect(updateQuery.sql).toMatch(/"title"\s+is\s+null/i);
    expect(updateQuery.sql).toContain('~');
    expect(updateQuery.params).toContain(DEFAULT_SESSION_TITLE_PATTERN.source);
  });

  it('returns not_found when a real-title update matches no row without reading', async () => {
    const { db, queries } = makeDb({ existing: null, updatedRows: [] });

    await expect(
      applyReportedSessionTitle(db, { ...baseParams, input: input(REAL_TITLE, false) })
    ).resolves.toEqual({ kind: 'not_found' });
    expect(queries).toHaveLength(1);
    expect(queries[0]!.sql).toMatch(/^update "cli_sessions_v2"/);
  });

  it('refuses an accessible placeholder refusal after the guarded update misses', async () => {
    const { db, queries } = makeDb({
      existing: { title: REAL_TITLE, updated_at: EXISTING_UPDATED_AT },
      updatedRows: [],
    });

    await expect(
      applyReportedSessionTitle(db, { ...baseParams, input: input(PLACEHOLDER, false) })
    ).resolves.toEqual({ kind: 'refused' });
    expect(queries).toHaveLength(2);
    expect(queries[0]!.sql).toMatch(/^update "cli_sessions_v2"/);
    expect(queries[0]!.sql).toContain('~');
    expect(queries[1]!.sql).toMatch(/^select "session_id" from "cli_sessions_v2"/);
    for (const query of queries) {
      expect(query.sql).toContain('organization_memberships');
      expect(query.sql).toContain('"organizations"');
      expect(query.sql).toMatch(/"organization_id"\s+is\s+null/i);
    }
  });

  it('returns not_found when the placeholder fallback read finds no accessible session', async () => {
    const { db, queries } = makeDb({ existing: null, updatedRows: [] });

    await expect(
      applyReportedSessionTitle(db, { ...baseParams, input: input(PLACEHOLDER, false) })
    ).resolves.toEqual({ kind: 'not_found' });
    expect(queries).toHaveLength(2);
    expect(queries[0]!.sql).toMatch(/^update "cli_sessions_v2"/);
    expect(queries[1]!.sql).toMatch(/^select "session_id" from "cli_sessions_v2"/);
  });

  it('retains the explicit scope predicate on updates and fallback reads', async () => {
    const scope = eq(cli_sessions_v2.cloud_agent_session_id, 'cloud-agent-session-1');
    const { db, queries } = makeDb({
      existing: { title: REAL_TITLE, updated_at: EXISTING_UPDATED_AT },
      updatedRows: [],
    });

    await expect(
      applyReportedSessionTitle(db, {
        ...baseParams,
        input: input(PLACEHOLDER, false),
        scope,
      })
    ).resolves.toEqual({ kind: 'refused' });
    expect(queries).toHaveLength(2);
    for (const query of queries) {
      expect(query.sql).toContain('"cloud_agent_session_id" =');
      expect(query.params).toContain('cloud-agent-session-1');
    }
  });

  it('refuses a generated title once the session has a real title', async () => {
    const { db, queries } = makeDb({
      existing: { title: REAL_TITLE, updated_at: EXISTING_UPDATED_AT },
    });

    await expect(
      applyReportedSessionTitle(db, { ...baseParams, input: input('Generated title', true) })
    ).resolves.toEqual({ kind: 'refused' });
    expect(queries).toHaveLength(1);
    expect(queries[0]!.sql).toMatch(/^select "title", "updated_at" from "cli_sessions_v2"/);
  });

  it('applies a generated title with a read followed by the placeholder CAS update', async () => {
    const generatedRow = { ...RETURNED_ROW, title: 'Generated title' };
    const { db, queries } = makeDb({
      existing: { title: PLACEHOLDER, updated_at: EXISTING_UPDATED_AT },
      updatedRows: [generatedRow],
    });

    await expect(
      applyReportedSessionTitle(db, { ...baseParams, input: input('Generated title', true) })
    ).resolves.toEqual({ kind: 'applied', row: generatedRow });
    expect(queries).toHaveLength(2);
    expect(queries[0]!.sql).toMatch(/^select "title", "updated_at" from "cli_sessions_v2"/);
    expect(queries[1]!.sql).toMatch(/^update "cli_sessions_v2"/);
    expect(queries[1]!.sql).toMatch(/"title"\s*=/i);
    expect(queries[1]!.params).toContain(PLACEHOLDER);
    expectPreservedUpdatedAt(queries[1]!.sql, queries[1]!.params);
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

  it.each(['sso_required', 'unavailable'] as const)(
    'requires legacy interactive SSO admission before writing and returns %s',
    async outcome => {
      legacySso.checkLegacyOrganizationSso.mockResolvedValue(outcome);
      const { db, queries } = makeDb({
        existing: {
          title: REAL_TITLE,
          updated_at: EXISTING_UPDATED_AT,
          organization_id: 'org_1',
        },
      });

      await expect(
        applyReportedSessionTitle(db, {
          ...baseParams,
          input: input('Legacy Rename', false),
          connectionString: 'postgres://test',
          legacyInteractive: true,
          legacyOrganizationId: 'org_1',
        })
      ).resolves.toEqual({ kind: outcome });
      expect(queries).toHaveLength(1);
      expect(queries[0]!.sql).toContain('"organization_id"');
      expect(legacySso.checkLegacyOrganizationSso).toHaveBeenCalledWith(
        expect.objectContaining({
          connectionString: 'postgres://test',
          kiloUserId: baseParams.kiloUserId,
          organizationId: 'org_1',
          legacyInteractive: true,
        })
      );
    }
  );

  it('returns unavailable for legacy interactive credentials without a connection string', async () => {
    const { db, queries } = makeDb({
      existing: {
        title: PLACEHOLDER,
        updated_at: EXISTING_UPDATED_AT,
        organization_id: 'org_1',
      },
    });

    await expect(
      applyReportedSessionTitle(db, {
        ...baseParams,
        input: input(REAL_TITLE, false),
        legacyInteractive: true,
        legacyOrganizationId: 'org_1',
      })
    ).resolves.toEqual({ kind: 'unavailable' });
    expect(queries).toHaveLength(1);
    expect(legacySso.checkLegacyOrganizationSso).not.toHaveBeenCalled();
  });

  it('applies a legacy interactive title after SSO admission with a scoped update', async () => {
    legacySso.checkLegacyOrganizationSso.mockResolvedValue('admitted');
    const { db, queries } = makeDb({
      existing: {
        title: PLACEHOLDER,
        updated_at: EXISTING_UPDATED_AT,
        organization_id: 'org_1',
      },
      updatedRows: [{ ...RETURNED_ROW, title: 'Legacy Rename' }],
    });

    const result = await applyReportedSessionTitle(db, {
      ...baseParams,
      input: input('Legacy Rename', false),
      connectionString: 'postgres://test',
      legacyInteractive: true,
      legacyOrganizationId: 'org_1',
    });

    expect(result).toEqual({ kind: 'applied', row: { ...RETURNED_ROW, title: 'Legacy Rename' } });
    expect(queries).toHaveLength(2);
    expect(queries[0]!.sql).toMatch(/^select "title", "updated_at", "organization_id"/);
    expect(queries[1]!.sql).toMatch(/^update "cli_sessions_v2"/);
    expect(queries[1]!.sql).toMatch(/"organization_id"\s*=\s*\$\d+/i);
    expect(queries[1]!.params).toContain('org_1');
    expectPreservedUpdatedAt(queries[1]!.sql, queries[1]!.params);
    expect(legacySso.checkLegacyOrganizationSso).toHaveBeenCalledTimes(1);
  });
});
