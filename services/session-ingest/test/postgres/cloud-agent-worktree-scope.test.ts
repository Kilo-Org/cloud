import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDrizzleClient } from '@kilocode/db/client';
import type { CloudAgentSessionScopeV2 } from '@kilocode/session-ingest-contracts';
import { cloudAgentOrganizationIdSchema } from '@kilocode/session-ingest-contracts';
import { sql } from 'drizzle-orm';
import {
  CLOUD_AGENT_SCOPE_MAX_ANCESTRY_DEPTH,
  resolveScopedChildSession,
  resolveScopedCreateParent,
} from '../../src/services/cloud-agent-worktree-scope';

const userId = 'oauth/scope-test';
const organizationId = '33333333-3333-4333-8333-333333333333';
const assertedOrganizationId = cloudAgentOrganizationIdSchema.parse(organizationId);
const scope: CloudAgentSessionScopeV2 = {
  worktreeId: 'worktree_test',
  organizationId: null,
  memberRootKiloSessionIds: ['root'],
};
let client: ReturnType<typeof createDrizzleClient>;

beforeAll(async () => {
  const connectionString = process.env.POSTGRES_URL;
  if (!connectionString) throw new Error('Set POSTGRES_URL to a local test database');
  if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(connectionString).hostname)) {
    throw new Error('The scope tests require a local PostgreSQL database');
  }
  client = createDrizzleClient({ connectionString, poolConfig: { max: 1 }, ssl: false });
  // Session-local tables test the real queries without changing shared data.
  await client.db.execute(sql`
    CREATE TEMP TABLE cli_sessions_v2 (
      session_id text NOT NULL,
      kilo_user_id text NOT NULL,
      parent_session_id text,
      organization_id uuid,
      cloud_agent_session_id text,
      cloud_agent_session_scope_id text,
      cloud_agent_worktree_id text,
      PRIMARY KEY (session_id, kilo_user_id)
    );
    CREATE TEMP TABLE organizations (
      id uuid PRIMARY KEY,
      parent_organization_id uuid,
      deleted_at timestamptz
    );
    CREATE TEMP TABLE organization_memberships (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      organization_id uuid NOT NULL,
      kilo_user_id text NOT NULL,
      role text NOT NULL
    );
    CREATE TEMP TABLE organization_service_accounts (
      kilo_user_id text NOT NULL,
      status text NOT NULL,
      deleted_at timestamptz
    )
  `);
});

afterAll(async () => {
  if (client) await client.pool.end();
});

beforeEach(async () => {
  vi.restoreAllMocks();
  await client.db.execute(sql`
    TRUNCATE pg_temp.cli_sessions_v2, pg_temp.organizations,
      pg_temp.organization_memberships, pg_temp.organization_service_accounts
  `);
  await client.db.execute(sql`
    INSERT INTO pg_temp.organizations (id, parent_organization_id, deleted_at)
    VALUES (${organizationId}::uuid, NULL, NULL)
  `);
  await client.db.execute(sql`
    INSERT INTO pg_temp.organization_memberships (organization_id, kilo_user_id, role)
    VALUES (${organizationId}::uuid, ${userId}, 'member')
  `);
});

async function insertSession(
  sessionId: string,
  parentSessionId: string | null,
  overrides: {
    userId?: string;
    organizationId?: string | null;
    worktreeId?: string;
    rootScopeId?: string | null;
  } = {}
) {
  const rootScopeId =
    overrides.rootScopeId === undefined ? 'workspace_root' : overrides.rootScopeId;
  await client.db.execute(sql`
    INSERT INTO pg_temp.cli_sessions_v2 (
      session_id, kilo_user_id, parent_session_id, organization_id,
      cloud_agent_session_id, cloud_agent_session_scope_id, cloud_agent_worktree_id
    ) VALUES (
      ${sessionId}, ${overrides.userId ?? userId}, ${parentSessionId},
      ${overrides.organizationId ?? null}, ${parentSessionId === null ? 'workspace_root' : null},
      ${rootScopeId}, ${overrides.worktreeId ?? scope.worktreeId}
    )
  `);
}

function resolveChild(assertedScope = scope, sessionId = 'child') {
  return resolveScopedChildSession(client.db, {
    kiloUserId: userId,
    sessionId,
    scope: assertedScope,
  });
}

function resolveParent(parentSessionId = 'parent', assertedScope = scope) {
  return resolveScopedCreateParent(client.db, {
    kiloUserId: userId,
    parentSessionId,
    scope: assertedScope,
  });
}

function expectedChildResolution() {
  return {
    kind: 'ok',
    rootScopeId: 'workspace_root',
    memberRootSessionId: 'root',
  } as const;
}

describe('scoped ancestry PostgreSQL queries', () => {
  it('resolves a child and a create parent through the same bounded ancestry query', async () => {
    await insertSession('root', null, { rootScopeId: null });
    await insertSession('parent', 'root');
    await insertSession('child', 'parent');
    expect(await resolveChild()).toEqual(expectedChildResolution());
    expect(await resolveParent()).toMatchObject({
      kind: 'ok',
      memberRootScopeId: 'workspace_root',
      memberRoot: { sessionId: 'root' },
    });
  });

  it.each([CLOUD_AGENT_SCOPE_MAX_ANCESTRY_DEPTH, CLOUD_AGENT_SCOPE_MAX_ANCESTRY_DEPTH + 1])(
    'bounds %i ancestors with one ancestry round trip',
    async depth => {
      await insertSession('root', null);
      let parentId = 'root';
      for (let index = 1; index < depth; index += 1) {
        const sessionId = `ancestor_${index}`;
        await insertSession(sessionId, parentId);
        parentId = sessionId;
      }
      await insertSession('child', parentId);
      const select = vi.spyOn(client.db, 'select');
      const execute = vi.spyOn(client.db, 'execute');
      const result = await resolveChild();
      expect(select).not.toHaveBeenCalled();
      expect(execute).toHaveBeenCalledTimes(1);
      expect(result).toEqual(
        depth === CLOUD_AGENT_SCOPE_MAX_ANCESTRY_DEPTH
          ? expectedChildResolution()
          : { kind: 'denied' }
      );
    }
  );

  it.each(['self', 'cycle', 'missing', 'unlisted-root', 'scope-mismatch'])(
    'denies %s ancestry with one statement',
    async problem => {
      await insertSession('root', null);
      await insertSession(
        'parent',
        problem === 'self'
          ? 'parent'
          : problem === 'cycle'
            ? 'child'
            : problem === 'missing'
              ? 'absent'
              : 'root'
      );
      await insertSession(
        'child',
        'parent',
        problem === 'scope-mismatch' ? { rootScopeId: 'workspace_other' } : {}
      );
      const select = vi.spyOn(client.db, 'select');
      const execute = vi.spyOn(client.db, 'execute');
      expect(
        await resolveChild(
          problem === 'unlisted-root' ? { ...scope, memberRootKiloSessionIds: ['other'] } : scope
        )
      ).toEqual({ kind: 'denied' });
      expect(select).not.toHaveBeenCalled();
      expect(execute).toHaveBeenCalledTimes(1);
    }
  );

  it.each([{ userId: 'oauth/another-user' }, { organizationId }, { worktreeId: 'worktree_other' }])(
    'denies an intermediate ancestor outside the asserted scope: %j',
    async overrides => {
      await insertSession('root', null);
      await insertSession('parent', 'root', overrides);
      await insertSession('child', 'parent');
      expect(await resolveChild()).toEqual({ kind: 'denied' });
      expect(await resolveParent('child')).toEqual({ kind: 'denied' });
    }
  );

  it('requires the asserted organization on every hop', async () => {
    await insertSession('root', null, { organizationId });
    await insertSession('parent', 'root');
    await insertSession('child', 'parent', { organizationId });
    const orgScope = { ...scope, organizationId: assertedOrganizationId };
    expect(await resolveChild(orgScope)).toEqual({ kind: 'denied' });
    await client.db.execute(
      sql`UPDATE pg_temp.cli_sessions_v2 SET organization_id = ${organizationId} WHERE session_id = 'parent'`
    );
    expect(await resolveChild(orgScope)).toEqual(expectedChildResolution());
  });

  it('denies a root on the child path but permits it as a create parent', async () => {
    await insertSession('root', null, { rootScopeId: null });
    expect(
      await resolveScopedChildSession(client.db, { kiloUserId: userId, sessionId: 'root', scope })
    ).toEqual({ kind: 'denied' });
    expect(
      await resolveScopedCreateParent(client.db, {
        kiloUserId: userId,
        parentSessionId: 'root',
        scope,
      })
    ).toMatchObject({ kind: 'ok', memberRootScopeId: 'workspace_root' });
  });

  it('executes one statement for personal and organization resolutions including denials', async () => {
    await insertSession('root', null);
    await insertSession('parent', 'root');
    await insertSession('child', 'parent');
    await insertSession('org_root', null, { organizationId });
    await insertSession('org_parent', 'org_root', { organizationId });
    await insertSession('org_child', 'org_parent', { organizationId });
    const orgScope = {
      ...scope,
      organizationId: assertedOrganizationId,
      memberRootKiloSessionIds: ['org_root'],
    };
    const fixtures = [
      { assertedScope: scope, childSessionId: 'child' },
      { assertedScope: orgScope, childSessionId: 'org_child' },
    ] as const;

    for (const { assertedScope, childSessionId } of fixtures) {
      for (const resolve of [
        () => resolveChild(assertedScope, childSessionId),
        () => resolveParent(childSessionId, assertedScope),
      ]) {
        const select = vi.spyOn(client.db, 'select');
        const execute = vi.spyOn(client.db, 'execute');
        await expect(resolve()).resolves.toMatchObject({ kind: 'ok' });
        expect(select).not.toHaveBeenCalled();
        expect(execute).toHaveBeenCalledTimes(1);
        select.mockRestore();
        execute.mockRestore();
      }
    }

    await client.db.execute(
      sql`DELETE FROM pg_temp.organization_memberships WHERE kilo_user_id = ${userId}`
    );
    for (const resolve of [
      () => resolveChild(orgScope, 'org_child'),
      () => resolveParent('org_child', orgScope),
    ]) {
      const select = vi.spyOn(client.db, 'select');
      const execute = vi.spyOn(client.db, 'execute');
      await expect(resolve()).resolves.toEqual({ kind: 'denied' });
      expect(select).not.toHaveBeenCalled();
      expect(execute).toHaveBeenCalledTimes(1);
      select.mockRestore();
      execute.mockRestore();
    }
  });

  it('requires a direct membership in a live organization and rejects inactive service accounts', async () => {
    await insertSession('root', null, { organizationId });
    await insertSession('child', 'root', { organizationId });
    const orgScope = { ...scope, organizationId: assertedOrganizationId };
    expect(await resolveChild(orgScope)).toEqual(expectedChildResolution());

    await client.db.execute(
      sql`UPDATE pg_temp.organizations SET deleted_at = now() WHERE id = ${organizationId}::uuid`
    );
    expect(await resolveChild(orgScope)).toEqual({ kind: 'denied' });
    expect(await resolveParent('root', orgScope)).toEqual({ kind: 'denied' });
    await client.db.execute(
      sql`UPDATE pg_temp.organizations SET deleted_at = NULL WHERE id = ${organizationId}::uuid`
    );

    await client.db.execute(sql`
        INSERT INTO pg_temp.organization_service_accounts (kilo_user_id, status, deleted_at)
        VALUES (${userId}, 'suspended', NULL)
      `);
    expect(await resolveChild(orgScope)).toEqual({ kind: 'denied' });
    await client.db.execute(sql`
        UPDATE pg_temp.organization_service_accounts
        SET status = 'active', deleted_at = now()
        WHERE kilo_user_id = ${userId}
      `);
    expect(await resolveChild(orgScope)).toEqual({ kind: 'denied' });
    await client.db.execute(sql`
        UPDATE pg_temp.organization_service_accounts
        SET status = 'active', deleted_at = NULL
        WHERE kilo_user_id = ${userId}
      `);
    expect(await resolveChild(orgScope)).toEqual(expectedChildResolution());
  });

  it('does not grant access through a parent organization membership', async () => {
    const parentOrganizationId = '44444444-4444-4444-8444-444444444444';
    await client.db.execute(sql`
      UPDATE pg_temp.organizations
      SET parent_organization_id = ${parentOrganizationId}::uuid
      WHERE id = ${organizationId}::uuid
    `);
    await client.db.execute(sql`
      DELETE FROM pg_temp.organization_memberships WHERE kilo_user_id = ${userId}
    `);
    await client.db.execute(sql`
      INSERT INTO pg_temp.organization_memberships (organization_id, kilo_user_id, role)
      VALUES (${parentOrganizationId}::uuid, ${userId}, 'owner')
    `);
    await insertSession('root', null, { organizationId });
    await insertSession('child', 'root', { organizationId });
    const orgScope = { ...scope, organizationId: assertedOrganizationId };
    expect(await resolveChild(orgScope)).toEqual({ kind: 'denied' });
    expect(await resolveParent('root', orgScope)).toEqual({ kind: 'denied' });
  });
});
