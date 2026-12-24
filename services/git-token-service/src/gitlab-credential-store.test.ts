import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createDrizzleClient } from '@kilocode/db/client';
import {
  agent_configs,
  kilocode_users,
  platform_access_token_credentials,
  platform_integrations,
} from '@kilocode/db/schema';
import { eq } from 'drizzle-orm';
import { DrizzleGitLabCredentialStore } from './gitlab-credential-store.js';
import type { GitLabCredentialFence } from './gitlab-credential-service.js';

const databaseUrl = process.env.GITHUB_IDENTITY_TEST_POSTGRES_URL;
const now = '2026-07-13T12:00:00.000Z';

describe('GitLab credential lookup bindings', () => {
  const integrationId = '00000000-0000-4000-8000-000000000004';
  const credentialRow = { id: 'credential-row' };
  const grant = {
    grant_id: '00000000-0000-4000-8000-000000000005',
    subject_user_id: 'user-1',
    organization_id: null,
    provider_account_id: '77',
    config_id: '00000000-0000-4000-8000-000000000006',
    config_revision: 1,
    projects: {
      '42': {
        credential_id: '00000000-0000-4000-8000-000000000007',
        credential_version: 1,
        token_digest: 'a'.repeat(64),
      },
    },
  };

  function storeFor(metadata: Record<string, unknown>) {
    let selectCalls = 0;
    const db = {
      select: () => {
        const index = selectCalls++;
        return {
          from: () => ({
            where: () => ({
              limit: async () => (index === 0 ? [credentialRow] : [{ selected: true }]),
            }),
          }),
        };
      },
    };
    const store = new DrizzleGitLabCredentialStore({} as never);
    const internal = store as unknown as {
      lookupService: { findGitLabIntegration: () => Promise<unknown> };
      getDb: () => typeof db;
    };
    internal.lookupService = {
      findGitLabIntegration: async () => ({
        success: true,
        integrationId,
        integrationType: 'oauth',
        accountId: '77',
        accountLogin: 'fixture-login',
        metadata,
      }),
    };
    internal.getDb = () => db;
    return store;
  }

  const request = {
    actor: { userId: 'user-1' },
    selector: { credential: 'project-exact' as const, integrationId, projectId: '42' },
  };

  it('reads the active grant for a non-workflow project read', async () => {
    const store = storeFor({
      gitlab_instance_url: 'https://gitlab.com',
      uts_forge_grant: grant,
    });

    await expect(store.findCredential(request)).resolves.toMatchObject({
      parent: {
        forgeGrant: grant,
        hasForgeGrantKey: true,
        providerSubjectId: '77',
        projectSelected: true,
      },
      credential: credentialRow,
    });
  });

  it('keeps a tombstoned grant distinguishable from an absent one on non-workflow reads', async () => {
    const store = storeFor({
      gitlab_instance_url: 'https://gitlab.com',
      uts_forge_grant: null,
    });

    const loaded = await store.findCredential(request);
    expect(loaded?.parent.forgeGrant).toBeNull();
    expect(loaded?.parent.hasForgeGrantKey).toBe(true);
  });
});

/*
 * The last-use fence of an unenrolled GitLab release: the final conditional update must still see
 * no grant key on the integration and an enabled reviewer selecting the project, so an enrollment
 * or deselection that commits after the initial read updates zero rows.
 */
describe.skipIf(!databaseUrl)('GitLab credential last-use fence', () => {
  const ownerId = `gitlab-store-owner-${randomUUID()}`;
  const integrationId = randomUUID();
  const credentialId = randomUUID();
  const configId = randomUUID();
  let database: ReturnType<typeof createDrizzleClient>;
  let store: DrizzleGitLabCredentialStore;

  function fence(projectId = '42'): GitLabCredentialFence {
    return {
      credentialTable: 'access-token',
      integrationId,
      credentialId,
      credentialVersion: 1,
      unenrolledFallback: { projectId, ownerUserId: ownerId, ownerOrgId: null },
    };
  }

  async function setSelection(repositoryIds: Array<number | string>) {
    await database.db
      .update(agent_configs)
      .set({
        config: { repository_selection_mode: 'selected', selected_repository_ids: repositoryIds },
      })
      .where(eq(agent_configs.id, configId));
  }

  beforeAll(async () => {
    if (!databaseUrl) throw new Error('A local test database is required');
    database = createDrizzleClient({ connectionString: databaseUrl });
    await database.db.insert(kilocode_users).values({
      id: ownerId,
      google_user_email: `${ownerId}@example.com`,
      google_user_name: 'Synthetic GitLab owner',
      google_user_image_url: '',
      stripe_customer_id: 'synthetic',
    });
    await database.db.insert(platform_integrations).values({
      id: integrationId,
      owned_by_user_id: ownerId,
      platform: 'gitlab',
      integration_type: 'oauth',
      integration_status: 'active',
      platform_account_id: '101',
      platform_account_login: 'fixture-login',
      metadata: { gitlab_instance_url: 'https://gitlab.com' },
    });
    await database.db.insert(platform_access_token_credentials).values({
      id: credentialId,
      platform_integration_id: integrationId,
      token_encrypted: 'opaque-envelope',
      provider_credential_type: 'project_access_token',
      provider_resource_id: '42',
      provider_base_url: 'https://gitlab.com',
      credential_version: 1,
    });
    await database.db.insert(agent_configs).values({
      id: configId,
      owned_by_user_id: ownerId,
      agent_type: 'code_review',
      platform: 'gitlab',
      created_by: ownerId,
      is_enabled: true,
      config: { repository_selection_mode: 'selected', selected_repository_ids: [42] },
    });
    store = new DrizzleGitLabCredentialStore({
      HYPERDRIVE: { connectionString: databaseUrl },
    } as never);
  });

  beforeEach(async () => {
    await database.db
      .update(platform_integrations)
      .set({ metadata: { gitlab_instance_url: 'https://gitlab.com' } })
      .where(eq(platform_integrations.id, integrationId));
    await setSelection([42]);
  });

  afterAll(async () => {
    if (!database) return;
    await database.db
      .delete(platform_integrations)
      .where(eq(platform_integrations.id, integrationId));
    await database.db.delete(agent_configs).where(eq(agent_configs.id, configId));
    await database.db.delete(kilocode_users).where(eq(kilocode_users.id, ownerId));
    await database.pool.end();
  });

  it('updates the credential while the integration is unenrolled and the project is selected', async () => {
    await expect(store.markUsed(fence(), now)).resolves.toBe(true);
    await expect(store.markUsed(fence('42'), now)).resolves.toBe(true);
  });

  it('updates zero rows once an enrollment writes the grant key', async () => {
    await database.db
      .update(platform_integrations)
      .set({
        metadata: {
          gitlab_instance_url: 'https://gitlab.com',
          uts_forge_grant: { grant_id: randomUUID() },
        },
      })
      .where(eq(platform_integrations.id, integrationId));

    await expect(store.markUsed(fence(), now)).resolves.toBe(false);
  });

  it('updates zero rows once a credential replacement tombstones the grant key', async () => {
    await database.db
      .update(platform_integrations)
      .set({ metadata: { gitlab_instance_url: 'https://gitlab.com', uts_forge_grant: null } })
      .where(eq(platform_integrations.id, integrationId));

    await expect(store.markUsed(fence(), now)).resolves.toBe(false);
  });

  it('updates zero rows once the project is deselected', async () => {
    await setSelection([43]);

    await expect(store.markUsed(fence(), now)).resolves.toBe(false);
  });
});
