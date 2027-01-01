import { createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { createCallerForRouter } from '@/routers/router-test-caller';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import {
  addUserToOrganization,
  getOrganizationById,
} from '@kilocode/web-shared/lib/organizations/organizations';
import {
  organization_guardrails,
  organization_audit_logs,
  organization_mcp_connect_events,
  type NewOrganizationMcpConnectEvent,
  type User,
} from '@kilocode/db/schema';
import { Client, db, pool } from '@kilocode/web-shared/lib/drizzle';
import { createAuditLog } from '@kilocode/web-shared/lib/organizations/organization-audit-logs';
import type * as OrganizationAuditLogsModule from '@kilocode/web-shared/lib/organizations/organization-audit-logs';
import { computeDatabaseUrl } from '@kilocode/db';
import { and, desc, eq } from 'drizzle-orm';
import type { McpCatalogItem } from '@/lib/organizations/guardrails/catalog';
import { MAX_MCP_IDENTITY_KEY_LENGTH } from '@/lib/organizations/guardrails/guardrails-policy';
import {
  MAX_ORGANIZATION_GUARDRAILS,
  organizationGuardrailLockKey,
  organizationMcpGuardrailsRouter,
  prepareAddMany,
} from './organization-mcp-guardrails-router';

const testRouter = createTRPCRouter({
  organizations: createTRPCRouter({ mcpGuardrails: organizationMcpGuardrailsRouter }),
});

const mockBrowse = jest.fn();
const mockResolve = jest.fn();
const mockFindMatch = jest.fn();
const mockCaptureException = jest.fn();

jest.mock('@/lib/organizations/guardrails/catalog', () => ({
  browseMcpCatalog: (...args: unknown[]) => mockBrowse(...args),
  resolveMcpCatalogItem: (...args: unknown[]) => mockResolve(...args),
  findMcpCatalogMatch: (...args: unknown[]) => mockFindMatch(...args),
}));

// Exercise the policy limit through a non-default value so the router schemas
// cannot silently drift back to a hardcoded 500.
jest.mock('@/lib/organizations/guardrails/guardrails-policy', () => ({
  ...jest.requireActual<Record<string, unknown>>(
    '@/lib/organizations/guardrails/guardrails-policy'
  ),
  MAX_MCP_IDENTITY_KEY_LENGTH: 300,
}));

jest.mock('@sentry/nextjs', () => ({
  ...jest.requireActual<Record<string, unknown>>('@sentry/nextjs'),
  captureException: (...args: unknown[]) => mockCaptureException(...args),
}));

jest.mock('@kilocode/web-shared/lib/organizations/organization-audit-logs', () => {
  const actual = jest.requireActual<typeof OrganizationAuditLogsModule>(
    '@kilocode/web-shared/lib/organizations/organization-audit-logs'
  );
  return {
    ...actual,
    createAuditLog: jest.fn(actual.createAuditLog),
    createAuditLogs: jest.fn(actual.createAuditLogs),
  };
});

// The connection tests seed thousands of events and run EXPLAIN ANALYZE.
jest.setTimeout(30_000);

const registryItem: McpCatalogItem = {
  source: 'mcp_registry',
  sourceId: 'io.example/server',
  name: 'Example Server',
  description: 'An example server',
  author: null,
  homepageUrl: null,
  variants: [
    {
      eligible: true,
      label: 'npm',
      identityKey: 'npm:@example/server',
      target: { kind: 'package', ecosystem: 'npm', identifier: '@example/server' },
      versionSpecHint: '>=1.2.0',
    },
    {
      eligible: true,
      label: 'remote',
      identityKey: 'remote:https://mcp.example.com/mcp',
      target: { kind: 'remote', url: 'https://mcp.example.com/mcp' },
      versionSpecHint: null,
    },
    { eligible: false, label: 'oci', reason: 'oci packages aren’t supported yet.' },
  ],
};

let owner: User;
let member: User;
let organizationId: string;
let otherOrganizationId: string;
let plainOrganizationId: string;

async function latestAuditLog() {
  const [auditLog] = await db
    .select()
    .from(organization_audit_logs)
    .where(eq(organization_audit_logs.organization_id, organizationId))
    .orderBy(desc(organization_audit_logs.created_at))
    .limit(1);
  return auditLog;
}

describe('organization guardrails router', () => {
  beforeAll(async () => {
    owner = await insertTestUser({
      google_user_email: 'owner-guardrails@example.com',
      google_user_name: 'Owner Guardrails',
      is_admin: false,
    });
    member = await insertTestUser({
      google_user_email: 'member-guardrails@example.com',
      google_user_name: 'Member Guardrails',
      is_admin: false,
    });
    const organization = await createTestOrganization(
      'Guardrails Org',
      owner.id,
      0,
      { kilo_encrypt: true },
      false
    );
    organizationId = organization.id;
    await addUserToOrganization(organizationId, member.id, 'member');
    otherOrganizationId = (
      await createTestOrganization(
        'Other Guardrails Org',
        owner.id,
        0,
        { kilo_encrypt: true },
        false
      )
    ).id;
    plainOrganizationId = (await createTestOrganization('Plain Org', owner.id, 0, {}, false)).id;
  });

  beforeEach(async () => {
    mockBrowse.mockReset();
    mockResolve.mockReset();
    mockFindMatch.mockReset();
    mockCaptureException.mockReset();
    await db
      .delete(organization_mcp_connect_events)
      .where(eq(organization_mcp_connect_events.organization_id, organizationId));
    await db
      .delete(organization_guardrails)
      .where(eq(organization_guardrails.organization_id, organizationId));
  });

  afterEach(() => {
    // A test that times out while a pool.query spy is installed must not leak
    // the spy into later tests, where it would wrap its own original query.
    jest.restoreAllMocks();
  });

  describe('access', () => {
    it('rejects members', async () => {
      const caller = await createCallerForRouter(testRouter, member.id);
      await expect(caller.organizations.mcpGuardrails.list({ organizationId })).rejects.toThrow();
      await expect(
        caller.organizations.mcpGuardrails.addMany({
          organizationId,
          items: [
            {
              type: 'mcp',
              source: 'custom',
              target: { kind: 'package', ecosystem: 'npm', identifier: 'member-attempt' },
            },
          ],
        })
      ).rejects.toThrow();
    });

    it('rejects organizations without AI Guardrails access', async () => {
      const caller = await createCallerForRouter(testRouter, owner.id);
      await expect(
        caller.organizations.mcpGuardrails.list({ organizationId: plainOrganizationId })
      ).rejects.toThrow('AI Guardrails is not available for this organization.');
      await expect(
        caller.organizations.mcpGuardrails.add({
          organizationId: plainOrganizationId,
          type: 'mcp',
          source: 'custom',
          target: { kind: 'remote', url: 'https://mcp.example.com/mcp' },
        })
      ).rejects.toThrow('AI Guardrails is not available for this organization.');
      await expect(
        caller.organizations.mcpGuardrails.addMany({
          organizationId: plainOrganizationId,
          items: [
            {
              type: 'mcp',
              source: 'custom',
              target: { kind: 'remote', url: 'https://mcp.example.com/mcp' },
            },
          ],
        })
      ).rejects.toThrow('AI Guardrails is not available for this organization.');
    });
  });

  describe('enforcement', () => {
    it('defaults to allowing everything', async () => {
      const caller = await createCallerForRouter(testRouter, owner.id);
      const result = await caller.organizations.mcpGuardrails.list({ organizationId });
      expect(result.enforcement).toEqual({
        mcp: 'off',
        skill: { enabled: false, scanBeforeUse: true },
      });
      expect(result.guardrails).toEqual([]);
    });

    it('persists the MCP mode, keeps other settings, and audits it', async () => {
      const caller = await createCallerForRouter(testRouter, owner.id);

      await caller.organizations.mcpGuardrails.setEnforcement({
        organizationId,
        type: 'mcp',
        enforcement: 'shadow',
      });

      const result = await caller.organizations.mcpGuardrails.list({ organizationId });
      expect(result.enforcement.mcp).toBe('shadow');
      expect(result.enforcement.skill).toEqual({ enabled: false, scanBeforeUse: true });
      const organization = await getOrganizationById(organizationId);
      expect(organization?.settings).toEqual(
        expect.objectContaining({
          kilo_encrypt: true,
          guardrails: { mcp: { enforcement: 'shadow' } },
        })
      );
      const auditLog = await latestAuditLog();
      expect(auditLog.action).toBe('organization.settings.change');
      expect(auditLog.message).toBe('Set MCP server enforcement to shadow');
    });

    it('persists the skill guardrails independently of the MCP mode', async () => {
      const caller = await createCallerForRouter(testRouter, owner.id);
      await caller.organizations.mcpGuardrails.setEnforcement({
        organizationId,
        type: 'mcp',
        enforcement: 'enforce',
      });

      await caller.organizations.mcpGuardrails.setEnforcement({
        organizationId,
        type: 'skill',
        enabled: true,
        scanBeforeUse: false,
      });

      const result = await caller.organizations.mcpGuardrails.list({ organizationId });
      expect(result.enforcement).toEqual({
        mcp: 'enforce',
        skill: { enabled: true, scanBeforeUse: false },
      });
      const organization = await getOrganizationById(organizationId);
      expect(organization?.settings.guardrails).toEqual({
        mcp: { enforcement: 'enforce' },
        skill: { enabled: true, scan_before_use: false },
      });
      const auditLog = await latestAuditLog();
      expect(auditLog.message).toBe('Set skill guardrails to enabled, scan before use off');
    });

    it('rejects an unknown mode', async () => {
      const caller = await createCallerForRouter(testRouter, owner.id);
      await expect(
        caller.organizations.mcpGuardrails.setEnforcement({
          organizationId,
          type: 'mcp',
          enforcement: 'block' as 'off',
        })
      ).rejects.toThrow();
      await expect(
        caller.organizations.mcpGuardrails.setEnforcement({
          organizationId,
          type: 'skill',
          enabled: 'yes' as unknown as boolean,
          scanBeforeUse: true,
        })
      ).rejects.toThrow();
    });
  });

  describe('add', () => {
    it('adds a custom remote server with a normalized URL', async () => {
      const caller = await createCallerForRouter(testRouter, owner.id);

      const added = await caller.organizations.mcpGuardrails.add({
        organizationId,
        type: 'mcp',
        source: 'custom',
        target: { kind: 'remote', url: 'https://MCP.Example.com/mcp/?token=secret#x' },
      });

      expect(added).toMatchObject({
        type: 'mcp',
        identityKey: 'remote:https://mcp.example.com/mcp',
        name: 'mcp.example.com',
        status: 'enabled',
        config: { kind: 'remote', url: 'https://mcp.example.com/mcp' },
        source: { registry: 'custom', id: null },
      });
      expect(JSON.stringify(added)).not.toContain('secret');
      const auditLog = await latestAuditLog();
      expect(auditLog.action).toBe('organization.guardrail.add');
      expect(auditLog.message).toBe(
        'Added MCP server mcp.example.com (remote:https://mcp.example.com/mcp)'
      );
    });

    it('adds a custom package with allowed versions', async () => {
      const caller = await createCallerForRouter(testRouter, owner.id);

      const added = await caller.organizations.mcpGuardrails.add({
        organizationId,
        type: 'mcp',
        source: 'custom',
        name: 'Filesystem',
        target: {
          kind: 'package',
          ecosystem: 'npm',
          identifier: '@modelcontextprotocol/server-filesystem',
        },
        versionSpec: ' >=2025.1.0 ',
      });

      expect(added).toMatchObject({
        name: 'Filesystem',
        identityKey: 'npm:@modelcontextprotocol/server-filesystem',
        config: {
          kind: 'package',
          ecosystem: 'npm',
          identifier: '@modelcontextprotocol/server-filesystem',
          version_spec: '>=2025.1.0',
          min_version: '2025.1.0',
        },
      });
    });

    it('accepts the legacy minVersion input as a minimum range', async () => {
      const caller = await createCallerForRouter(testRouter, owner.id);

      const added = await caller.organizations.mcpGuardrails.add({
        organizationId,
        type: 'mcp',
        source: 'custom',
        target: { kind: 'package', ecosystem: 'npm', identifier: 'legacy-pkg' },
        minVersion: '1.2.0',
      });

      expect(added.config).toMatchObject({
        version_spec: '>=1.2.0',
        min_version: '1.2.0',
      });
    });

    it('treats a legacy 0.0.0 minimum as any version', async () => {
      const caller = await createCallerForRouter(testRouter, owner.id);

      const added = await caller.organizations.mcpGuardrails.add({
        organizationId,
        type: 'mcp',
        source: 'custom',
        target: { kind: 'package', ecosystem: 'npm', identifier: 'legacy-any' },
        minVersion: '0.0.0',
      });

      expect(added.config).toMatchObject({ version_spec: null, min_version: null });
    });

    it.each(['latest', '^1.2.3', '>=2.0.0'])(
      'rejects the invalid legacy minVersion %j instead of storing no restriction',
      async minVersion => {
        const caller = await createCallerForRouter(testRouter, owner.id);
        await expect(
          caller.organizations.mcpGuardrails.add({
            organizationId,
            type: 'mcp',
            source: 'custom',
            target: { kind: 'package', ecosystem: 'npm', identifier: 'legacy-pkg' },
            minVersion,
          })
        ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      }
    );

    it.each(['>=5.0.0 ||', '>=1.0.0, <2.0.0'])(
      'rejects the allowed versions %j, which would widen the policy',
      async versionSpec => {
        const caller = await createCallerForRouter(testRouter, owner.id);
        await expect(
          caller.organizations.mcpGuardrails.add({
            organizationId,
            type: 'mcp',
            source: 'custom',
            target: { kind: 'package', ecosystem: 'npm', identifier: 'wide-pkg' },
            versionSpec,
          })
        ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      }
    );

    it.each([
      { kind: 'remote', url: 'http://mcp.example.com' },
      { kind: 'remote', url: 'https://user:pw@mcp.example.com' },
      { kind: 'package', ecosystem: 'npm', identifier: 'github:evil/repo' },
      { kind: 'package', ecosystem: 'pypi', identifier: 'git+https://evil.example/x' },
    ] as const)('rejects custom target %j', async target => {
      const caller = await createCallerForRouter(testRouter, owner.id);
      await expect(
        caller.organizations.mcpGuardrails.add({
          organizationId,
          type: 'mcp',
          source: 'custom',
          target,
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    });

    it('keeps the full package name as the default name, even when it is long', async () => {
      const caller = await createCallerForRouter(testRouter, owner.id);
      const identifier = `@scope/${'a'.repeat(200)}`;

      const added = await caller.organizations.mcpGuardrails.add({
        organizationId,
        type: 'mcp',
        source: 'custom',
        target: { kind: 'package', ecosystem: 'npm', identifier },
      });

      expect(added.name).toBe(identifier);
      expect(added.identityKey).toBe(`npm:${identifier}`);
    });

    it('rejects an explicit name over the name limit instead of shortening it', async () => {
      const caller = await createCallerForRouter(testRouter, owner.id);
      await expect(
        caller.organizations.mcpGuardrails.add({
          organizationId,
          type: 'mcp',
          source: 'custom',
          name: 'n'.repeat(501),
          target: { kind: 'package', ecosystem: 'npm', identifier: 'pkg' },
        })
      ).rejects.toThrow();
    });

    it('rejects a server whose identity key is too long to ever match a connect', async () => {
      const caller = await createCallerForRouter(testRouter, owner.id);
      await expect(
        caller.organizations.mcpGuardrails.add({
          organizationId,
          type: 'mcp',
          source: 'custom',
          target: { kind: 'remote', url: `https://mcp.example.com/${'a'.repeat(500)}` },
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    });

    it('rejects a tag as allowed versions', async () => {
      const caller = await createCallerForRouter(testRouter, owner.id);
      await expect(
        caller.organizations.mcpGuardrails.add({
          organizationId,
          type: 'mcp',
          source: 'custom',
          target: { kind: 'package', ecosystem: 'npm', identifier: 'pkg' },
          versionSpec: 'latest',
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    });

    it('rejects a duplicate identity, including the same PyPI package spelled differently', async () => {
      const caller = await createCallerForRouter(testRouter, owner.id);
      await caller.organizations.mcpGuardrails.add({
        organizationId,
        type: 'mcp',
        source: 'custom',
        target: { kind: 'package', ecosystem: 'pypi', identifier: 'Foo.Bar' },
      });

      await expect(
        caller.organizations.mcpGuardrails.add({
          organizationId,
          type: 'mcp',
          source: 'custom',
          target: { kind: 'package', ecosystem: 'pypi', identifier: 'foo-bar' },
        })
      ).rejects.toMatchObject({ code: 'CONFLICT' });
    });

    it('allows the same identity in different organizations', async () => {
      const caller = await createCallerForRouter(testRouter, owner.id);
      const target = { kind: 'remote', url: 'https://mcp.example.com/mcp' } as const;
      await caller.organizations.mcpGuardrails.add({
        organizationId,
        type: 'mcp',
        source: 'custom',
        target,
      });
      await expect(
        caller.organizations.mcpGuardrails.add({
          organizationId: otherOrganizationId,
          type: 'mcp',
          source: 'custom',
          target,
        })
      ).resolves.toMatchObject({ identityKey: 'remote:https://mcp.example.com/mcp' });
    });

    it('derives the target from the registry, not from the client', async () => {
      mockResolve.mockResolvedValue(registryItem);
      const caller = await createCallerForRouter(testRouter, owner.id);

      const added = await caller.organizations.mcpGuardrails.add({
        organizationId,
        type: 'mcp',
        source: 'mcp_registry',
        sourceId: 'io.example/server',
        identityKey: 'npm:@example/server',
        versionSpec: '1.2.0',
      });

      expect(mockResolve).toHaveBeenCalledWith({
        source: 'mcp_registry',
        sourceId: 'io.example/server',
      });
      expect(added).toMatchObject({
        name: 'Example Server',
        description: 'An example server',
        identityKey: 'npm:@example/server',
        config: {
          kind: 'package',
          identifier: '@example/server',
          version_spec: '1.2.0',
          min_version: '1.2.0',
        },
        source: { registry: 'mcp_registry', id: 'io.example/server' },
      });
    });

    it('rejects allowed versions for remote servers', async () => {
      mockResolve.mockResolvedValue(registryItem);
      const caller = await createCallerForRouter(testRouter, owner.id);

      await expect(
        caller.organizations.mcpGuardrails.add({
          organizationId,
          type: 'mcp',
          source: 'mcp_registry',
          sourceId: 'io.example/server',
          identityKey: 'remote:https://mcp.example.com/mcp',
          versionSpec: '1.0.0',
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    });

    it('rejects an identity the registry no longer offers or marks ineligible', async () => {
      mockResolve.mockResolvedValue(registryItem);
      const caller = await createCallerForRouter(testRouter, owner.id);

      await expect(
        caller.organizations.mcpGuardrails.add({
          organizationId,
          type: 'mcp',
          source: 'mcp_registry',
          sourceId: 'io.example/server',
          identityKey: 'npm:@example/other',
        })
      ).rejects.toMatchObject({ code: 'CONFLICT' });
    });

    it('reports a server that left the registry', async () => {
      mockResolve.mockResolvedValue(null);
      const caller = await createCallerForRouter(testRouter, owner.id);

      await expect(
        caller.organizations.mcpGuardrails.add({
          organizationId,
          type: 'mcp',
          source: 'kilo_marketplace',
          sourceId: 'gone',
          identityKey: 'npm:gone',
        })
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    });

    it('turns a registry outage into a retryable error', async () => {
      mockResolve.mockRejectedValue(new Error('boom'));
      const caller = await createCallerForRouter(testRouter, owner.id);

      await expect(
        caller.organizations.mcpGuardrails.add({
          organizationId,
          type: 'mcp',
          source: 'mcp_registry',
          sourceId: 'io.example/server',
          identityKey: 'npm:@example/server',
        })
      ).rejects.toMatchObject({
        code: 'BAD_GATEWAY',
        message: 'The registry couldn’t be reached. Try again.',
      });
    });

    it('serializes additions per organization with an advisory lock', async () => {
      const caller = await createCallerForRouter(testRouter, owner.id);
      const lockKey = organizationGuardrailLockKey(organizationId);
      const blocker = new Client({ connectionString: computeDatabaseUrl() });
      const monitor = new Client({ connectionString: computeDatabaseUrl() });
      let pending: Promise<unknown> | undefined;
      try {
        await blocker.connect();
        await monitor.connect();
        await blocker.query('BEGIN');
        await blocker.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [lockKey]);

        let settled = false;
        pending = caller.organizations.mcpGuardrails
          .add({
            organizationId,
            type: 'mcp',
            source: 'custom',
            target: { kind: 'package', ecosystem: 'npm', identifier: 'serialized-pkg' },
          })
          .then(() => {
            settled = true;
          });

        const deadline = Date.now() + 5_000;
        let waitingOnAdvisoryLock = false;
        while (Date.now() < deadline && !settled && !waitingOnAdvisoryLock) {
          const { rows } = await monitor.query<{ blocked: number }>(
            `SELECT count(*)::int AS blocked
               FROM pg_locks
              WHERE NOT granted
                AND locktype = 'advisory'
                AND classid::bigint = ((hashtextextended($1, 0) >> 32) & 4294967295)
                AND objid::bigint = (hashtextextended($1, 0) & 4294967295)`,
            [lockKey]
          );
          waitingOnAdvisoryLock = (rows[0]?.blocked ?? 0) > 0;
          if (!waitingOnAdvisoryLock) {
            await new Promise(resolve => setTimeout(resolve, 50));
          }
        }

        expect(settled).toBe(false);
        expect(waitingOnAdvisoryLock).toBe(true);

        await blocker.query('COMMIT');
        await pending;

        const rows = await db
          .select({ id: organization_guardrails.id })
          .from(organization_guardrails)
          .where(eq(organization_guardrails.organization_id, organizationId));
        expect(rows).toHaveLength(1);
      } finally {
        await blocker.query('ROLLBACK').catch(() => undefined);
        await blocker.end().catch(() => undefined);
        await monitor.end().catch(() => undefined);
        if (pending) await pending.catch(() => undefined);
      }
    });

    it('does not exceed the guardrail limit when additions run concurrently', async () => {
      await db.insert(organization_guardrails).values(
        Array.from({ length: MAX_ORGANIZATION_GUARDRAILS - 1 }, (_, index) => ({
          organization_id: organizationId,
          type: 'mcp' as const,
          identity_key: `npm:existing-${index}`,
          name: `existing-${index}`,
          description: null,
          config: {
            kind: 'package' as const,
            ecosystem: 'npm' as const,
            identifier: `existing-${index}`,
            version_spec: null,
            min_version: null,
          },
          source: { registry: 'custom' as const, id: null },
          created_by_kilo_user_id: owner.id,
        }))
      );
      const caller = await createCallerForRouter(testRouter, owner.id);
      const outcomes = await Promise.allSettled(
        Array.from({ length: 6 }, (_, index) =>
          caller.organizations.mcpGuardrails.add({
            organizationId,
            type: 'mcp',
            source: 'custom',
            target: {
              kind: 'package',
              ecosystem: 'npm',
              identifier: `concurrent-${index}`,
            },
          })
        )
      );

      let fulfilled = 0;
      const failures: unknown[] = [];
      for (const outcome of outcomes) {
        if (outcome.status === 'fulfilled') fulfilled += 1;
        else failures.push(outcome.reason);
      }
      expect(fulfilled).toBe(1);
      expect(failures).toHaveLength(5);
      for (const reason of failures) {
        expect(reason).toMatchObject({
          code: 'BAD_REQUEST',
          message: `An organization can have at most ${MAX_ORGANIZATION_GUARDRAILS} guardrails.`,
        });
      }

      const rows = await db
        .select({ id: organization_guardrails.id })
        .from(organization_guardrails)
        .where(eq(organization_guardrails.organization_id, organizationId));
      expect(rows).toHaveLength(MAX_ORGANIZATION_GUARDRAILS);
    });
  });

  describe('addMany', () => {
    const customItem = (identifier: string) => ({
      type: 'mcp' as const,
      source: 'custom' as const,
      target: { kind: 'package' as const, ecosystem: 'npm' as const, identifier },
    });

    it('adds valid entries, reports per-entry failures in input order, and audits each addition', async () => {
      const caller = await createCallerForRouter(testRouter, owner.id);
      await caller.organizations.mcpGuardrails.add({
        organizationId,
        type: 'mcp',
        source: 'custom',
        target: { kind: 'package', ecosystem: 'npm', identifier: 'existing' },
      });
      await db
        .delete(organization_audit_logs)
        .where(eq(organization_audit_logs.organization_id, organizationId));

      const outcomes = await caller.organizations.mcpGuardrails.addMany({
        organizationId,
        items: [
          customItem('first'),
          { type: 'mcp', source: 'custom' },
          {
            type: 'mcp',
            source: 'custom',
            target: { kind: 'remote', url: 'http://insecure.example.com/mcp' },
          },
          customItem('existing'),
          customItem('first'),
          customItem('second'),
        ],
      });

      expect(outcomes).toHaveLength(6);
      expect(outcomes[0]).toMatchObject({
        ok: true,
        guardrail: { identityKey: 'npm:first', name: 'first' },
      });
      expect(outcomes[1]).toMatchObject({ ok: false, code: 'BAD_REQUEST' });
      expect(outcomes[2]).toMatchObject({
        ok: false,
        code: 'BAD_REQUEST',
        message: 'Only https URLs can be allowlisted.',
      });
      expect(outcomes[3]).toMatchObject({
        ok: false,
        code: 'CONFLICT',
        message: 'This MCP server is already on the allow list.',
      });
      expect(outcomes[4]).toMatchObject({ ok: false, code: 'CONFLICT' });
      expect(outcomes[5]).toMatchObject({
        ok: true,
        guardrail: { identityKey: 'npm:second', name: 'second' },
      });

      const rows = await db
        .select({ identityKey: organization_guardrails.identity_key })
        .from(organization_guardrails)
        .where(eq(organization_guardrails.organization_id, organizationId));
      expect(rows.map(row => row.identityKey).sort()).toEqual([
        'npm:existing',
        'npm:first',
        'npm:second',
      ]);
      const audits = await db
        .select()
        .from(organization_audit_logs)
        .where(
          and(
            eq(organization_audit_logs.organization_id, organizationId),
            eq(organization_audit_logs.action, 'organization.guardrail.add')
          )
        );
      expect(audits).toHaveLength(2);
    });

    it('deduplicates catalog lookups by source and sourceId across a batch', async () => {
      mockResolve.mockResolvedValue(registryItem);
      const caller = await createCallerForRouter(testRouter, owner.id);

      const outcomes = await caller.organizations.mcpGuardrails.addMany({
        organizationId,
        items: [
          {
            type: 'mcp',
            source: 'mcp_registry',
            sourceId: 'io.example/server',
            identityKey: 'npm:@example/server',
          },
          {
            type: 'mcp',
            source: 'mcp_registry',
            sourceId: 'io.example/server',
            identityKey: 'remote:https://mcp.example.com/mcp',
          },
        ],
      });

      expect(mockResolve).toHaveBeenCalledTimes(1);
      expect(mockResolve).toHaveBeenCalledWith({
        source: 'mcp_registry',
        sourceId: 'io.example/server',
      });
      expect(outcomes).toEqual([
        expect.objectContaining({
          ok: true,
          guardrail: expect.objectContaining({ identityKey: 'npm:@example/server' }),
        }),
        expect.objectContaining({
          ok: true,
          guardrail: expect.objectContaining({
            identityKey: 'remote:https://mcp.example.com/mcp',
          }),
        }),
      ]);
    });

    it('does not exceed the guardrail limit when entries duplicate existing keys before new ones', async () => {
      await db.insert(organization_guardrails).values(
        Array.from({ length: MAX_ORGANIZATION_GUARDRAILS - 1 }, (_, index) => ({
          organization_id: organizationId,
          type: 'mcp' as const,
          identity_key: `npm:existing-${index}`,
          name: `existing-${index}`,
          description: null,
          config: {
            kind: 'package' as const,
            ecosystem: 'npm' as const,
            identifier: `existing-${index}`,
            version_spec: null,
            min_version: null,
          },
          source: { registry: 'custom' as const, id: null },
          created_by_kilo_user_id: owner.id,
        }))
      );
      const caller = await createCallerForRouter(testRouter, owner.id);

      const outcomes = await caller.organizations.mcpGuardrails.addMany({
        organizationId,
        items: [customItem('existing-0'), customItem('last-slot'), customItem('over-limit')],
      });

      expect(outcomes[0]).toMatchObject({ ok: false, code: 'CONFLICT' });
      expect(outcomes[1]).toMatchObject({ ok: true });
      expect(outcomes[2]).toMatchObject({
        ok: false,
        code: 'BAD_REQUEST',
        message: `An organization can have at most ${MAX_ORGANIZATION_GUARDRAILS} guardrails.`,
      });
      const rows = await db
        .select({ id: organization_guardrails.id })
        .from(organization_guardrails)
        .where(eq(organization_guardrails.organization_id, organizationId));
      expect(rows).toHaveLength(MAX_ORGANIZATION_GUARDRAILS);
    });

    it('serializes addMany with add under the organization advisory lock at the limit', async () => {
      await db.insert(organization_guardrails).values(
        Array.from({ length: MAX_ORGANIZATION_GUARDRAILS - 1 }, (_, index) => ({
          organization_id: organizationId,
          type: 'mcp' as const,
          identity_key: `npm:existing-${index}`,
          name: `existing-${index}`,
          description: null,
          config: {
            kind: 'package' as const,
            ecosystem: 'npm' as const,
            identifier: `existing-${index}`,
            version_spec: null,
            min_version: null,
          },
          source: { registry: 'custom' as const, id: null },
          created_by_kilo_user_id: owner.id,
        }))
      );
      const caller = await createCallerForRouter(testRouter, owner.id);
      const lockKey = organizationGuardrailLockKey(organizationId);
      const blocker = new Client({ connectionString: computeDatabaseUrl() });
      const monitor = new Client({ connectionString: computeDatabaseUrl() });
      let pending: Promise<PromiseSettledResult<unknown>[]> | undefined;
      try {
        await blocker.connect();
        await monitor.connect();
        await blocker.query('BEGIN');
        await blocker.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [lockKey]);

        const addSettled = { value: false };
        const addManySettled = { value: false };
        pending = Promise.allSettled([
          caller.organizations.mcpGuardrails
            .add({
              organizationId,
              type: 'mcp',
              source: 'custom',
              target: { kind: 'package', ecosystem: 'npm', identifier: 'serialized-add' },
            })
            .then(value => {
              addSettled.value = true;
              return value;
            }),
          caller.organizations.mcpGuardrails
            .addMany({ organizationId, items: [customItem('serialized-batch')] })
            .then(value => {
              addManySettled.value = true;
              return value;
            }),
        ]);

        const deadline = Date.now() + 5_000;
        let waitingOnAdvisoryLock = false;
        while (
          Date.now() < deadline &&
          !addSettled.value &&
          !addManySettled.value &&
          !waitingOnAdvisoryLock
        ) {
          const { rows } = await monitor.query<{ blocked: number }>(
            `SELECT count(*)::int AS blocked
               FROM pg_locks
              WHERE NOT granted
                AND locktype = 'advisory'
                AND classid::bigint = ((hashtextextended($1, 0) >> 32) & 4294967295)
                AND objid::bigint = (hashtextextended($1, 0) & 4294967295)`,
            [lockKey]
          );
          waitingOnAdvisoryLock = (rows[0]?.blocked ?? 0) >= 2;
          if (!waitingOnAdvisoryLock) {
            await new Promise(resolve => setTimeout(resolve, 50));
          }
        }

        expect(addSettled.value).toBe(false);
        expect(addManySettled.value).toBe(false);
        expect(waitingOnAdvisoryLock).toBe(true);

        await blocker.query('COMMIT');
        const [addResult, addManyResult] = await pending;
        expect(addManyResult.status).toBe('fulfilled');
        const outcomes =
          addManyResult.status === 'fulfilled'
            ? (addManyResult.value as Array<{ ok: boolean; code?: string }>)
            : [];
        if (addResult.status === 'fulfilled') {
          expect(outcomes).toEqual([expect.objectContaining({ ok: false, code: 'BAD_REQUEST' })]);
        } else {
          expect(addResult.reason).toMatchObject({ code: 'BAD_REQUEST' });
          expect(outcomes).toEqual([expect.objectContaining({ ok: true })]);
        }

        const rows = await db
          .select({ id: organization_guardrails.id })
          .from(organization_guardrails)
          .where(eq(organization_guardrails.organization_id, organizationId));
        expect(rows).toHaveLength(MAX_ORGANIZATION_GUARDRAILS);
      } finally {
        await blocker.query('ROLLBACK').catch(() => undefined);
        await blocker.end().catch(() => undefined);
        await monitor.end().catch(() => undefined);
        if (pending) await pending.catch(() => undefined);
      }
    });

    it('reports every invalid entry without opening a transaction when nothing can be added', async () => {
      const caller = await createCallerForRouter(testRouter, owner.id);
      const transactionSpy = jest.spyOn(db, 'transaction');

      const outcomes = await caller.organizations.mcpGuardrails.addMany({
        organizationId,
        items: [
          { type: 'mcp', source: 'custom' },
          {
            type: 'mcp',
            source: 'custom',
            target: { kind: 'remote', url: 'http://insecure.example.com/mcp' },
          },
        ],
      });

      expect(outcomes).toEqual([
        expect.objectContaining({ ok: false, code: 'BAD_REQUEST' }),
        expect.objectContaining({
          ok: false,
          code: 'BAD_REQUEST',
          message: 'Only https URLs can be allowlisted.',
        }),
      ]);
      expect(transactionSpy).not.toHaveBeenCalled();
      const rows = await db
        .select({ id: organization_guardrails.id })
        .from(organization_guardrails)
        .where(eq(organization_guardrails.organization_id, organizationId));
      expect(rows).toEqual([]);
    });

    it('stops catalog lookups at the batch deadline and reports remaining entries as retryable', async () => {
      mockResolve.mockImplementation(() => new Promise(() => {}));
      const items = Array.from({ length: 8 }, (_, index) => ({
        type: 'mcp' as const,
        source: 'mcp_registry' as const,
        sourceId: `server-${index}`,
        identityKey: `npm:server-${index}`,
      }));

      const { outcomes, prepared } = await prepareAddMany(items, { catalogLookupBudgetMs: 25 });

      expect(outcomes).toEqual(
        items.map(() => ({
          ok: false,
          code: 'BAD_GATEWAY',
          message: 'The registry took too long to respond. Try again.',
        }))
      );
      expect(prepared).toEqual([]);
      expect(mockResolve.mock.calls.length).toBeLessThan(items.length);
      expect(mockCaptureException).toHaveBeenCalledTimes(1);
      expect(mockCaptureException).toHaveBeenCalledWith(expect.any(Error), {
        tags: { source: 'organization-mcp-guardrails-catalog' },
        extra: {
          failedLookups: 0,
          timedOutLookups: items.length,
          totalLookups: items.length,
        },
      });
    });

    it('reports a registry outage once per batch instead of once per entry', async () => {
      const registryError = new Error('registry down');
      mockResolve.mockRejectedValue(registryError);
      const caller = await createCallerForRouter(testRouter, owner.id);
      const items = Array.from({ length: 12 }, (_, index) => ({
        type: 'mcp' as const,
        source: 'mcp_registry' as const,
        sourceId: `server-${index}`,
        identityKey: `npm:server-${index}`,
      }));

      const outcomes = await caller.organizations.mcpGuardrails.addMany({ organizationId, items });

      expect(outcomes).toEqual(
        items.map(() => ({
          ok: false,
          code: 'BAD_GATEWAY',
          message: 'The registry couldn’t be reached. Try again.',
        }))
      );
      expect(mockCaptureException).toHaveBeenCalledTimes(1);
      expect(mockCaptureException).toHaveBeenCalledWith(registryError, {
        tags: { source: 'organization-mcp-guardrails-catalog' },
        extra: {
          failedLookups: items.length,
          timedOutLookups: 0,
          totalLookups: items.length,
        },
      });
    });
  });

  describe('browse', () => {
    it('flags variants that are already on the list', async () => {
      const caller = await createCallerForRouter(testRouter, owner.id);
      await caller.organizations.mcpGuardrails.add({
        organizationId,
        type: 'mcp',
        source: 'custom',
        target: { kind: 'package', ecosystem: 'npm', identifier: '@example/server' },
      });
      mockBrowse.mockResolvedValue({ items: [registryItem], nextCursor: 'next' });

      const page = await caller.organizations.mcpGuardrails.browse({
        organizationId,
        type: 'mcp',
        source: 'mcp_registry',
        query: 'example',
      });

      expect(mockBrowse).toHaveBeenCalledWith({
        source: 'mcp_registry',
        query: 'example',
        cursor: null,
      });
      expect(page.nextCursor).toBe('next');
      expect(page.items[0].variants).toEqual([
        expect.objectContaining({
          identityKey: 'npm:@example/server',
          versionSpecHint: '>=1.2.0',
          versionHint: '1.2.0',
          alreadyAdded: true,
        }),
        expect.objectContaining({
          identityKey: 'remote:https://mcp.example.com/mcp',
          alreadyAdded: false,
        }),
        expect.objectContaining({ eligible: false, label: 'oci' }),
      ]);
    });

    it('turns a registry outage into a retryable error', async () => {
      mockBrowse.mockRejectedValue(new Error('boom'));
      const caller = await createCallerForRouter(testRouter, owner.id);
      await expect(
        caller.organizations.mcpGuardrails.browse({
          organizationId,
          type: 'mcp',
          source: 'kilo_marketplace',
          query: '',
        })
      ).rejects.toMatchObject({ code: 'BAD_GATEWAY' });
    });
  });

  describe('update, status and delete', () => {
    async function addPackage() {
      const caller = await createCallerForRouter(testRouter, owner.id);
      const added = await caller.organizations.mcpGuardrails.add({
        organizationId,
        type: 'mcp',
        source: 'custom',
        target: { kind: 'package', ecosystem: 'npm', identifier: 'pkg' },
        versionSpec: '1.0.0',
      });
      return { caller, added };
    }

    it('updates the name, description and allowed versions', async () => {
      const { caller, added } = await addPackage();

      const updated = await caller.organizations.mcpGuardrails.update({
        organizationId,
        guardrailId: added.id,
        name: 'Renamed',
        description: 'Why we allow it',
        versionSpec: '2.0.0',
      });

      expect(updated).toMatchObject({
        name: 'Renamed',
        description: 'Why we allow it',
        config: {
          kind: 'package',
          identifier: 'pkg',
          version_spec: '2.0.0',
          min_version: '2.0.0',
        },
        identityKey: 'npm:pkg',
      });
      expect((await latestAuditLog()).action).toBe('organization.guardrail.update');
    });

    it('uses the full package name as the default name when the target changes', async () => {
      const { caller, added } = await addPackage();
      const identifier = `@scope/${'b'.repeat(200)}`;

      const updated = await caller.organizations.mcpGuardrails.update({
        organizationId,
        guardrailId: added.id,
        target: { kind: 'package', ecosystem: 'npm', identifier },
      });

      expect(updated.name).toBe(identifier);
      expect(updated.config).toMatchObject({ version_spec: '1.0.0', min_version: '1.0.0' });
    });

    it('rejects changing the target to one that is already allowed', async () => {
      const { caller, added } = await addPackage();
      await caller.organizations.mcpGuardrails.add({
        organizationId,
        type: 'mcp',
        source: 'custom',
        target: { kind: 'package', ecosystem: 'npm', identifier: 'other' },
      });

      await expect(
        caller.organizations.mcpGuardrails.update({
          organizationId,
          guardrailId: added.id,
          target: { kind: 'package', ecosystem: 'npm', identifier: 'other' },
        })
      ).rejects.toMatchObject({ code: 'CONFLICT' });
    });

    it('clears the allowed versions', async () => {
      const { caller, added } = await addPackage();
      const updated = await caller.organizations.mcpGuardrails.update({
        organizationId,
        guardrailId: added.id,
        versionSpec: '',
      });
      expect(updated.config).toMatchObject({ version_spec: null, min_version: null });
    });

    it('renames a guardrail with an unconvertible legacy minimum without clearing it', async () => {
      const caller = await createCallerForRouter(testRouter, owner.id);
      const [row] = await db
        .insert(organization_guardrails)
        .values({
          organization_id: organizationId,
          type: 'mcp',
          identity_key: 'npm:legacy-invalid',
          name: 'Legacy invalid',
          description: null,
          config: {
            kind: 'package',
            ecosystem: 'npm',
            identifier: 'legacy-invalid',
            version_spec: null,
            min_version: 'latest',
          },
          source: { registry: 'custom', id: null },
          created_by_kilo_user_id: owner.id,
        })
        .returning();

      const updated = await caller.organizations.mcpGuardrails.update({
        organizationId,
        guardrailId: row.id,
        name: 'Renamed legacy invalid',
        target: { kind: 'package', ecosystem: 'npm', identifier: 'legacy-invalid' },
      });

      expect(updated.name).toBe('Renamed legacy invalid');
      expect(updated.config).toMatchObject({
        version_spec: null,
        version_spec_invalid: true,
        min_version: 'latest',
      });

      const [stored] = await db
        .select()
        .from(organization_guardrails)
        .where(eq(organization_guardrails.id, row.id));
      expect(stored.config).toMatchObject({ version_spec: null, min_version: 'latest' });
      expect(stored.config).not.toHaveProperty('version_spec_invalid');
    });

    it('keeps a range when a pre-range admin tab resubmits the floor it was shown', async () => {
      const caller = await createCallerForRouter(testRouter, owner.id);
      const added = await caller.organizations.mcpGuardrails.add({
        organizationId,
        type: 'mcp',
        source: 'custom',
        target: { kind: 'package', ecosystem: 'npm', identifier: 'ranged' },
        versionSpec: '^2.0.0 || >=3.0.3',
      });
      expect(added.config).toMatchObject({ min_version: '2.0.0' });

      const renamed = await caller.organizations.mcpGuardrails.update({
        organizationId,
        guardrailId: added.id,
        name: 'Renamed',
        target: { kind: 'package', ecosystem: 'npm', identifier: 'ranged' },
        minVersion: '2.0.0',
      });
      expect(renamed.config).toMatchObject({
        version_spec: '^2.0.0 || >=3.0.3',
        min_version: '2.0.0',
      });

      const versionOnly = await caller.organizations.mcpGuardrails.update({
        organizationId,
        guardrailId: added.id,
        minVersion: '2.0.0',
      });
      expect(versionOnly.config).toMatchObject({ version_spec: '^2.0.0 || >=3.0.3' });

      const raised = await caller.organizations.mcpGuardrails.update({
        organizationId,
        guardrailId: added.id,
        minVersion: '3.1.0',
      });
      expect(raised.config).toMatchObject({ version_spec: '>=3.1.0', min_version: '3.1.0' });
    });

    it('rejects allowed versions on a remote server', async () => {
      const caller = await createCallerForRouter(testRouter, owner.id);
      const added = await caller.organizations.mcpGuardrails.add({
        organizationId,
        type: 'mcp',
        source: 'custom',
        target: { kind: 'remote', url: 'https://mcp.example.com/mcp' },
      });
      await expect(
        caller.organizations.mcpGuardrails.update({
          organizationId,
          guardrailId: added.id,
          versionSpec: '1.0.0',
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    });

    it('disables and re-enables an guardrail and audits each change', async () => {
      const { caller, added } = await addPackage();

      const disabled = await caller.organizations.mcpGuardrails.setStatus({
        organizationId,
        guardrailId: added.id,
        status: 'disabled',
      });
      expect(disabled.status).toBe('disabled');
      expect((await latestAuditLog()).message).toBe('Disabled MCP server pkg (npm:pkg)');

      const enabled = await caller.organizations.mcpGuardrails.setStatus({
        organizationId,
        guardrailId: added.id,
        status: 'enabled',
      });
      expect(enabled.status).toBe('enabled');
      expect((await latestAuditLog()).message).toBe('Enabled MCP server pkg (npm:pkg)');
    });

    it('rolls back the status update when audit logging fails and passes the transaction', async () => {
      const { caller, added } = await addPackage();
      const createAudit = jest.mocked(createAuditLog);
      createAudit.mockClear();
      createAudit.mockRejectedValueOnce(new Error('Audit write failed'));
      const transactionSpy = jest.spyOn(db, 'transaction');

      await expect(
        caller.organizations.mcpGuardrails.setStatus({
          organizationId,
          guardrailId: added.id,
          status: 'disabled',
        })
      ).rejects.toThrow('Audit write failed');

      const [entry] = createAudit.mock.calls[0] ?? [];
      expect(entry?.tx).toBeDefined();
      expect(entry?.tx).not.toBe(db);
      expect(transactionSpy).toHaveBeenCalledTimes(1);
      const [stored] = await db
        .select()
        .from(organization_guardrails)
        .where(eq(organization_guardrails.id, added.id));
      expect(stored?.status).toBe('enabled');
      expect((await latestAuditLog()).action).toBe('organization.guardrail.add');
    });

    it('rejects with NOT_FOUND and writes no audit log when the guardrail disappears before the update', async () => {
      const { caller, added } = await addPackage();
      const createAudit = jest.mocked(createAuditLog);
      createAudit.mockClear();
      const commitTransaction = db.transaction.bind(db);
      jest.spyOn(db, 'transaction').mockImplementationOnce(async run => {
        await db.delete(organization_guardrails).where(eq(organization_guardrails.id, added.id));
        return commitTransaction(run);
      });

      await expect(
        caller.organizations.mcpGuardrails.setStatus({
          organizationId,
          guardrailId: added.id,
          status: 'disabled',
        })
      ).rejects.toMatchObject({ code: 'NOT_FOUND', message: 'Guardrail not found' });
      expect(createAudit).not.toHaveBeenCalled();
    });

    it('deletes an guardrail and audits it', async () => {
      const { caller, added } = await addPackage();

      await caller.organizations.mcpGuardrails.delete({ organizationId, guardrailId: added.id });

      const rows = await db
        .select()
        .from(organization_guardrails)
        .where(and(eq(organization_guardrails.id, added.id)));
      expect(rows).toEqual([]);
      expect((await latestAuditLog()).action).toBe('organization.guardrail.remove');
    });

    it('does not let an admin touch another organization’s guardrail', async () => {
      const { caller, added } = await addPackage();

      await expect(
        caller.organizations.mcpGuardrails.delete({
          organizationId: otherOrganizationId,
          guardrailId: added.id,
        })
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
      await expect(
        caller.organizations.mcpGuardrails.setStatus({
          organizationId: otherOrganizationId,
          guardrailId: added.id,
          status: 'disabled',
        })
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    });

    it('lists guardrails sorted by name, ignoring case', async () => {
      const caller = await createCallerForRouter(testRouter, owner.id);
      for (const name of ['Zed', 'alpha', 'Mid']) {
        await caller.organizations.mcpGuardrails.add({
          organizationId,
          type: 'mcp',
          source: 'custom',
          name,
          target: { kind: 'package', ecosystem: 'npm', identifier: `pkg-${name.toLowerCase()}` },
        });
      }
      const result = await caller.organizations.mcpGuardrails.list({ organizationId });
      expect(result.guardrails.map(guardrail => guardrail.name)).toEqual(['alpha', 'Mid', 'Zed']);
    });
  });

  describe('connections', () => {
    const remoteTarget = { kind: 'remote', url: 'https://mcp.example.com/mcp' } as const;
    const packageTarget = {
      kind: 'package',
      ecosystem: 'npm',
      identifier: 'left-pad-mcp',
    } as const;

    function event(
      overrides: Partial<NewOrganizationMcpConnectEvent> &
        Pick<NewOrganizationMcpConnectEvent, 'decision'>
    ): NewOrganizationMcpConnectEvent {
      return {
        organization_id: organizationId,
        kilo_user_id: owner.id,
        client: 'cli',
        identity_key: 'remote:https://mcp.example.com/mcp',
        target: remoteTarget,
        server_name: 'example',
        ...overrides,
      };
    }

    async function seedEvents() {
      await db.insert(organization_mcp_connect_events).values([
        event({ decision: 'denied', kilo_user_id: owner.id, created_at: '2026-10-01T10:00:00Z' }),
        event({ decision: 'denied', kilo_user_id: owner.id, created_at: '2026-10-02T10:00:00Z' }),
        event({
          decision: 'denied',
          kilo_user_id: member.id,
          client: 'vscode',
          created_at: '2026-10-03T10:00:00Z',
        }),
        event({
          decision: 'allowed',
          kilo_user_id: member.id,
          client: 'cloud_agent',
          created_at: '2026-10-04T10:00:00Z',
        }),
        event({
          decision: 'denied',
          identity_key: 'npm:left-pad-mcp',
          target: packageTarget,
          server_name: null,
          created_at: '2026-10-05T10:00:00Z',
        }),
      ]);
    }

    it('aggregates events per server with distinct users per decision', async () => {
      await seedEvents();
      const caller = await createCallerForRouter(testRouter, owner.id);

      const result = await caller.organizations.mcpGuardrails.listConnections({ organizationId });

      expect(result.nextCursor).toBeNull();
      expect(result.connections).toEqual([
        expect.objectContaining({
          identityKey: 'npm:left-pad-mcp',
          target: packageTarget,
          serverName: null,
          clients: ['cli'],
          allowedUsers: 0,
          deniedUsers: 1,
          isOnAllowedList: false,
        }),
        expect.objectContaining({
          identityKey: 'remote:https://mcp.example.com/mcp',
          target: remoteTarget,
          serverName: 'example',
          clients: ['cli', 'cloud_agent', 'vscode'],
          allowedUsers: 1,
          deniedUsers: 2,
          lastSeenAt: '2026-10-04T10:00:00.000Z',
          isOnAllowedList: false,
        }),
      ]);
    });

    it('breaks equal-timestamp ties deterministically by decision and client', async () => {
      await db.insert(organization_mcp_connect_events).values([
        event({
          decision: 'denied',
          client: 'vscode',
          target: { kind: 'package', ecosystem: 'npm', identifier: 'denied-tie' },
          server_name: 'denied-tie',
          created_at: '2026-10-01T10:00:00Z',
        }),
        event({
          decision: 'allowed',
          client: 'cli',
          target: { kind: 'package', ecosystem: 'npm', identifier: 'allowed-tie' },
          server_name: 'allowed-tie',
          created_at: '2026-10-01T10:00:00Z',
        }),
        event({
          decision: 'allowed',
          client: 'vscode',
          target: { kind: 'package', ecosystem: 'npm', identifier: 'allowed-vscode-tie' },
          server_name: 'allowed-vscode-tie',
          created_at: '2026-10-01T10:00:00Z',
        }),
      ]);
      const caller = await createCallerForRouter(testRouter, owner.id);

      const result = await caller.organizations.mcpGuardrails.listConnections({ organizationId });

      expect(result.connections).toEqual([
        expect.objectContaining({
          identityKey: 'remote:https://mcp.example.com/mcp',
          target: { kind: 'package', ecosystem: 'npm', identifier: 'allowed-tie' },
          serverName: 'allowed-tie',
        }),
      ]);
    });

    it('filters by decision and client', async () => {
      await seedEvents();
      const caller = await createCallerForRouter(testRouter, owner.id);

      const denied = await caller.organizations.mcpGuardrails.listConnections({
        organizationId,
        decision: 'denied',
      });
      expect(denied.connections).toHaveLength(2);
      expect(denied.connections[1]).toEqual(
        expect.objectContaining({ allowedUsers: 0, deniedUsers: 2, clients: ['cli', 'vscode'] })
      );

      const allowed = await caller.organizations.mcpGuardrails.listConnections({
        organizationId,
        decision: 'allowed',
      });
      expect(allowed.connections).toHaveLength(1);
      expect(allowed.connections[0]).toEqual(
        expect.objectContaining({ allowedUsers: 1, deniedUsers: 0, clients: ['cloud_agent'] })
      );

      const vscode = await caller.organizations.mcpGuardrails.listConnections({
        organizationId,
        client: 'vscode',
      });
      expect(vscode.connections).toHaveLength(1);
      expect(vscode.connections[0].deniedUsers).toBe(1);
    });

    it('resolves the latest target and server name within the active decision and client filters', async () => {
      const identityKey = 'remote:https://mcp.example.com/mcp';
      await db.insert(organization_mcp_connect_events).values([
        event({
          decision: 'denied',
          identity_key: identityKey,
          target: { kind: 'remote', url: 'https://first.example.com/mcp' },
          server_name: 'first-name',
          created_at: '2026-10-01T10:00:00Z',
        }),
        event({
          decision: 'denied',
          identity_key: identityKey,
          target: { kind: 'remote', url: 'https://denied-latest.example.com/mcp' },
          server_name: 'denied-latest-name',
          client: 'vscode',
          kilo_user_id: member.id,
          created_at: '2026-10-02T10:00:00Z',
        }),
        event({
          decision: 'allowed',
          identity_key: identityKey,
          target: { kind: 'remote', url: 'https://allowed-latest.example.com/mcp' },
          server_name: null,
          created_at: '2026-10-03T10:00:00Z',
        }),
      ]);
      const caller = await createCallerForRouter(testRouter, owner.id);

      const all = await caller.organizations.mcpGuardrails.listConnections({
        organizationId,
      });
      expect(all.connections).toEqual([
        expect.objectContaining({
          identityKey,
          target: { kind: 'remote', url: 'https://allowed-latest.example.com/mcp' },
          serverName: null,
          allowedUsers: 1,
          deniedUsers: 2,
        }),
      ]);

      const denied = await caller.organizations.mcpGuardrails.listConnections({
        organizationId,
        decision: 'denied',
      });
      expect(denied.connections).toEqual([
        expect.objectContaining({
          identityKey,
          target: { kind: 'remote', url: 'https://denied-latest.example.com/mcp' },
          serverName: 'denied-latest-name',
          allowedUsers: 0,
          deniedUsers: 2,
        }),
      ]);

      const vscode = await caller.organizations.mcpGuardrails.listConnections({
        organizationId,
        client: 'vscode',
      });
      expect(vscode.connections).toEqual([
        expect.objectContaining({
          identityKey,
          target: { kind: 'remote', url: 'https://denied-latest.example.com/mcp' },
          serverName: 'denied-latest-name',
        }),
      ]);
    });

    it('paginates connections deterministically and resolves latest events with a bounded lateral lookup', async () => {
      const groupCount = 55;
      const baseTime = Date.UTC(2026, 9, 1);
      const values: NewOrganizationMcpConnectEvent[] = [];
      for (let i = 0; i < groupCount; i++) {
        const suffix = String(i).padStart(2, '0');
        const identityKey = `npm:package-${suffix}`;
        values.push(
          event({
            decision: 'denied',
            identity_key: identityKey,
            target: { kind: 'package', ecosystem: 'npm', identifier: `old-package-${suffix}` },
            server_name: `old-server-${suffix}`,
            created_at: new Date(baseTime - 60_000).toISOString(),
          }),
          event({
            decision: 'denied',
            identity_key: identityKey,
            target: { kind: 'package', ecosystem: 'npm', identifier: `package-${suffix}` },
            server_name: `server-${suffix}`,
            created_at: new Date(baseTime).toISOString(),
          })
        );
        // Enough history per group that the per-group top-1 lookup prefers the
        // identity-scoped index over scanning all organization events.
        for (let j = 0; j < 98; j++) {
          values.push(
            event({
              decision: 'denied',
              identity_key: identityKey,
              target: { kind: 'package', ecosystem: 'npm', identifier: `older-${suffix}-${j}` },
              server_name: `older-server-${suffix}-${j}`,
              created_at: new Date(baseTime - 61_000 - j * 1000).toISOString(),
            })
          );
        }
      }
      await db.insert(organization_mcp_connect_events).values(values);

      const caller = await createCallerForRouter(testRouter, owner.id);
      type CapturedQuery = { text: string; params: unknown[] };
      const originalQuery = pool.query.bind(pool);
      const captured: CapturedQuery[] = [];
      const querySpy = jest.spyOn(pool, 'query').mockImplementation(((...args: unknown[]) => {
        const [config, queryValues] = args;
        let text = '';
        let params: unknown[] = [];
        if (typeof config === 'string') {
          text = config;
          if (Array.isArray(queryValues)) params = queryValues;
        } else if (config && typeof config === 'object') {
          const queryConfig = config as { text?: string; values?: unknown[] };
          text = queryConfig.text ?? '';
          params = Array.isArray(queryValues) ? queryValues : (queryConfig.values ?? []);
        }
        captured.push({ text, params });
        return (originalQuery as unknown as (...a: unknown[]) => unknown)(...args);
      }) as unknown as typeof pool.query);

      let firstPage: Awaited<ReturnType<typeof caller.organizations.mcpGuardrails.listConnections>>;
      let keysetSecondPage: Awaited<
        ReturnType<typeof caller.organizations.mcpGuardrails.listConnections>
      >;
      let legacySecondPage: Awaited<
        ReturnType<typeof caller.organizations.mcpGuardrails.listConnections>
      >;
      let pastEnd: Awaited<ReturnType<typeof caller.organizations.mcpGuardrails.listConnections>>;
      try {
        firstPage = await caller.organizations.mcpGuardrails.listConnections({ organizationId });
        if (!firstPage.nextPageCursor) throw new Error('first page did not return a cursor');
        keysetSecondPage = await caller.organizations.mcpGuardrails.listConnections({
          organizationId,
          cursor: firstPage.nextPageCursor,
        });
        legacySecondPage = await caller.organizations.mcpGuardrails.listConnections({
          organizationId,
          cursor: 50,
        });
        pastEnd = await caller.organizations.mcpGuardrails.listConnections({
          organizationId,
          cursor: 100,
        });
      } finally {
        querySpy.mockRestore();
      }

      expect(firstPage.nextCursor).toBe(50);
      expect(typeof firstPage.nextPageCursor).toBe('string');
      expect(firstPage.nextPageCursor).toMatch(/^[A-Za-z0-9_-]+$/);
      expect(firstPage.connections).toHaveLength(50);
      expect(firstPage.connections[0]).toEqual(
        expect.objectContaining({
          identityKey: 'npm:package-00',
          target: { kind: 'package', ecosystem: 'npm', identifier: 'package-00' },
          serverName: 'server-00',
        })
      );
      expect(firstPage.connections[49]?.identityKey).toBe('npm:package-49');
      expect(firstPage.connections[0]).not.toHaveProperty('cursorLastSeenAt');

      const expectedSecondPage = Array.from({ length: 5 }, (_, i) => `npm:package-${50 + i}`);
      const keysetSecondPageKeys = keysetSecondPage.connections.map(
        connection => connection.identityKey
      );
      const legacySecondPageKeys = legacySecondPage.connections.map(
        connection => connection.identityKey
      );
      expect(keysetSecondPage.nextCursor).toBeNull();
      expect(keysetSecondPage.nextPageCursor).toBeNull();
      expect(keysetSecondPageKeys).toEqual(expectedSecondPage);
      expect(keysetSecondPage.connections[0]?.serverName).toBe('server-50');
      expect(legacySecondPage.nextCursor).toBeNull();
      expect(legacySecondPage.nextPageCursor).toBeNull();
      expect(legacySecondPageKeys).toEqual(expectedSecondPage);
      expect(pastEnd).toEqual({ connections: [], nextCursor: null, nextPageCursor: null });

      const queries = captured.filter(
        candidate =>
          candidate.text.includes('organization_mcp_connect_events') &&
          candidate.text.includes('paged_connections')
      );
      expect(queries).toHaveLength(4);
      const [query, keysetQuery, legacyQuery] = queries;
      if (!query || !keysetQuery || !legacyQuery) {
        throw new Error('listConnections query was not captured');
      }
      expect(query.text).toMatch(/WITH RECURSIVE/i);
      expect(query.text).toMatch(/CROSS JOIN LATERAL/i);
      expect(query.text).not.toMatch(/\bOFFSET\b/i);
      expect(query.text).not.toMatch(
        /array_agg\s*\([^)]*\b(?:target|server_name)\b[^)]*order\s+by/i
      );
      expect(keysetQuery.text).not.toMatch(/\bOFFSET\b/i);
      expect(keysetQuery.text).toMatch(
        /last_seen_at\s*<\s*\$\d+::timestamptz\s+OR\s+\(\s*last_seen_at\s*=\s*\$\d+::timestamptz\s+AND\s+identity_key\s*>\s*\$\d+/
      );
      expect(legacyQuery.text).toMatch(/\bOFFSET\s+\$\d+/i);

      type PlanNode = {
        'Node Type'?: string;
        'Relation Name'?: string;
        'Index Name'?: string;
        Plans?: PlanNode[];
      };
      const collectPlanNodes = (value: unknown, nodes: PlanNode[] = []): PlanNode[] => {
        if (Array.isArray(value)) {
          for (const item of value) collectPlanNodes(item, nodes);
          return nodes;
        }
        if (value === null || typeof value !== 'object') return nodes;
        const record = value as Record<string, unknown>;
        if (typeof record['Node Type'] === 'string') nodes.push(record as PlanNode);
        for (const [key, child] of Object.entries(record)) {
          if (key !== 'Node Type') collectPlanNodes(child, nodes);
        }
        return nodes;
      };
      const client = await pool.connect();
      let explain: { rows: Record<string, unknown>[] };
      try {
        await client.query('BEGIN');
        await client.query('SET LOCAL enable_seqscan = off');
        explain = await client.query({
          text: `EXPLAIN (ANALYZE, TIMING OFF, FORMAT JSON) ${query.text}`,
          values: query.params,
        });
        await client.query('ROLLBACK');
      } finally {
        client.release();
      }
      const raw = (explain.rows[0] as Record<string, unknown> | undefined)?.['QUERY PLAN'];
      const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
      const nodes = collectPlanNodes(parsed);
      expect(
        nodes.some(
          node =>
            node['Relation Name'] === 'organization_mcp_connect_events' &&
            /^Index (Only )?Scan$/.test(node['Node Type'] ?? '')
        )
      ).toBe(true);
      expect(
        nodes.some(
          node =>
            node['Relation Name'] === 'organization_mcp_connect_events' &&
            node['Index Name'] === 'IDX_org_mcp_connect_events_org_identity'
        )
      ).toBe(true);
    });

    it('continues keyset pagination with microsecond precision within a millisecond', async () => {
      const valueCount = 52;
      const values: NewOrganizationMcpConnectEvent[] = [];
      for (let i = 0; i < valueCount; i++) {
        values.push(
          event({
            decision: 'denied',
            identity_key: `npm:micro-${String(i).padStart(2, '0')}`,
            target: { kind: 'package', ecosystem: 'npm', identifier: `micro-${i}` },
            server_name: `micro-server-${i}`,
            created_at: `2026-10-02T10:00:00.000${String(i).padStart(3, '0')}Z`,
          })
        );
      }
      await db.insert(organization_mcp_connect_events).values(values);
      const caller = await createCallerForRouter(testRouter, owner.id);

      const firstPage = await caller.organizations.mcpGuardrails.listConnections({
        organizationId,
      });
      expect(firstPage.connections).toHaveLength(50);
      expect(firstPage.connections[49]?.identityKey).toBe('npm:micro-02');
      expect(firstPage.connections[49]?.lastSeenAt).toBe('2026-10-02T10:00:00.000Z');
      expect(firstPage.nextCursor).toBe(50);
      expect(typeof firstPage.nextPageCursor).toBe('string');
      if (!firstPage.nextPageCursor) throw new Error('first page did not return a cursor');

      const secondPage = await caller.organizations.mcpGuardrails.listConnections({
        organizationId,
        cursor: firstPage.nextPageCursor,
      });
      expect(secondPage.connections.map(connection => connection.identityKey)).toEqual([
        'npm:micro-01',
        'npm:micro-00',
      ]);
      expect(secondPage.nextCursor).toBeNull();
      expect(secondPage.nextPageCursor).toBeNull();
    });

    it('validates connection cursors and preserves legacy numeric offsets', async () => {
      await seedEvents();
      const caller = await createCallerForRouter(testRouter, owner.id);
      const encode = (value: unknown) =>
        Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');

      await expect(
        caller.organizations.mcpGuardrails.listConnections({
          organizationId,
          cursor: Number.MAX_SAFE_INTEGER + 1,
        })
      ).rejects.toThrow();
      await expect(
        caller.organizations.mcpGuardrails.listConnections({
          organizationId,
          cursor: 501,
        })
      ).resolves.toEqual({ connections: [], nextCursor: null, nextPageCursor: null });
      await expect(
        caller.organizations.mcpGuardrails.listConnections({
          organizationId,
          cursor: -1,
        })
      ).rejects.toThrow();
      await expect(
        caller.organizations.mcpGuardrails.listConnections({
          organizationId,
          cursor: 1.5,
        })
      ).rejects.toThrow();
      for (const cursor of ['', 'not-a-cursor']) {
        await expect(
          caller.organizations.mcpGuardrails.listConnections({
            organizationId,
            cursor,
          })
        ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      }
      for (const badPayload of [
        [],
        null,
        'string',
        { lastSeenAt: 123, identityKey: 'npm:left-pad-mcp' },
        { lastSeenAt: '2026-10-01T10:00:00.000000Z', identityKey: 123 },
      ]) {
        await expect(
          caller.organizations.mcpGuardrails.listConnections({
            organizationId,
            cursor: encode(badPayload),
          })
        ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      }
      await expect(
        caller.organizations.mcpGuardrails.listConnections({
          organizationId,
          cursor: encode({
            identityKey: 'npm:left-pad-mcp',
            lastSeenAt: '2026-10-01T10:00:00.000000Z',
          }),
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      await expect(
        caller.organizations.mcpGuardrails.listConnections({
          organizationId,
          cursor: encode({
            lastSeenAt: '2026-10-01T10:00:00.000000Z',
            identityKey: 'npm:left-pad-mcp',
            extra: true,
          }),
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      await expect(
        caller.organizations.mcpGuardrails.listConnections({
          organizationId,
          cursor: encode({
            lastSeenAt: '2026-02-30T10:00:00.000000Z',
            identityKey: 'npm:left-pad-mcp',
          }),
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      for (const lastSeenAt of ['0000-01-01T00:00:00.000000Z', '0000-02-29T00:00:00.000000Z']) {
        await expect(
          caller.organizations.mcpGuardrails.listConnections({
            organizationId,
            cursor: encode({ lastSeenAt, identityKey: 'npm:left-pad-mcp' }),
          })
        ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      }
      for (const identityKey of [
        '\u0000',
        'npm:\u0000left-pad-mcp',
        'npm:left\n-pad-mcp',
        'npm:left-pad-mcp\u001f',
        'npm:left-pad-mcp\u007f',
      ]) {
        await expect(
          caller.organizations.mcpGuardrails.listConnections({
            organizationId,
            cursor: encode({
              lastSeenAt: '2026-10-01T10:00:00.000000Z',
              identityKey,
            }),
          })
        ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      }
      const nonCanonical = Buffer.from(
        JSON.stringify(
          { lastSeenAt: '2026-10-01T10:00:00.000000Z', identityKey: 'npm:left-pad-mcp' },
          null,
          2
        ),
        'utf8'
      ).toString('base64url');
      await expect(
        caller.organizations.mcpGuardrails.listConnections({
          organizationId,
          cursor: nonCanonical,
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      await expect(
        caller.organizations.mcpGuardrails.listConnections({
          organizationId,
          cursor: `${encode({
            lastSeenAt: '2026-10-01T10:00:00.000000Z',
            identityKey: 'npm:left-pad-mcp',
          })}=`,
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

      const legacyZero = await caller.organizations.mcpGuardrails.listConnections({
        organizationId,
        cursor: 0,
      });
      expect(legacyZero.connections).toHaveLength(2);
      expect(legacyZero.nextCursor).toBeNull();
      expect(legacyZero.nextPageCursor).toBeNull();
      const legacyNull = await caller.organizations.mcpGuardrails.listConnections({
        organizationId,
        cursor: null,
      });
      expect(legacyNull.connections).toHaveLength(2);
      expect(legacyNull.nextCursor).toBeNull();
      expect(legacyNull.nextPageCursor).toBeNull();
      const legacyPastEnd = await caller.organizations.mcpGuardrails.listConnections({
        organizationId,
        cursor: 500,
      });
      expect(legacyPastEnd).toEqual({ connections: [], nextCursor: null, nextPageCursor: null });
    });

    it('bounds connection list work by distinct groups instead of historical events', async () => {
      const groupCount = 60;
      const eventsPerGroup = 100;
      const totalEvents = groupCount * eventsPerGroup;
      const baseTime = Date.UTC(2026, 9, 1);
      const values: NewOrganizationMcpConnectEvent[] = [];
      for (let i = 0; i < groupCount; i++) {
        const suffix = String(i).padStart(2, '0');
        for (let j = 0; j < eventsPerGroup; j++) {
          values.push(
            event({
              decision: 'denied',
              identity_key: `npm:bulk-${suffix}`,
              target: { kind: 'package', ecosystem: 'npm', identifier: `bulk-${suffix}` },
              server_name: `server-${suffix}`,
              client: 'cli',
              created_at: new Date(baseTime + i * 60_000 - j * 1_000).toISOString(),
            })
          );
        }
      }
      await db.insert(organization_mcp_connect_events).values(values);
      await pool.query('VACUUM (ANALYZE) organization_mcp_connect_events');

      type CapturedQuery = { text: string; params: unknown[] };
      type PlanNode = {
        'Node Type'?: string;
        'Relation Name'?: string;
        'Index Name'?: string;
        'Actual Rows'?: number;
        'Actual Loops'?: number;
        Plans?: PlanNode[];
      };
      const collectPlanNodes = (value: unknown, nodes: PlanNode[] = []): PlanNode[] => {
        if (Array.isArray(value)) {
          for (const item of value) collectPlanNodes(item, nodes);
          return nodes;
        }
        if (value === null || typeof value !== 'object') return nodes;
        const record = value as Record<string, unknown>;
        if (typeof record['Node Type'] === 'string') nodes.push(record as PlanNode);
        for (const [key, child] of Object.entries(record)) {
          if (key !== 'Node Type') collectPlanNodes(child, nodes);
        }
        return nodes;
      };

      const caller = await createCallerForRouter(testRouter, owner.id);
      for (const filters of [{}, { decision: 'denied' as const }, { client: 'cli' }]) {
        const originalQuery = pool.query.bind(pool);
        const captured: CapturedQuery[] = [];
        const querySpy = jest.spyOn(pool, 'query').mockImplementation(((...args: unknown[]) => {
          const [config, queryValues] = args;
          let text = '';
          let params: unknown[] = [];
          if (typeof config === 'string') {
            text = config;
            if (Array.isArray(queryValues)) params = queryValues;
          } else if (config && typeof config === 'object') {
            const queryConfig = config as { text?: string; values?: unknown[] };
            text = queryConfig.text ?? '';
            params = Array.isArray(queryValues) ? queryValues : (queryConfig.values ?? []);
          }
          captured.push({ text, params });
          return (originalQuery as unknown as (...a: unknown[]) => unknown)(...args);
        }) as unknown as typeof pool.query);

        let result: Awaited<ReturnType<typeof caller.organizations.mcpGuardrails.listConnections>>;
        try {
          result = await caller.organizations.mcpGuardrails.listConnections({
            organizationId,
            ...filters,
          });
        } finally {
          querySpy.mockRestore();
        }

        expect(result.connections).toHaveLength(50);
        expect(result.nextCursor).toBe(50);
        expect(typeof result.nextPageCursor).toBe('string');
        expect(
          result.connections.every(
            connection =>
              connection.clients.join(',') === 'cli' &&
              connection.allowedUsers === 0 &&
              connection.deniedUsers === 1
          )
        ).toBe(true);

        const query = captured.find(
          candidate =>
            candidate.text.includes('organization_mcp_connect_events') &&
            candidate.text.includes('paged_connections')
        );
        if (!query) throw new Error('listConnections query was not captured');

        const explainClient = await pool.connect();
        let explain: { rows: Record<string, unknown>[] };
        try {
          await explainClient.query('BEGIN');
          await explainClient.query('SET LOCAL enable_seqscan = off');
          explain = await explainClient.query({
            text: `EXPLAIN (ANALYZE, TIMING OFF, FORMAT JSON) ${query.text}`,
            values: query.params,
          });
          await explainClient.query('ROLLBACK');
        } finally {
          explainClient.release();
        }
        const raw = (explain.rows[0] as Record<string, unknown> | undefined)?.['QUERY PLAN'];
        const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
        const nodes = collectPlanNodes(parsed);
        const expectedIndex =
          filters.decision !== undefined || filters.client !== undefined
            ? 'IDX_org_mcp_connect_events_org_identity_decision_client_created'
            : 'IDX_org_mcp_connect_events_org_identity';
        expect(
          nodes.some(
            node =>
              node['Relation Name'] === 'organization_mcp_connect_events' &&
              node['Index Name'] === expectedIndex
          )
        ).toBe(true);
        const workCount = nodes
          .filter(node => node['Relation Name'] === 'organization_mcp_connect_events')
          .reduce(
            (total, node) => total + (node['Actual Rows'] ?? 0) * (node['Actual Loops'] ?? 1),
            0
          );
        expect(workCount).toBeLessThan(totalEvents / 2);
      }
    });

    it('lists the users behind a server with their names', async () => {
      await seedEvents();
      const caller = await createCallerForRouter(testRouter, owner.id);

      const result = await caller.organizations.mcpGuardrails.connectionUsers({
        organizationId,
        identityKey: 'remote:https://mcp.example.com/mcp',
        decision: 'denied',
      });

      expect(result.users).toEqual([
        expect.objectContaining({
          userId: member.id,
          name: 'Member Guardrails',
          email: 'member-guardrails@example.com',
          client: 'vscode',
          decision: 'denied',
          connects: 1,
        }),
        expect.objectContaining({
          userId: owner.id,
          name: 'Owner Guardrails',
          client: 'cli',
          decision: 'denied',
          connects: 2,
        }),
      ]);
    });

    it('does not expose events from other organizations or to members', async () => {
      await db
        .insert(organization_mcp_connect_events)
        .values(event({ decision: 'denied', organization_id: otherOrganizationId }));
      const caller = await createCallerForRouter(testRouter, owner.id);
      const result = await caller.organizations.mcpGuardrails.listConnections({ organizationId });
      expect(result.connections).toEqual([]);

      const memberCaller = await createCallerForRouter(testRouter, member.id);
      await expect(
        memberCaller.organizations.mcpGuardrails.listConnections({ organizationId })
      ).rejects.toThrow();
    });

    it('keeps missing users and non-UUID user ids with numeric connect counts', async () => {
      await db.insert(organization_mcp_connect_events).values([
        event({
          decision: 'allowed',
          kilo_user_id: 'oauth-user-without-profile',
          created_at: '2026-10-06T10:00:00Z',
        }),
        event({
          decision: 'allowed',
          kilo_user_id: 'oauth-user-without-profile',
          created_at: '2026-10-07T10:00:00Z',
        }),
      ]);
      const caller = await createCallerForRouter(testRouter, owner.id);

      const result = await caller.organizations.mcpGuardrails.connectionUsers({
        organizationId,
        identityKey: 'remote:https://mcp.example.com/mcp',
        decision: 'allowed',
      });

      expect(result.users).toEqual([
        {
          userId: 'oauth-user-without-profile',
          name: null,
          email: null,
          client: 'cli',
          decision: 'allowed',
          connects: 2,
          lastSeenAt: '2026-10-07T10:00:00.000Z',
        },
      ]);
      expect(typeof result.users[0].connects).toBe('number');
    });

    it('limits groups before joining users and preserves ordering', async () => {
      const groupCount = 205;
      const baseTime = Date.UTC(2026, 9, 1);
      const values: NewOrganizationMcpConnectEvent[] = [];
      for (let i = 0; i < groupCount; i++) {
        const userId = `deleted-user-${i}`;
        const createdAt = baseTime + i * 60_000;
        values.push(
          event({
            decision: 'denied',
            kilo_user_id: userId,
            created_at: new Date(createdAt).toISOString(),
          }),
          event({
            decision: 'denied',
            kilo_user_id: userId,
            created_at: new Date(createdAt + 1_000).toISOString(),
          })
        );
      }
      await db.insert(organization_mcp_connect_events).values(values);

      type CapturedQuery = { text: string; params: unknown[] };
      type PlanNode = {
        'Node Type'?: string;
        'Join Type'?: string;
        'Relation Name'?: string;
        'Actual Rows'?: number;
        Plans?: PlanNode[];
      };
      const collectPlanNodes = (value: unknown, nodes: PlanNode[] = []): PlanNode[] => {
        if (Array.isArray(value)) {
          for (const item of value) collectPlanNodes(item, nodes);
          return nodes;
        }
        if (value === null || typeof value !== 'object') return nodes;
        const record = value as Record<string, unknown>;
        if (typeof record['Node Type'] === 'string') nodes.push(record as PlanNode);
        for (const [key, child] of Object.entries(record)) {
          if (key !== 'Node Type') collectPlanNodes(child, nodes);
        }
        return nodes;
      };
      const hasRelation = (node: PlanNode, relation: string): boolean =>
        node['Relation Name'] === relation ||
        (node.Plans ?? []).some(child => hasRelation(child, relation));

      const caller = await createCallerForRouter(testRouter, owner.id);
      const originalQuery = pool.query.bind(pool);
      const captured: CapturedQuery[] = [];
      const querySpy = jest.spyOn(pool, 'query').mockImplementation(((...args: unknown[]) => {
        const [config, queryValues] = args;
        let text = '';
        let params: unknown[] = [];
        if (typeof config === 'string') {
          text = config;
          if (Array.isArray(queryValues)) params = queryValues;
        } else if (config && typeof config === 'object') {
          const queryConfig = config as { text?: string; values?: unknown[] };
          text = queryConfig.text ?? '';
          params = Array.isArray(queryValues) ? queryValues : (queryConfig.values ?? []);
        }
        captured.push({ text, params });
        return (originalQuery as unknown as (...a: unknown[]) => unknown)(...args);
      }) as unknown as typeof pool.query);

      let result: Awaited<ReturnType<typeof caller.organizations.mcpGuardrails.connectionUsers>>;
      try {
        result = await caller.organizations.mcpGuardrails.connectionUsers({
          organizationId,
          identityKey: 'remote:https://mcp.example.com/mcp',
          decision: 'denied',
        });
      } finally {
        querySpy.mockRestore();
      }

      expect(result.users).toHaveLength(200);
      expect(result.users[0]).toEqual({
        userId: 'deleted-user-204',
        name: null,
        email: null,
        client: 'cli',
        decision: 'denied',
        connects: 2,
        lastSeenAt: new Date(baseTime + 204 * 60_000 + 1_000).toISOString(),
      });
      expect(result.users[199].userId).toBe('deleted-user-5');
      expect(result.users.every(user => typeof user.connects === 'number')).toBe(true);

      const query = captured.find(
        candidate =>
          candidate.text.includes('organization_mcp_connect_events') &&
          candidate.text.includes('max(')
      );
      if (!query) throw new Error('connectionUsers query was not captured');
      const explain = await pool.query({
        text: `EXPLAIN (ANALYZE, TIMING OFF, FORMAT JSON) ${query.text}`,
        values: query.params,
      });
      const raw = (explain.rows[0] as Record<string, unknown> | undefined)?.['QUERY PLAN'];
      const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
      const joinNode = collectPlanNodes(parsed).find(
        node =>
          (node['Join Type'] === 'Left' || /Left Join/.test(node['Node Type'] ?? '')) &&
          hasRelation(node, 'kilocode_users')
      );
      expect(joinNode).toBeDefined();
      expect(joinNode?.['Actual Rows']).toBeLessThanOrEqual(200);
    });

    it('aggregates connection users from the covering index with zero heap fetches', async () => {
      const baseTime = Date.UTC(2026, 9, 2);
      const values: NewOrganizationMcpConnectEvent[] = [];
      for (const decision of ['allowed', 'denied'] as const) {
        for (const client of ['cli', 'vscode']) {
          for (let i = 0; i < 200; i++) {
            values.push(
              event({
                decision,
                client,
                kilo_user_id: i % 2 === 0 ? owner.id : member.id,
                server_name: `padding-${'x'.repeat(500)}`,
                created_at: new Date(baseTime + values.length * 1_000).toISOString(),
              })
            );
          }
        }
      }
      await db.insert(organization_mcp_connect_events).values(values);
      // Two passes ensure the visibility map marks the newly inserted pages as all-visible.
      await pool.query('VACUUM (ANALYZE, FREEZE) organization_mcp_connect_events');
      await pool.query('VACUUM (ANALYZE, FREEZE) organization_mcp_connect_events');

      type CapturedQuery = { text: string; params: unknown[] };
      type PlanNode = {
        'Node Type'?: string;
        'Relation Name'?: string;
        'Index Name'?: string;
        'Heap Fetches'?: number;
        Plans?: PlanNode[];
      };
      const collectPlanNodes = (value: unknown, nodes: PlanNode[] = []): PlanNode[] => {
        if (Array.isArray(value)) {
          for (const item of value) collectPlanNodes(item, nodes);
          return nodes;
        }
        if (value === null || typeof value !== 'object') return nodes;
        const record = value as Record<string, unknown>;
        if (typeof record['Node Type'] === 'string') nodes.push(record as PlanNode);
        for (const [key, child] of Object.entries(record)) {
          if (key !== 'Node Type') collectPlanNodes(child, nodes);
        }
        return nodes;
      };

      const caller = await createCallerForRouter(testRouter, owner.id);
      const originalQuery = pool.query.bind(pool);
      const captured: CapturedQuery[] = [];
      const querySpy = jest.spyOn(pool, 'query').mockImplementation(((...args: unknown[]) => {
        const [config, queryValues] = args;
        let text = '';
        let params: unknown[] = [];
        if (typeof config === 'string') {
          text = config;
          if (Array.isArray(queryValues)) params = queryValues;
        } else if (config && typeof config === 'object') {
          const queryConfig = config as { text?: string; values?: unknown[] };
          text = queryConfig.text ?? '';
          params = Array.isArray(queryValues) ? queryValues : (queryConfig.values ?? []);
        }
        captured.push({ text, params });
        return (originalQuery as unknown as (...a: unknown[]) => unknown)(...args);
      }) as unknown as typeof pool.query);

      try {
        const filterCases: Array<{ decision?: 'allowed' | 'denied'; client?: string }> = [
          {},
          { decision: 'denied' },
          { client: 'cli' },
          { decision: 'denied', client: 'cli' },
        ];
        for (const filters of filterCases) {
          captured.length = 0;
          const result = await caller.organizations.mcpGuardrails.connectionUsers({
            organizationId,
            identityKey: 'remote:https://mcp.example.com/mcp',
            ...filters,
          });

          const expectedGroups = (filters.decision ? 1 : 2) * (filters.client ? 1 : 2) * 2;
          expect(result.users).toHaveLength(expectedGroups);
          expect(result.users.every(user => user.connects === 100)).toBe(true);
          if (filters.decision) {
            expect(result.users.every(user => user.decision === filters.decision)).toBe(true);
          }
          if (filters.client) {
            expect(result.users.every(user => user.client === filters.client)).toBe(true);
          }
          const lastSeen = result.users.map(user => user.lastSeenAt as string);
          expect(lastSeen).toEqual([...lastSeen].sort().reverse());

          const query = captured.find(
            candidate =>
              candidate.text.includes('organization_mcp_connect_events') &&
              candidate.text.includes('max(')
          );
          if (!query) throw new Error('connectionUsers query was not captured');

          const explainClient = await pool.connect();
          let explain: { rows: Record<string, unknown>[] };
          try {
            await explainClient.query('BEGIN');
            await explainClient.query('SET LOCAL enable_seqscan = off');
            await explainClient.query('SET LOCAL enable_bitmapscan = off');
            // Earlier tests leave allocated index pages behind; favor avoiding heap
            // fetches so the plan reflects the covering index rather than page bloat.
            await explainClient.query('SET LOCAL random_page_cost = 0.01');
            explain = await explainClient.query({
              text: `EXPLAIN (ANALYZE, TIMING OFF, FORMAT JSON) ${query.text}`,
              values: query.params,
            });
            await explainClient.query('ROLLBACK');
          } finally {
            explainClient.release();
          }

          const raw = (explain.rows[0] as Record<string, unknown> | undefined)?.['QUERY PLAN'];
          const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
          const eventNodes = collectPlanNodes(parsed).filter(
            node => node['Relation Name'] === 'organization_mcp_connect_events'
          );
          expect(eventNodes.length).toBeGreaterThan(0);
          for (const node of eventNodes) {
            expect(node['Node Type']).toBe('Index Only Scan');
            expect(node['Index Name']).toBe(
              'IDX_org_mcp_connect_events_org_identity_dec_client_user_created'
            );
            expect(node['Heap Fetches']).toBe(0);
          }
        }
      } finally {
        querySpy.mockRestore();
      }
    });

    it('approves a server as the matching registry entry', async () => {
      await seedEvents();
      mockFindMatch.mockResolvedValue({ item: registryItem, versionSpecHint: null });
      const caller = await createCallerForRouter(testRouter, owner.id);

      const result = await caller.organizations.mcpGuardrails.approveConnection({
        organizationId,
        identityKey: 'remote:https://mcp.example.com/mcp',
      });

      expect(mockFindMatch).toHaveBeenCalledWith(remoteTarget);
      expect(result.matchedRegistry).toBe('mcp_registry');
      expect(result.guardrail).toEqual(
        expect.objectContaining({
          identityKey: 'remote:https://mcp.example.com/mcp',
          name: 'Example Server',
          source: { registry: 'mcp_registry', id: 'io.example/server' },
        })
      );
      const auditLog = await latestAuditLog();
      expect(auditLog.action).toBe('organization.guardrail.add');
      expect(auditLog.message).toMatch(/^Approved MCP server Example Server/);
      const listed = await caller.organizations.mcpGuardrails.listConnections({ organizationId });
      expect(
        listed.connections.find(row => row.identityKey === 'remote:https://mcp.example.com/mcp')
          ?.isOnAllowedList
      ).toBe(true);
    });

    it('approves a server without a registry match as a custom server', async () => {
      await seedEvents();
      mockFindMatch.mockResolvedValue(null);
      const caller = await createCallerForRouter(testRouter, owner.id);

      const result = await caller.organizations.mcpGuardrails.approveConnection({
        organizationId,
        identityKey: 'npm:left-pad-mcp',
      });

      expect(result.matchedRegistry).toBeNull();
      expect(result.guardrail).toEqual(
        expect.objectContaining({
          name: 'left-pad-mcp',
          source: { registry: 'custom', id: null },
          config: {
            kind: 'package',
            ecosystem: 'npm',
            identifier: 'left-pad-mcp',
            version_spec: null,
            min_version: null,
          },
        })
      );
    });

    it('falls back to the package name when the recorded server name is blank', async () => {
      await db.insert(organization_mcp_connect_events).values(
        event({
          decision: 'denied',
          identity_key: 'npm:left-pad-mcp',
          target: packageTarget,
          server_name: '   ',
          created_at: '2026-10-05T10:00:00Z',
        })
      );
      mockFindMatch.mockResolvedValue(null);
      const caller = await createCallerForRouter(testRouter, owner.id);

      const result = await caller.organizations.mcpGuardrails.approveConnection({
        organizationId,
        identityKey: 'npm:left-pad-mcp',
      });

      expect(result.guardrail.name).toBe('left-pad-mcp');
    });

    describe('identityKey length boundary', () => {
      const atLimit = `npm:${'a'.repeat(MAX_MCP_IDENTITY_KEY_LENGTH - 'npm:'.length)}`;
      const overLimit = `npm:${'a'.repeat(MAX_MCP_IDENTITY_KEY_LENGTH - 'npm:'.length + 1)}`;

      it('accepts an identityKey at the policy limit for registry add', async () => {
        mockResolve.mockResolvedValue({
          ...registryItem,
          variants: [
            {
              eligible: true,
              label: 'npm',
              identityKey: atLimit,
              target: {
                kind: 'package',
                ecosystem: 'npm',
                identifier: atLimit.slice('npm:'.length),
              },
              versionSpecHint: null,
            },
          ],
        });
        const caller = await createCallerForRouter(testRouter, owner.id);

        await expect(
          caller.organizations.mcpGuardrails.add({
            organizationId,
            type: 'mcp',
            source: 'mcp_registry',
            sourceId: 'io.example/server',
            identityKey: atLimit,
          })
        ).resolves.toMatchObject({ identityKey: atLimit });
      });

      it('rejects an identityKey beyond the policy limit for registry add', async () => {
        const caller = await createCallerForRouter(testRouter, owner.id);

        await expect(
          caller.organizations.mcpGuardrails.add({
            organizationId,
            type: 'mcp',
            source: 'mcp_registry',
            sourceId: 'io.example/server',
            identityKey: overLimit,
          })
        ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      });

      it('accepts an identityKey at the policy limit for connectionUsers', async () => {
        const caller = await createCallerForRouter(testRouter, owner.id);

        await expect(
          caller.organizations.mcpGuardrails.connectionUsers({
            organizationId,
            identityKey: atLimit,
          })
        ).resolves.toEqual({ users: [] });
      });

      it('rejects an identityKey beyond the policy limit for connectionUsers', async () => {
        const caller = await createCallerForRouter(testRouter, owner.id);

        await expect(
          caller.organizations.mcpGuardrails.connectionUsers({
            organizationId,
            identityKey: overLimit,
          })
        ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      });

      it('accepts an identityKey at the policy limit for approveConnection', async () => {
        const caller = await createCallerForRouter(testRouter, owner.id);

        await expect(
          caller.organizations.mcpGuardrails.approveConnection({
            organizationId,
            identityKey: atLimit,
          })
        ).rejects.toMatchObject({ code: 'NOT_FOUND' });
      });

      it('rejects an identityKey beyond the policy limit for approveConnection', async () => {
        const caller = await createCallerForRouter(testRouter, owner.id);

        await expect(
          caller.organizations.mcpGuardrails.approveConnection({
            organizationId,
            identityKey: overLimit,
          })
        ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      });
    });

    it('rejects approving an unknown or already allowed server', async () => {
      await seedEvents();
      mockFindMatch.mockResolvedValue(null);
      const caller = await createCallerForRouter(testRouter, owner.id);

      await expect(
        caller.organizations.mcpGuardrails.approveConnection({
          organizationId,
          identityKey: 'npm:never-seen',
        })
      ).rejects.toThrow('No connections found for this server.');

      await caller.organizations.mcpGuardrails.approveConnection({
        organizationId,
        identityKey: 'npm:left-pad-mcp',
      });
      await expect(
        caller.organizations.mcpGuardrails.approveConnection({
          organizationId,
          identityKey: 'npm:left-pad-mcp',
        })
      ).rejects.toThrow('This MCP server is already on the allow list.');
    });
  });
});
