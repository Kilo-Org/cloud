import type { WorkerDb } from '@kilocode/db/client';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import { lockScopedUploadAccess, lockSessionUploadAccess } from './scoped-upload';

type UploadAccess = {
  personalDiffEligible: boolean;
  revision: string | null;
  organizationId: string | null;
};

const userId = 'oauth/upload-access-user';
const sessionId = 'ses_uploadaccessaaaaaaaaaa01';
const organizationId = '22222222-2222-4222-8222-222222222222';
const revision = '11111111-1111-4111-8111-111111111111';

type LockRow = {
  revision: string | null;
  organization_id: string | null;
  cloud_agent_session_id: string | null;
  cloud_agent_session_scope_id: string | null;
  cloud_agent_worktree_id: string | null;
  direct_member: boolean;
  inherited_member: boolean;
};

function makeRow(overrides: Partial<LockRow> = {}): LockRow {
  return {
    revision,
    organization_id: organizationId,
    cloud_agent_session_id: null,
    cloud_agent_session_scope_id: null,
    cloud_agent_worktree_id: null,
    direct_member: false,
    inherited_member: false,
    ...overrides,
  };
}

function makeTx(rows: LockRow[]) {
  const queries: { sql: string; params: unknown[] }[] = [];
  const dialect = new PgDialect();
  const execute = async <T>(query: SQL) => {
    queries.push(dialect.sqlToQuery(query));
    return { rows: rows as T[] };
  };
  return { tx: { execute } as unknown as Pick<WorkerDb, 'execute'>, queries };
}

const expectedAccess = (overrides: Partial<UploadAccess> = {}): UploadAccess => ({
  organizationId,
  revision,
  personalDiffEligible: false,
  ...overrides,
});

describe('lockUploadAccess', () => {
  it('locks account, session, and memberships in one statement in lock order', async () => {
    const { tx, queries } = makeTx([makeRow({ direct_member: true })]);

    await expect(lockScopedUploadAccess(tx, userId, sessionId, organizationId)).resolves.toEqual(
      expectedAccess()
    );

    expect(queries).toHaveLength(1);
    const [{ sql: text, params }] = queries;
    expect(text).toContain('WITH account AS MATERIALIZED');
    expect(text).toContain('session AS MATERIALIZED');
    expect(text.indexOf('kilocode_users')).toBeGreaterThanOrEqual(0);
    expect(text.indexOf('kilocode_users')).toBeLessThan(text.indexOf('cli_sessions_v2'));
    const sessionLockAt = text.indexOf('FOR NO KEY UPDATE OF s');
    const shareLockPositions = [...text.matchAll(/FOR SHARE/g)].map(match => match.index ?? -1);
    expect(shareLockPositions).toHaveLength(3);
    expect(shareLockPositions[0]).toBeLessThan(sessionLockAt);
    expect(sessionLockAt).toBeLessThan(shareLockPositions[1]);
    expect(shareLockPositions[1]).toBeLessThan(shareLockPositions[2]);
    expect(text).toContain('LEFT JOIN LATERAL');
    expect(text).toContain('deleted_at');
    expect(text).toContain('parent_organization_id');
    expect(text).toMatch(/INNER JOIN\s+"organizations"\s+AS\s+"parent_organizations"/);
    expect(text).toMatch(
      /INNER JOIN\s+"organization_memberships"\s+AS\s+"parent_organization_memberships"/
    );
    expect(text).not.toMatch(/INNER JOIN\s+"parent_organizations"/);
    expect(text).not.toMatch(/INNER JOIN\s+"parent_organization_memberships"/);
    expect(text).toContain(') AS direct ON true');
    expect(text).toContain(') AS inherited ON true');
    const directStart = text.indexOf('LEFT JOIN LATERAL');
    const directEnd = text.indexOf(') AS direct ON true', directStart);
    const directLateral = text.slice(directStart, directEnd);
    const inheritedStart = text.indexOf('LEFT JOIN LATERAL', directEnd);
    const inheritedEnd = text.indexOf(') AS inherited ON true', inheritedStart);
    const inheritedLateral = text.slice(inheritedStart, inheritedEnd);
    expect(directLateral).toContain('WHERE session.organization_id IS NOT NULL');
    expect(inheritedLateral).toContain('WHERE session.organization_id IS NOT NULL');
    expect(inheritedLateral).toContain('AND direct.id IS NULL');
    expect(text).not.toMatch(/ON session\.organization_id IS NOT NULL/);
    expect(text).not.toMatch(/ON session\.organization_id IS NOT NULL AND direct\.id IS NULL/);
    expect(params).toContain(organizationId);
  });

  it('returns access for direct and inherited organization members', async () => {
    for (const member of [{ direct_member: true }, { inherited_member: true }]) {
      const { tx, queries } = makeTx([makeRow(member)]);

      await expect(lockScopedUploadAccess(tx, userId, sessionId, organizationId)).resolves.toEqual(
        expectedAccess()
      );
      expect(queries).toHaveLength(1);
    }
  });

  it('refuses an organization session without a live membership', async () => {
    const { tx } = makeTx([makeRow()]);

    await expect(lockScopedUploadAccess(tx, userId, sessionId, organizationId)).resolves.toBe(
      false
    );
  });

  it('treats a missing or blocked account or session as not found', async () => {
    const { tx } = makeTx([]);
    await expect(lockScopedUploadAccess(tx, userId, sessionId, organizationId)).resolves.toBe(
      false
    );
  });

  it('returns personal eligibility only when every cloud-agent scope field is null', async () => {
    const personal = { organization_id: null, direct_member: false, inherited_member: false };
    const eligible = makeTx([makeRow(personal)]);
    await expect(lockScopedUploadAccess(eligible.tx, userId, sessionId, null)).resolves.toEqual({
      organizationId: null,
      revision,
      personalDiffEligible: true,
    });
    expect(eligible.queries).toHaveLength(1);
    expect(eligible.queries[0].sql).toContain('s.organization_id IS NULL');
    expect(eligible.queries[0].params).not.toContain(organizationId);

    for (const scope of [
      { cloud_agent_session_id: 'cloud-agent' },
      { cloud_agent_session_scope_id: 'scope' },
      { cloud_agent_worktree_id: 'worktree' },
    ] satisfies Partial<LockRow>[]) {
      const scoped = makeTx([makeRow({ ...personal, ...scope })]);
      await expect(lockScopedUploadAccess(scoped.tx, userId, sessionId, null)).resolves.toEqual({
        organizationId: null,
        revision,
        personalDiffEligible: false,
      });
    }
  });

  it('checks the locked session organization when no organization is supplied', async () => {
    const { tx, queries } = makeTx([makeRow({ inherited_member: true })]);

    await expect(lockSessionUploadAccess(tx, userId, sessionId)).resolves.toEqual(expectedAccess());
    expect(queries).toHaveLength(1);
    expect(queries[0].params).not.toContain(organizationId);
    expect(queries[0].sql).not.toMatch(/AND s\.organization_id (?:IS NULL|=)/);
  });
});
