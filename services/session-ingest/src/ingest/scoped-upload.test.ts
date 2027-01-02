import { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it, vi } from 'vitest';
import { lockScopedUploadAccess, lockSessionUploadAccess } from './scoped-upload';

type UploadLockTx = Parameters<typeof lockScopedUploadAccess>[0];

type LockRow = {
  organizationId: string | null;
  cloudAgentSessionId: string | null;
  cloudAgentSessionScopeId: string | null;
  cloudAgentWorktreeId: string | null;
  authorized: boolean;
};

const personalRow: LockRow = {
  organizationId: null,
  cloudAgentSessionId: null,
  cloudAgentSessionScopeId: null,
  cloudAgentWorktreeId: null,
  authorized: true,
};

function makeTx(row: LockRow | undefined) {
  const execute = vi.fn(async (_query: unknown) => ({ rows: row === undefined ? [] : [row] }));
  return {
    tx: { execute } as unknown as UploadLockTx,
    execute,
  };
}

function compile(query: unknown) {
  expect(query).toBeInstanceOf(SQL);
  return new PgDialect().sqlToQuery(query as SQL);
}

describe('scoped upload access lock', () => {
  it('locks a personal upload with one direct statement and preserves lock order', async () => {
    const { tx, execute } = makeTx(personalRow);

    await expect(lockScopedUploadAccess(tx, 'usr_1', 'ses_1', null)).resolves.toEqual({
      organizationId: null,
      personalDiffEligible: true,
    });

    expect(execute).toHaveBeenCalledTimes(1);
    const { sql, params } = compile(execute.mock.calls[0]?.[0]);
    expect(sql).not.toContain('account_and_session');
    expect(sql).not.toContain('organization_memberships');
    expect(sql).toMatch(/"cli_sessions_v2"\."organization_id" is null/i);
    const accountLock = sql.search(/FOR SHARE OF "kilocode_users"/i);
    const sessionLock = sql.search(/FOR NO KEY UPDATE OF "cli_sessions_v2"/i);
    expect(accountLock).toBeGreaterThanOrEqual(0);
    expect(sessionLock).toBeGreaterThan(accountLock);
    expect(params).toEqual(expect.arrayContaining(['usr_1', 'ses_1']));
  });

  it('requires all cloud agent columns to be null for personal diff eligibility', async () => {
    const { tx, execute } = makeTx({
      ...personalRow,
      cloudAgentWorktreeId: 'worktree_1',
    });

    await expect(lockScopedUploadAccess(tx, 'usr_1', 'ses_1', null)).resolves.toEqual({
      organizationId: null,
      personalDiffEligible: false,
    });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('returns false when the account or session is missing', async () => {
    const { tx, execute } = makeTx(undefined);

    await expect(lockScopedUploadAccess(tx, 'usr_1', 'ses_1', null)).resolves.toBe(false);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('authorizes a direct organization membership in the same single statement', async () => {
    const { tx, execute } = makeTx({
      ...personalRow,
      organizationId: 'org_1',
      cloudAgentSessionId: 'hosted',
    });

    await expect(lockScopedUploadAccess(tx, 'usr_1', 'ses_1', 'org_1')).resolves.toEqual({
      organizationId: 'org_1',
      personalDiffEligible: false,
    });

    expect(execute).toHaveBeenCalledTimes(1);
    const { sql, params } = compile(execute.mock.calls[0]?.[0]);
    expect(sql).toContain('WITH account_and_session AS MATERIALIZED');
    expect(sql).toContain('direct_access AS MATERIALIZED');
    expect(sql).toContain('inherited_access AS MATERIALIZED');
    expect(sql).toMatch(/FOR SHARE OF "organization_memberships", "organizations"/i);
    expect(sql).toMatch(
      /FOR SHARE OF "organizations", parent_organizations, parent_organization_memberships/i
    );
    expect(sql).toMatch(
      /CASE\s+WHEN a\.organization_id IS NULL THEN true\s+WHEN EXISTS \(SELECT 1 FROM direct_access\) THEN true\s+ELSE EXISTS \(SELECT 1 FROM inherited_access\)\s+END AS authorized/i
    );
    expect(sql).toMatch(/"organizations"\."deleted_at" is null/i);
    expect(sql).toMatch(/"parent_organizations"\."deleted_at" is null/i);
    expect(sql).toContain(
      '"organization_service_accounts"."kilo_user_id" = "organization_memberships"."kilo_user_id"'
    );
    expect(sql).toContain(
      '"organization_service_accounts"."kilo_user_id" = "parent_organization_memberships"."kilo_user_id"'
    );
    const inheritedAccess = sql.slice(sql.indexOf('inherited_access AS MATERIALIZED'));
    expect(inheritedAccess).toMatch(
      /WHERE a\.organization_id IS NOT NULL\s+AND "organizations"\."deleted_at" is null\s+FOR SHARE OF "organizations", parent_organizations, parent_organization_memberships/i
    );
    const accountLock = sql.search(/FOR SHARE OF "kilocode_users"/i);
    const sessionLock = sql.search(/FOR NO KEY UPDATE OF "cli_sessions_v2"/i);
    expect(accountLock).toBeGreaterThanOrEqual(0);
    expect(sessionLock).toBeGreaterThan(accountLock);
    expect(params).toEqual(expect.arrayContaining(['usr_1', 'ses_1', 'org_1']));
  });

  it('returns false when organization membership is not authorized', async () => {
    const { tx, execute } = makeTx({
      ...personalRow,
      organizationId: 'org_1',
      authorized: false,
    });

    await expect(lockScopedUploadAccess(tx, 'usr_1', 'ses_1', 'org_1')).resolves.toBe(false);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('uses the session organization for an upload that names none', async () => {
    const personal = makeTx({ ...personalRow, cloudAgentSessionId: 'hosted' });
    await expect(lockSessionUploadAccess(personal.tx, 'usr_1', 'ses_1')).resolves.toEqual({
      organizationId: null,
      personalDiffEligible: false,
    });
    expect(personal.execute).toHaveBeenCalledTimes(1);
    const personalSql = compile(personal.execute.mock.calls[0]?.[0]);
    expect(personalSql.sql).not.toContain('"cli_sessions_v2"."organization_id" =');

    const organization = makeTx({
      ...personalRow,
      organizationId: 'org_2',
      cloudAgentSessionId: 'hosted',
    });
    await expect(lockSessionUploadAccess(organization.tx, 'usr_1', 'ses_1')).resolves.toEqual({
      organizationId: 'org_2',
      personalDiffEligible: false,
    });
    expect(organization.execute).toHaveBeenCalledTimes(1);
    expect(organization.execute.mock.calls[0]?.[0]).toBeInstanceOf(SQL);
  });

  it('returns false for a session organization without membership', async () => {
    const { tx, execute } = makeTx({
      ...personalRow,
      organizationId: 'org_2',
      authorized: false,
    });

    await expect(lockSessionUploadAccess(tx, 'usr_1', 'ses_1')).resolves.toBe(false);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('locks a personal upload with a shared session lock in share mode', async () => {
    const { tx, execute } = makeTx(personalRow);

    await expect(lockScopedUploadAccess(tx, 'usr_1', 'ses_1', null, 'share')).resolves.toEqual({
      organizationId: null,
      personalDiffEligible: true,
    });

    expect(execute).toHaveBeenCalledTimes(1);
    const { sql } = compile(execute.mock.calls[0]?.[0]);
    expect(sql).toMatch(/FOR SHARE OF "kilocode_users", "cli_sessions_v2"/i);
    expect(sql).not.toMatch(/FOR NO KEY UPDATE/i);
  });

  it('locks an org upload with a shared session lock in share mode', async () => {
    const { tx, execute } = makeTx({
      ...personalRow,
      organizationId: 'org_1',
      cloudAgentSessionId: 'hosted',
    });

    await expect(lockScopedUploadAccess(tx, 'usr_1', 'ses_1', 'org_1', 'share')).resolves.toEqual({
      organizationId: 'org_1',
      personalDiffEligible: false,
    });

    expect(execute).toHaveBeenCalledTimes(1);
    const { sql } = compile(execute.mock.calls[0]?.[0]);
    expect(sql).toMatch(/FOR SHARE OF "kilocode_users", "cli_sessions_v2"/i);
    expect(sql).not.toMatch(/FOR NO KEY UPDATE/i);
  });

  it('locks a session upload in share mode without a no key update clause', async () => {
    const { tx, execute } = makeTx({
      ...personalRow,
      organizationId: 'org_2',
      cloudAgentSessionId: 'hosted',
    });

    await expect(lockSessionUploadAccess(tx, 'usr_1', 'ses_1', 'share')).resolves.toEqual({
      organizationId: 'org_2',
      personalDiffEligible: false,
    });

    expect(execute).toHaveBeenCalledTimes(1);
    const { sql } = compile(execute.mock.calls[0]?.[0]);
    expect(sql).toMatch(/FOR SHARE OF "kilocode_users", "cli_sessions_v2"/i);
    expect(sql).not.toMatch(/FOR NO KEY UPDATE/i);
  });
});
