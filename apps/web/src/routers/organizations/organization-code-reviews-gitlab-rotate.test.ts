const mockSyncWebhooksForRepositories = jest.fn();
const mockGetValidGitLabToken = jest.fn();
const mockIsGitLabCredentialConnected = jest.fn();

jest.mock('@/lib/integrations/platforms/gitlab/webhook-sync', () => {
  // The rotation mutation derives its repository selection with the real
  // helper; only the network-touching sync is replaced.
  const actual: Record<string, unknown> = jest.requireActual(
    '@/lib/integrations/platforms/gitlab/webhook-sync'
  );
  return {
    ...actual,
    syncWebhooksForRepositories: (...args: unknown[]) => mockSyncWebhooksForRepositories(...args),
  };
});

jest.mock('@/lib/integrations/gitlab-service', () => ({
  getValidGitLabToken: (...args: unknown[]) => mockGetValidGitLabToken(...args),
  isGitLabCredentialConnected: (...args: unknown[]) => mockIsGitLabCredentialConnected(...args),
}));

// NOTE: `jest` is intentionally NOT imported from '@jest/globals' here. The
// @swc/jest transform only hoists `jest.mock(...)` above the static imports
// when `jest` is the global binding; importing it as a local binding disables
// that hoist, so the mocks below would register AFTER `createCallerForUser`
// pulls in the real gitlab-service. Using global `jest` keeps the mocks hoisted.
import { afterAll, beforeEach, describe, expect, it } from '@jest/globals';
import { createCallerForUser, createSessionCallerForUser } from '@/routers/test-utils';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { addUserToOrganization } from '@kilocode/web-shared/lib/organizations/organizations';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  agent_configs,
  kilocode_users,
  organization_audit_logs,
  organization_memberships,
  organizations,
  platform_integrations,
} from '@kilocode/db/schema';
import { and, eq, inArray } from 'drizzle-orm';

const CREATED_ORG_IDS: string[] = [];
const SEED_USER_IDS: string[] = [];

async function makeOrgAndOwner() {
  const owner = await insertTestUser();
  SEED_USER_IDS.push(owner.id);
  // require_seats=false grants the trial-bypass that
  // organizationBillingMutationProcedure needs.
  const organization = await createTestOrganization(
    `GitLab rotate ${crypto.randomUUID()}`,
    owner.id,
    0,
    {},
    false
  );
  CREATED_ORG_IDS.push(organization.id);
  return { owner, organization };
}

async function seedGitLabIntegration(
  organizationId: string,
  metadata: Record<string, unknown>,
  integrationStatus: 'active' | 'suspended' = 'active'
): Promise<{ id: string; secret: string | undefined }> {
  const oldSecret = 'old-secret-do-not-leak';
  const [integration] = await db
    .insert(platform_integrations)
    .values({
      owned_by_organization_id: organizationId,
      platform: 'gitlab',
      integration_type: 'oauth',
      integration_status: integrationStatus,
      platform_installation_id: `inst-${crypto.randomUUID()}`,
      metadata: { ...metadata, webhook_secret: oldSecret },
    })
    .returning();
  return { id: integration!.id, secret: oldSecret };
}

async function readMetadata(organizationId: string) {
  const row = await db.query.platform_integrations.findFirst({
    where: and(
      eq(platform_integrations.owned_by_organization_id, organizationId),
      eq(platform_integrations.platform, 'gitlab')
    ),
  });
  return (row?.metadata ?? {}) as Record<string, unknown>;
}

async function readWebhookSecret(organizationId: string): Promise<string | undefined> {
  const md = await readMetadata(organizationId);
  return md.webhook_secret as string | undefined;
}

async function settingsChangeAuditMessages(organizationId: string): Promise<string[]> {
  const rows = await db
    .select({ message: organization_audit_logs.message })
    .from(organization_audit_logs)
    .where(
      and(
        eq(organization_audit_logs.organization_id, organizationId),
        eq(organization_audit_logs.action, 'organization.settings.change')
      )
    );
  return rows.map(r => r.message);
}

describe('P1-D-32 GitLab webhook secret (rotation + status)', () => {
  afterAll(async () => {
    for (const organizationId of CREATED_ORG_IDS) {
      await db
        .delete(organization_audit_logs)
        .where(eq(organization_audit_logs.organization_id, organizationId));
      await db
        .delete(platform_integrations)
        .where(eq(platform_integrations.owned_by_organization_id, organizationId));
      await db
        .delete(agent_configs)
        .where(eq(agent_configs.owned_by_organization_id, organizationId));
      await db
        .delete(organization_memberships)
        .where(eq(organization_memberships.organization_id, organizationId));
      await db.delete(organizations).where(eq(organizations.id, organizationId));
    }
    if (SEED_USER_IDS.length > 0) {
      await db.delete(kilocode_users).where(inArray(kilocode_users.id, SEED_USER_IDS));
    }
  });

  beforeEach(() => {
    mockSyncWebhooksForRepositories.mockReset();
    mockGetValidGitLabToken.mockReset();
    mockIsGitLabCredentialConnected.mockReset().mockResolvedValue(true);
    // Default sync outcome: every currently-configured repo was "updated"
    // (mirrors the `previous=[]` "treat all as added" path used by rotate).
    mockSyncWebhooksForRepositories.mockImplementation(
      async (_token, _secret, selectedIds, _previous, configuredWebhooks) => {
        const updatedWebhooks: Record<
          string,
          { hook_id: number; created_at: string; updated_at?: string }
        > = {};
        for (const id of selectedIds) {
          const existing = configuredWebhooks[String(id)];
          updatedWebhooks[String(id)] = {
            hook_id: existing?.hook_id ?? 1000 + Number(id),
            created_at: existing?.created_at ?? new Date().toISOString(),
            updated_at: new Date().toISOString(),
          };
        }
        return {
          result: {
            created: [],
            updated: selectedIds.map((id: number) => ({ projectId: id, hookId: 1000 + id })),
            deleted: [],
            errors: [],
          },
          updatedWebhooks,
        };
      }
    );
    mockGetValidGitLabToken.mockResolvedValue('gitlab-access-token');
  });

  describe('organization review agent router: getGitLabStatus P1-D-32 (omits webhook secret)', () => {
    it('returns the integration shape WITHOUT webhookSecret for a non-privileged member', async () => {
      const { organization } = await makeOrgAndOwner();
      const member = await insertTestUser();
      SEED_USER_IDS.push(member.id);
      await addUserToOrganization(organization.id, member.id, 'member');

      await seedGitLabIntegration(organization.id, {
        gitlab_instance_url: 'https://gitlab.example.com',
        configured_webhooks: { '101': { hook_id: 9001, created_at: '2026-01-01T00:00:00Z' } },
      });

      const caller = await createCallerForUser(member.id);
      const status = await caller.organizations.reviewAgent.getGitLabStatus({
        organizationId: organization.id,
      });

      expect(status.connected).toBe(true);
      expect(status.integration).toBeDefined();
      // Regression guard: the secret must NEVER appear in the status
      // payload. If this assertion fails, the leak has been re-introduced.
      expect(status.integration).not.toHaveProperty('webhookSecret');
      expect((status.integration as Record<string, unknown>).webhookSecret).toBeUndefined();
      // The rest of the shape is preserved (the non-secret fields still ship;
      // account/repositorySelection/installedAt are passed through verbatim from
      // the stored integration row regardless of their concrete values).
      expect(status.integration).toEqual(
        expect.objectContaining({
          instanceUrl: 'https://gitlab.example.com',
        })
      );
      expect(status.integration).toHaveProperty('accountLogin');
      expect(status.integration).toHaveProperty('repositorySelection');
      expect(status.integration).toHaveProperty('installedAt');
    });

    it('still omits webhookSecret when the caller is the owner', async () => {
      const { owner, organization } = await makeOrgAndOwner();
      await seedGitLabIntegration(organization.id, {
        gitlab_instance_url: 'https://gitlab.com',
        configured_webhooks: {},
      });

      const caller = await createCallerForUser(owner.id);
      const status = await caller.organizations.reviewAgent.getGitLabStatus({
        organizationId: organization.id,
      });

      expect(status.connected).toBe(true);
      expect(status.integration).not.toHaveProperty('webhookSecret');
    });

    it('reports not connected when the stored credential is unusable despite a healthy row', async () => {
      const { organization } = await makeOrgAndOwner();
      const member = await insertTestUser();
      SEED_USER_IDS.push(member.id);
      await addUserToOrganization(organization.id, member.id, 'member');
      await seedGitLabIntegration(organization.id, {
        gitlab_instance_url: 'https://gitlab.example.com',
      });
      mockIsGitLabCredentialConnected.mockResolvedValue(false);

      const caller = await createCallerForUser(member.id);
      const status = await caller.organizations.reviewAgent.getGitLabStatus({
        organizationId: organization.id,
      });

      // A row the organization already authorized must ask for a
      // re-authorization, not a first-time connect.
      expect(status).toEqual({
        connected: false,
        reconnectRequired: true,
        integration: null,
      });
    });

    it('reports no reconnect for an organization that never connected GitLab', async () => {
      const { owner, organization } = await makeOrgAndOwner();

      const caller = await createCallerForUser(owner.id);
      const status = await caller.organizations.reviewAgent.getGitLabStatus({
        organizationId: organization.id,
      });

      expect(status).toEqual({
        connected: false,
        reconnectRequired: false,
        integration: null,
      });
    });

    it('reports reconnect for an existing row that is no longer active', async () => {
      const { owner, organization } = await makeOrgAndOwner();
      await seedGitLabIntegration(
        organization.id,
        { gitlab_instance_url: 'https://gitlab.example.com' },
        'suspended'
      );

      const caller = await createCallerForUser(owner.id);
      const status = await caller.organizations.reviewAgent.getGitLabStatus({
        organizationId: organization.id,
      });

      expect(status).toEqual({
        connected: false,
        reconnectRequired: true,
        integration: null,
      });
      // A row that cannot serve a review never reaches the credential broker.
      expect(mockIsGitLabCredentialConnected).not.toHaveBeenCalled();
    });

    it('reports a healthy organization connection without a reconnect marker', async () => {
      const { owner, organization } = await makeOrgAndOwner();
      await seedGitLabIntegration(organization.id, {
        gitlab_instance_url: 'https://gitlab.example.com',
      });

      const caller = await createCallerForUser(owner.id);
      const status = await caller.organizations.reviewAgent.getGitLabStatus({
        organizationId: organization.id,
      });

      expect(status.connected).toBe(true);
      expect(status.reconnectRequired).toBe(false);
    });

    it('keeps the row-based answer for a Kilo admin, whom the broker cannot authorize', async () => {
      const { organization } = await makeOrgAndOwner();
      const admin = await insertTestUser({ is_admin: true });
      SEED_USER_IDS.push(admin.id);
      await seedGitLabIntegration(organization.id, {
        gitlab_instance_url: 'https://gitlab.example.com',
      });
      mockIsGitLabCredentialConnected.mockResolvedValue(false);

      const caller = await createSessionCallerForUser(admin.id);
      const status = await caller.organizations.reviewAgent.getGitLabStatus({
        organizationId: organization.id,
      });

      expect(status.connected).toBe(true);
      expect(status.integration).toEqual(
        expect.objectContaining({ instanceUrl: 'https://gitlab.example.com' })
      );
      expect(mockIsGitLabCredentialConnected).not.toHaveBeenCalled();
    });
  });

  describe('organization review agent router: rotateGitLabWebhookSecret P1-D-32', () => {
    it('is denied for a plain org member (UNAUTHORIZED)', async () => {
      const { organization } = await makeOrgAndOwner();
      const member = await insertTestUser();
      SEED_USER_IDS.push(member.id);
      await addUserToOrganization(organization.id, member.id, 'member');
      await seedGitLabIntegration(organization.id, { configured_webhooks: {} });

      const caller = await createCallerForUser(member.id);
      await expect(
        caller.organizations.reviewAgent.rotateGitLabWebhookSecret({
          organizationId: organization.id,
        })
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    });

    it('is denied for a non-member (UNAUTHORIZED)', async () => {
      const { organization } = await makeOrgAndOwner();
      // No membership row for this user at all — should be FORBIDDEN by
      // the billing-mutation procedure before the handler runs.
      const stranger = await insertTestUser();
      SEED_USER_IDS.push(stranger.id);
      await seedGitLabIntegration(organization.id, { configured_webhooks: {} });

      const caller = await createCallerForUser(stranger.id);
      await expect(
        caller.organizations.reviewAgent.rotateGitLabWebhookSecret({
          organizationId: organization.id,
        })
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    });

    it('is allowed for the owner, persists a NEW secret, re-syncs webhooks, and returns the new secret once', async () => {
      const { owner, organization } = await makeOrgAndOwner();
      const configured = {
        '101': { hook_id: 9001, created_at: '2026-01-01T00:00:00Z' },
        '202': { hook_id: 9002, created_at: '2026-01-02T00:00:00Z' },
      };
      await seedGitLabIntegration(organization.id, {
        gitlab_instance_url: 'https://gitlab.example.com',
        configured_webhooks: configured,
      });

      const caller = await createCallerForUser(owner.id);
      const result = await caller.organizations.reviewAgent.rotateGitLabWebhookSecret({
        organizationId: organization.id,
      });

      // Returned secret must be a non-empty hex string and distinct from
      // the previously stored one. The new secret is returned ONCE here.
      expect(typeof result.webhookSecret).toBe('string');
      expect(result.webhookSecret).toMatch(/^[0-9a-f]{64}$/);
      expect(result.webhookSecret).not.toBe('old-secret-do-not-leak');

      // Re-sync must be invoked exactly once, with the new secret, the
      // configured repo ids (as numbers), previous=[] (so every currently
      // configured repo is treated as "added" and UPDATED in place), the
      // existing configured_webhooks map, and the stored instance URL.
      expect(mockSyncWebhooksForRepositories).toHaveBeenCalledTimes(1);
      expect(mockSyncWebhooksForRepositories).toHaveBeenCalledWith(
        'gitlab-access-token',
        result.webhookSecret,
        [101, 202],
        [],
        configured,
        'https://gitlab.example.com'
      );
      expect(result.webhookSync.updated).toBe(2);
      expect(result.webhookSync.created).toBe(0);
      expect(result.webhookSync.deleted).toBe(0);
      expect(result.webhookSync.errors).toEqual([]);
      expect(result.configuredWebhookCount).toBe(2);

      // Persistence: metadata.webhook_secret is the NEW secret and
      // metadata.configured_webhooks was updated with the sync output.
      const storedSecret = await readWebhookSecret(organization.id);
      expect(storedSecret).toBe(result.webhookSecret);

      const storedMetadata = await readMetadata(organization.id);
      const storedConfigured = storedMetadata.configured_webhooks as Record<
        string,
        { hook_id: number; created_at: string; updated_at?: string }
      >;
      expect(Object.keys(storedConfigured).sort()).toEqual(['101', '202']);
      expect(storedConfigured['101']?.updated_at).toBeDefined();
      expect(storedConfigured['202']?.updated_at).toBeDefined();

      // The new secret is NEVER logged/returned elsewhere — the only
      // exposure point is the one-shot return value above. Audit log
      // records the rotation event WITHOUT the secret.
      const auditMessages = await settingsChangeAuditMessages(organization.id);
      const rotateMessages = auditMessages.filter(m =>
        m.startsWith('Rotated GitLab webhook secret')
      );
      expect(rotateMessages).toHaveLength(1);
      expect(rotateMessages[0]).not.toContain(result.webhookSecret);
      expect(rotateMessages[0]).toContain('2 updated');
    });

    it('is allowed for a billing_manager, with the same re-sync behavior', async () => {
      const { organization } = await makeOrgAndOwner();
      const billingManager = await insertTestUser();
      SEED_USER_IDS.push(billingManager.id);
      await addUserToOrganization(organization.id, billingManager.id, 'billing_manager');
      const configured = {
        '303': { hook_id: 9030, created_at: '2026-02-01T00:00:00Z' },
      };
      await seedGitLabIntegration(organization.id, {
        gitlab_instance_url: 'https://gitlab.com',
        configured_webhooks: configured,
      });

      const caller = await createCallerForUser(billingManager.id);
      const result = await caller.organizations.reviewAgent.rotateGitLabWebhookSecret({
        organizationId: organization.id,
      });

      expect(result.webhookSecret).toMatch(/^[0-9a-f]{64}$/);
      expect(mockSyncWebhooksForRepositories).toHaveBeenCalledWith(
        'gitlab-access-token',
        result.webhookSecret,
        [303],
        [],
        configured,
        'https://gitlab.com'
      );
      expect(await readWebhookSecret(organization.id)).toBe(result.webhookSecret);
    });

    it('with empty configured_webhooks returns the new secret and does NOT call sync', async () => {
      const { owner, organization } = await makeOrgAndOwner();
      await seedGitLabIntegration(organization.id, {
        gitlab_instance_url: 'https://gitlab.example.com',
        configured_webhooks: {},
      });

      const caller = await createCallerForUser(owner.id);
      const result = await caller.organizations.reviewAgent.rotateGitLabWebhookSecret({
        organizationId: organization.id,
      });

      expect(result.webhookSecret).toMatch(/^[0-9a-f]{64}$/);
      expect(result.webhookSync).toEqual({
        created: 0,
        updated: 0,
        deleted: 0,
        errors: [],
      });
      expect(result.configuredWebhookCount).toBe(0);
      expect(mockSyncWebhooksForRepositories).not.toHaveBeenCalled();
      // No token lookup needed when there are no webhooks to re-sync.
      expect(mockGetValidGitLabToken).not.toHaveBeenCalled();
      // The new secret was still persisted for manual reconfiguration.
      expect(await readWebhookSecret(organization.id)).toBe(result.webhookSecret);

      // Audit log mentions the no-rotation branch so operators can tell
      // manual-only rotations apart from synced rotations.
      const auditMessages = await settingsChangeAuditMessages(organization.id);
      expect(auditMessages).toEqual([
        'Rotated GitLab webhook secret (no Kilo-managed webhooks to re-sync)',
      ]);
    });

    it('only touches THIS integration — does not rotate another orgs secret', async () => {
      const { owner: ownerA, organization: orgA } = await makeOrgAndOwner();
      const { organization: orgB } = await makeOrgAndOwner();

      const configuredA = { '1': { hook_id: 1, created_at: '2026-01-01T00:00:00Z' } };
      const configuredB = { '2': { hook_id: 2, created_at: '2026-01-01T00:00:00Z' } };
      await seedGitLabIntegration(orgA.id, {
        gitlab_instance_url: 'https://gitlab.com',
        configured_webhooks: configuredA,
      });
      await seedGitLabIntegration(orgB.id, {
        gitlab_instance_url: 'https://gitlab.com',
        configured_webhooks: configuredB,
      });

      const oldSecretB = await readWebhookSecret(orgB.id);
      expect(oldSecretB).toBe('old-secret-do-not-leak');

      const callerA = await createCallerForUser(ownerA.id);
      const result = await callerA.organizations.reviewAgent.rotateGitLabWebhookSecret({
        organizationId: orgA.id,
      });

      // Org A was rotated; org B is untouched.
      expect(await readWebhookSecret(orgA.id)).toBe(result.webhookSecret);
      expect(await readWebhookSecret(orgB.id)).toBe('old-secret-do-not-leak');

      // Sync was called only once, for org A's configured repo id.
      expect(mockSyncWebhooksForRepositories).toHaveBeenCalledTimes(1);
      expect(mockSyncWebhooksForRepositories).toHaveBeenCalledWith(
        'gitlab-access-token',
        result.webhookSecret,
        [1],
        [],
        configuredA,
        'https://gitlab.com'
      );
    });

    it('persists the NEW secret even when the webhook re-sync throws (no lost-secret state)', async () => {
      const { owner, organization } = await makeOrgAndOwner();
      const configured = {
        '404': { hook_id: 9040, created_at: '2026-03-01T00:00:00Z' },
      };
      await seedGitLabIntegration(organization.id, {
        gitlab_instance_url: 'https://gitlab.example.com',
        configured_webhooks: configured,
      });
      // The GitLab re-sync call fails outright (e.g. a 5xx from GitLab).
      const syncError = new Error('gitlab responded 500');
      mockSyncWebhooksForRepositories.mockRejectedValueOnce(syncError);

      const caller = await createCallerForUser(owner.id);
      // The mutation MUST NOT throw — losing the just-rotated secret while
      // GitLab may already carry it would strand the integration.
      const result = await caller.organizations.reviewAgent.rotateGitLabWebhookSecret({
        organizationId: organization.id,
      });

      expect(result.webhookSecret).toMatch(/^[0-9a-f]{64}$/);
      expect(result.webhookSecret).not.toBe('old-secret-do-not-leak');
      // The failure is surfaced as a sync error, not swallowed silently.
      expect(result.webhookSync.errors).toHaveLength(1);
      expect(result.webhookSync.updated).toBe(0);

      // The new secret is persisted regardless, so the operator can recover
      // via manual reconfiguration and a retry does not desync further.
      expect(await readWebhookSecret(organization.id)).toBe(result.webhookSecret);

      // Neither the surfaced error payload nor the audit log leaks the secret.
      expect(JSON.stringify(result.webhookSync.errors)).not.toContain(result.webhookSecret);
      const auditMessages = await settingsChangeAuditMessages(organization.id);
      const rotateMessages = auditMessages.filter(m =>
        m.startsWith('Rotated GitLab webhook secret')
      );
      expect(rotateMessages).toHaveLength(1);
      expect(rotateMessages[0]).not.toContain(result.webhookSecret);
    });

    it('persists the NEW secret even when the access-token lookup throws', async () => {
      const { owner, organization } = await makeOrgAndOwner();
      const configured = {
        '505': { hook_id: 9050, created_at: '2026-03-02T00:00:00Z' },
      };
      await seedGitLabIntegration(organization.id, {
        gitlab_instance_url: 'https://gitlab.example.com',
        configured_webhooks: configured,
      });
      // Token resolution fails before the sync can run.
      mockGetValidGitLabToken.mockRejectedValueOnce(new Error('token expired'));

      const caller = await createCallerForUser(owner.id);
      const result = await caller.organizations.reviewAgent.rotateGitLabWebhookSecret({
        organizationId: organization.id,
      });

      expect(result.webhookSecret).toMatch(/^[0-9a-f]{64}$/);
      expect(result.webhookSync.errors).toHaveLength(1);
      // Sync is never reached when the token lookup fails.
      expect(mockSyncWebhooksForRepositories).not.toHaveBeenCalled();
      // Secret still persisted for recovery.
      expect(await readWebhookSecret(organization.id)).toBe(result.webhookSecret);
    });

    it('re-signs only the repositories the stored configuration still selects', async () => {
      const { owner, organization } = await makeOrgAndOwner();
      // 202 is stored with a hook but is no longer selected: its hook must be
      // treated as a removal, never re-signed with the new secret.
      const configured = {
        '101': { hook_id: 9001, created_at: '2026-01-01T00:00:00Z' },
        '202': { hook_id: 9002, created_at: '2026-01-02T00:00:00Z' },
      };
      await seedGitLabIntegration(organization.id, {
        gitlab_instance_url: 'https://gitlab.example.com',
        configured_webhooks: configured,
      });
      await db.insert(agent_configs).values({
        owned_by_organization_id: organization.id,
        agent_type: 'code_review',
        platform: 'gitlab',
        config: {
          focus_areas: [],
          model_slug: 'kilo/fake-deterministic',
          repository_selection_mode: 'selected',
          review_style: 'balanced',
          selected_repository_ids: [101],
        },
        created_by: owner.id,
      });

      const caller = await createCallerForUser(owner.id);
      await caller.organizations.reviewAgent.rotateGitLabWebhookSecret({
        organizationId: organization.id,
      });

      // The sync receives the stored selection, not the stored map's keys, so it
      // re-signs 101 and falls into the removal path for 202.
      expect(mockSyncWebhooksForRepositories).toHaveBeenCalledTimes(1);
      expect(mockSyncWebhooksForRepositories).toHaveBeenCalledWith(
        'gitlab-access-token',
        expect.any(String),
        [101],
        [],
        configured,
        'https://gitlab.example.com'
      );
    });

    it('re-signs every stored entry when the configuration does not select repositories', async () => {
      const { owner, organization } = await makeOrgAndOwner();
      const configured = {
        '101': { hook_id: 9001, created_at: '2026-01-01T00:00:00Z' },
        '202': { hook_id: 9002, created_at: '2026-01-02T00:00:00Z' },
      };
      await seedGitLabIntegration(organization.id, {
        gitlab_instance_url: 'https://gitlab.example.com',
        configured_webhooks: configured,
      });
      // An `all`-mode row carries no usable selection, so a rotation must not
      // treat its stored entries as removed.
      await db.insert(agent_configs).values({
        owned_by_organization_id: organization.id,
        agent_type: 'code_review',
        platform: 'gitlab',
        config: {
          focus_areas: [],
          model_slug: 'kilo/fake-deterministic',
          repository_selection_mode: 'all',
          review_style: 'balanced',
          selected_repository_ids: [],
        },
        created_by: owner.id,
      });

      const caller = await createCallerForUser(owner.id);
      await caller.organizations.reviewAgent.rotateGitLabWebhookSecret({
        organizationId: organization.id,
      });

      expect(mockSyncWebhooksForRepositories).toHaveBeenCalledWith(
        'gitlab-access-token',
        expect.any(String),
        [101, 202],
        [],
        configured,
        'https://gitlab.example.com'
      );
    });

    it('re-signs every stored hook when `selected` mode selects an empty list', async () => {
      const { owner, organization } = await makeOrgAndOwner();
      const configured = {
        '101': { hook_id: 9001, created_at: '2026-01-01T00:00:00Z' },
        '202': { hook_id: 9002, created_at: '2026-01-02T00:00:00Z' },
      };
      await seedGitLabIntegration(organization.id, {
        gitlab_instance_url: 'https://gitlab.example.com',
        configured_webhooks: configured,
      });
      // `selected` mode with nothing selected carries no narrowing information
      // yet. Forwarding an empty list to the sync would treat every stored hook
      // as removed, so a rotation must fall back to the stored handles.
      await db.insert(agent_configs).values({
        owned_by_organization_id: organization.id,
        agent_type: 'code_review',
        platform: 'gitlab',
        config: {
          focus_areas: [],
          model_slug: 'kilo/fake-deterministic',
          repository_selection_mode: 'selected',
          review_style: 'balanced',
          selected_repository_ids: [],
        },
        created_by: owner.id,
      });

      const caller = await createCallerForUser(owner.id);
      await caller.organizations.reviewAgent.rotateGitLabWebhookSecret({
        organizationId: organization.id,
      });

      expect(mockSyncWebhooksForRepositories).toHaveBeenCalledTimes(1);
      expect(mockSyncWebhooksForRepositories).toHaveBeenCalledWith(
        'gitlab-access-token',
        expect.any(String),
        [101, 202],
        [],
        configured,
        'https://gitlab.example.com'
      );
    });

    it('never passes a selected id with no stored hook to the sync', async () => {
      const { owner, organization } = await makeOrgAndOwner();
      const configured = {
        '101': { hook_id: 9001, created_at: '2026-01-01T00:00:00Z' },
        '202': { hook_id: 9002, created_at: '2026-01-02T00:00:00Z' },
      };
      await seedGitLabIntegration(organization.id, {
        gitlab_instance_url: 'https://gitlab.example.com',
        configured_webhooks: configured,
      });
      // 999 is selected but was never configured by Kilo. Passing it to the sync
      // would make the rotation create a hook, which a secret rotation must
      // never do; only the stored handles are rotated.
      await db.insert(agent_configs).values({
        owned_by_organization_id: organization.id,
        agent_type: 'code_review',
        platform: 'gitlab',
        config: {
          focus_areas: [],
          model_slug: 'kilo/fake-deterministic',
          repository_selection_mode: 'selected',
          review_style: 'balanced',
          selected_repository_ids: [999],
        },
        created_by: owner.id,
      });

      const caller = await createCallerForUser(owner.id);
      await caller.organizations.reviewAgent.rotateGitLabWebhookSecret({
        organizationId: organization.id,
      });

      expect(mockSyncWebhooksForRepositories).toHaveBeenCalledTimes(1);
      const syncArgs = mockSyncWebhooksForRepositories.mock.calls[0]!;
      expect(syncArgs[2]).not.toContain(999);
      expect(syncArgs[2]).toEqual([101, 202]);
      expect(mockSyncWebhooksForRepositories).toHaveBeenCalledWith(
        'gitlab-access-token',
        expect.any(String),
        [101, 202],
        [],
        configured,
        'https://gitlab.example.com'
      );
    });
  });
});
