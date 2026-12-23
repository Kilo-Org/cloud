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
const staleBefore = '2026-07-13T11:55:00.000Z';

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
    await database.db
      .update(platform_access_token_credentials)
      .set({ last_used_at: null })
      .where(eq(platform_access_token_credentials.id, credentialId));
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
    await expect(store.verifyFence(fence())).resolves.toBe(true);
    await expect(store.markUsed(fence(), now, staleBefore)).resolves.toBe(true);
    await database.db
      .update(platform_access_token_credentials)
      .set({ last_used_at: null })
      .where(eq(platform_access_token_credentials.id, credentialId));
    await expect(store.markUsed(fence('42'), now, staleBefore)).resolves.toBe(true);
  });

  it('updates zero rows for a fresh last_used_at timestamp', async () => {
    await database.db
      .update(platform_access_token_credentials)
      .set({ last_used_at: '2026-07-13T11:58:00.000Z' })
      .where(eq(platform_access_token_credentials.id, credentialId));

    await expect(store.verifyFence(fence())).resolves.toBe(true);
    await expect(store.markUsed(fence(), now, staleBefore)).resolves.toBe(false);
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

    await expect(store.verifyFence(fence())).resolves.toBe(false);
    await expect(store.markUsed(fence(), now, staleBefore)).resolves.toBe(false);
  });

  it('updates zero rows once a credential replacement tombstones the grant key', async () => {
    await database.db
      .update(platform_integrations)
      .set({ metadata: { gitlab_instance_url: 'https://gitlab.com', uts_forge_grant: null } })
      .where(eq(platform_integrations.id, integrationId));

    await expect(store.verifyFence(fence())).resolves.toBe(false);
    await expect(store.markUsed(fence(), now, staleBefore)).resolves.toBe(false);
  });

  it('updates zero rows once the project is deselected', async () => {
    await setSelection([43]);

    await expect(store.verifyFence(fence())).resolves.toBe(false);
    await expect(store.markUsed(fence(), now, staleBefore)).resolves.toBe(false);
  });
});
