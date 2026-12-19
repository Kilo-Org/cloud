import { getWorkerDb } from '@kilocode/db/client';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it, vi } from 'vitest';
import type { RouteRecord } from './routes.js';
import {
  createWorkspaceHistoryReader,
  workspaceHistorySessionsStatement,
} from './workspace-history.js';

const workspaceId = 'worktree_6a7199ec-d6d7-4788-b5a5-d74960f401e3';
const route: RouteRecord = {
  sessionId: 'workspace_anchor',
  spec: {
    sessionId: 'workspace_anchor',
    kiloSessionId: `ses_${'a'.repeat(26)}`,
    directory: '/workspace/project',
    attemptId: 'attempt',
    runtimeIsolation: 'per-session',
    kilo: {
      scopeId: workspaceId,
      token: 'test-token',
      targets: {
        backendBaseUrl: 'https://backend.test',
        providerBaseUrl: 'https://provider.test',
        sessionIngestBaseUrl: 'https://ingest.test',
      },
    },
  },
  credentialSource: {
    userId: 'oauth/example',
    kiloSessionId: `ses_${'a'.repeat(26)}`,
    kiloToken: 'test-token',
  },
  state: 'preparing',
  grant: null,
  environment: null,
  attemptId: 'attempt',
  attemptDeadlineAt: 100,
  reason: null,
};

// Only render SQL: these policy checks do not need a running PostgreSQL server.
const db = getWorkerDb('postgres://unused:unused@localhost/unused');

describe('workspace history ownership statement', () => {
  it('accepts production stored routes retaining the runtime isolation compatibility field', () => {
    expect(route.spec.runtimeIsolation).toBe('per-session');
    expect(workspaceHistorySessionsStatement(db, route)).not.toBeNull();
  });

  it('expands the manifest and the live legacy roots newest first and bounds the preload', () => {
    const statement = workspaceHistorySessionsStatement(db, route);
    const query = new PgDialect().sqlToQuery(statement!);
    expect(query.sql).toContain("entry->>'cloudAgentSessionId'");
    expect(query.sql).toContain("entry->>'sessionId'");
    // The manifest wins a duplicate; the legacy root is the pre-manifest fallback.
    expect(query.sql).toContain('AND NOT EXISTS');
    expect(query.sql).toContain('SELECT 1 FROM manifest WHERE manifest.kilo_session_id');
    expect(query.sql).toContain('JOIN cli_sessions_v2 AS legacy');
    expect(query.sql).toContain('ORDER BY sort_at DESC, kilo_session_id DESC');
    expect(query.params).toContain(5);
    expect(query.sql).toContain('"cloud_agent_worktrees"."deletion_started_at" is null');
  });

  it('projects only the needed workspace columns and sorts native timestamps once', () => {
    const query = new PgDialect().sqlToQuery(workspaceHistorySessionsStatement(db, route)!);
    expect(query.sql).toContain(
      'SELECT worktree_id, kilo_user_id, organization_id, session_manifest'
    );
    expect(query.sql).not.toContain('SELECT *');
    expect(query.sql).not.toContain('to_char(');
    expect(query.sql).toContain("(entry->>'createdAt')::timestamptz");
    expect(query.sql).toContain(
      'coalesce(legacy.last_activity_at, legacy.updated_at, legacy.created_at) AS sort_at'
    );
    expect(query.sql).not.toContain('sort_at::timestamptz');
    expect(query.sql).not.toContain('DISTINCT ON');
    expect(query.sql.match(/ORDER BY/g)).toHaveLength(1);
  });

  it('authorizes a pre-manifest anchor through its live legacy root row', () => {
    const query = new PgDialect().sqlToQuery(workspaceHistorySessionsStatement(db, route)!);
    expect(query.sql).toContain('FROM cli_sessions_v2 AS anchor');
    expect(query.sql).toContain('anchor.session_id =');
    expect(query.sql).toContain('anchor.cloud_agent_session_id =');
    expect(query.sql).toContain('OR EXISTS');
  });

  it('checks workspace, owner and personal scope for the workspace ledger', () => {
    const query = new PgDialect().sqlToQuery(workspaceHistorySessionsStatement(db, route)!);
    expect(query.sql).toContain('"cloud_agent_worktrees"."kilo_user_id" =');
    expect(query.sql).toContain('"cloud_agent_worktrees"."organization_id" is null');
    expect(query.sql).toContain('CROSS JOIN cli_sessions_v2 AS legacy');
    expect(query.sql).toContain('legacy.kilo_user_id =');
    expect(query.sql).toContain('legacy.cloud_agent_worktree_id =');
    expect(query.sql).toContain('legacy.organization_id IS NULL');
    expect(query.params.filter(value => value === 'oauth/example')).toHaveLength(2);
    expect(query.params).toContain(workspaceId);
    expect(query.params).toContain(route.sessionId);
    expect(query.params).toContain(route.spec.kiloSessionId);
    // Personal workspace history never consults organization membership.
    expect(query.sql).not.toContain('active_member_membership');
  });

  it('requires the exact organization and both target session ids on sibling page reads', () => {
    const orgId = '777b0ec6-4261-4bf0-ae06-b0c466ca49a3';
    const target = { sessionId: 'workspace_sibling', kiloSessionId: `ses_${'b'.repeat(26)}` };
    const scoped = { ...route, credentialSource: { ...route.credentialSource!, orgId } };
    const query = new PgDialect().sqlToQuery(
      workspaceHistorySessionsStatement(db, scoped, target)!
    );
    expect(query.params.filter(value => value === orgId)).toHaveLength(2);
    expect(query.params.filter(value => value === target.sessionId)).toHaveLength(1);
    expect(query.params.filter(value => value === target.kiloSessionId)).toHaveLength(2);
    expect(query.sql).not.toContain('ORDER BY sort_at');
    expect(query.sql).not.toContain('"organization_id" is null');
    expect(query.sql).toContain('legacy.organization_id =');
    // Organization-scoped reads require live organization membership for the source user.
    expect(query.sql).toContain('"active_member_membership"."organization_id" =');
    expect(query.sql).toContain('"active_member_membership"."kilo_user_id" =');
    expect(query.sql).toContain('"active_member_organization"."deleted_at" is null');
    expect(query.params.filter(value => value === 'oauth/example')).toHaveLength(4);
  });

  it('requires active organization membership for organization-scoped discovery', () => {
    const orgId = '777b0ec6-4261-4bf0-ae06-b0c466ca49a3';
    const scoped = { ...route, credentialSource: { ...route.credentialSource!, orgId } };
    const query = new PgDialect().sqlToQuery(workspaceHistorySessionsStatement(db, scoped)!);
    expect(query.sql).toContain('"active_member_membership"."organization_id" =');
    expect(query.sql).toContain('"active_member_membership"."kilo_user_id" =');
    expect(query.sql).toContain('"active_member_organization"."deleted_at" is null');
    expect(query.params.filter(value => value === 'oauth/example')).toHaveLength(4);
  });

  it.each([
    { ...route, credentialSource: null },
    { ...route, state: 'failed' as const },
    {
      ...route,
      spec: { ...route.spec, kilo: { ...route.spec.kilo!, scopeId: 'not-a-workspace' } },
    },
  ])('does not authorize a missing, failed or invalid workspace route (%j)', candidate => {
    expect(workspaceHistorySessionsStatement(db, candidate)).toBeNull();
  });
});

describe('workspace history preload authorization', () => {
  const target = { sessionId: 'workspace_sibling', kiloSessionId: `ses_${'b'.repeat(26)}` };

  it('authorizes all discovered sibling pages with one ledger read during the preload', async () => {
    const read = vi.fn(async () => [target]);
    const reader = createWorkspaceHistoryReader(read);
    expect(await reader.readRecent(route)).toEqual([target]);
    for (let page = 0; page < 10; page++) expect(await reader.authorize(route, target)).toBe(true);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('rechecks the ledger after ten seconds without extending the grant on page reads', async () => {
    let now = 0;
    const read = vi.fn(async () => [target]);
    const reader = createWorkspaceHistoryReader(read, () => now);
    await reader.readRecent(route);
    now = 9_999;
    expect(await reader.authorize(route, target)).toBe(true);
    now = 10_000;
    read.mockResolvedValue([]);
    expect(await reader.authorize(route, target)).toBe(false);
    expect(read).toHaveBeenCalledTimes(2);
    expect(read).toHaveBeenLastCalledWith(route, target);
  });

  it.each([
    { ...route, sessionId: 'workspace_other' },
    { ...route, attemptId: 'new-attempt' },
    { ...route, spec: { ...route.spec, kiloSessionId: 'ses_other' } },
    { ...route, spec: { ...route.spec, kilo: { ...route.spec.kilo!, scopeId: 'other' } } },
    { ...route, credentialSource: { ...route.credentialSource!, userId: 'oauth/other' } },
    { ...route, credentialSource: { ...route.credentialSource!, orgId: 'other-org' } },
    { ...route, credentialSource: null },
  ])('does not reuse authorization for a changed route (%j)', async changed => {
    const read = vi.fn(async () => [target]);
    const reader = createWorkspaceHistoryReader(read);
    await reader.readRecent(route);
    read.mockResolvedValue([]);
    expect(await reader.authorize(changed, target)).toBe(false);
    expect(read).toHaveBeenLastCalledWith(changed, target);
  });

  it('denies failed routes and rechecks undiscovered or mismatched native sessions', async () => {
    const read = vi.fn(async () => [target]);
    const reader = createWorkspaceHistoryReader(read);
    await reader.readRecent(route);
    expect(await reader.authorize({ ...route, state: 'failed' }, target)).toBe(false);
    expect(read).toHaveBeenCalledTimes(1);
    read.mockResolvedValue([]);
    const other = { ...target, kiloSessionId: 'ses_other' };
    expect(await reader.authorize(route, other)).toBe(false);
    expect(read).toHaveBeenLastCalledWith(route, other);
  });

  it('does not reuse discovery across sockets or cache discovery failures', async () => {
    const read = vi.fn(async () => [target]);
    const first = createWorkspaceHistoryReader(read);
    const second = createWorkspaceHistoryReader(read);
    await first.readRecent(route);
    read.mockRejectedValueOnce(new Error('unavailable'));
    await expect(second.readRecent(route)).rejects.toThrow('unavailable');
    read.mockResolvedValue([]);
    expect(await second.authorize(route, target)).toBe(false);
    expect(read).toHaveBeenCalledTimes(3);
  });
});
