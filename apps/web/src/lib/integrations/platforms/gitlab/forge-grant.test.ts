import { createHash, randomUUID } from 'node:crypto';
import {
  agent_configs,
  platform_access_token_credentials,
  platform_integrations,
} from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { eq } from 'drizzle-orm';
import type { createGitForgeGrant } from '../git-forge-grants';
import type { enrollGitLabForgeGrant as EnrollGitLabForgeGrant } from './forge-grant';

let enrollGitLabForgeGrant: typeof EnrollGitLabForgeGrant;
let mockCreateGitForgeGrant: jest.MockedFunction<typeof createGitForgeGrant>;
jest.mock('../git-forge-grants', () => ({
  createGitForgeGrant: jest.fn(),
  gitForgeIssuer: (variable: string) => process.env[variable] ?? 'legacy',
}));
jest.mock('next/headers', () => ({ headers: () => Promise.resolve(new Headers()) }));

beforeAll(async () => {
  mockCreateGitForgeGrant = jest.mocked((await import('../git-forge-grants')).createGitForgeGrant);
  ({ enrollGitLabForgeGrant } = await import('./forge-grant'));
});

const grantId = randomUUID();
const syntheticToken = 'fixture-project-credential';
const providerBase = 'https://gitlab.example.test';

async function selectedProject() {
  const user = await insertTestUser();
  const owner = { type: 'user', id: user.id } as const;
  const [config] = await db
    .insert(agent_configs)
    .values({
      owned_by_user_id: user.id,
      agent_type: 'code_review',
      platform: 'gitlab',
      config: { repository_selection_mode: 'selected', selected_repository_ids: [42] },
      is_enabled: true,
      created_by: user.id,
    })
    .returning({ id: agent_configs.id });
  const [integration] = await db
    .insert(platform_integrations)
    .values({
      owned_by_user_id: user.id,
      platform: 'gitlab',
      integration_type: 'oauth',
      integration_status: 'active',
      platform_account_id: '98',
      metadata: { gitlab_instance_url: providerBase },
    })
    .returning({ id: platform_integrations.id });
  const [credential] = await db
    .insert(platform_access_token_credentials)
    .values({
      platform_integration_id: integration.id,
      provider_credential_type: 'project_access_token',
      provider_resource_id: '42',
      provider_base_url: providerBase,
      token_encrypted: 'synthetic-envelope-fixture',
      credential_version: 3,
      provider_metadata: {
        providerCredentialId: '4',
        authorizedAccountId: '98',
        expiresOn: '2031-01-01',
      },
    })
    .returning({ id: platform_access_token_credentials.id });
  return { owner, configId: config.id, integrationId: integration.id, credentialId: credential.id };
}

const oldSelector = process.env.GITLAB_CREDENTIAL_TOKEN_ISSUER;
afterEach(() => {
  if (oldSelector === undefined) delete process.env.GITLAB_CREDENTIAL_TOKEN_ISSUER;
  else process.env.GITLAB_CREDENTIAL_TOKEN_ISSUER = oldSelector;
  mockCreateGitForgeGrant.mockReset();
});

it('pins the enabled project’s provisioned source and does not widen to the integration credential', async () => {
  const { owner, integrationId, configId, credentialId } = await selectedProject();
  process.env.GITLAB_CREDENTIAL_TOKEN_ISSUER = 'enroll';
  mockCreateGitForgeGrant.mockResolvedValue({ kind: 'created', grantId });
  const result = await enrollGitLabForgeGrant(owner, owner.id, async (_integration, projectId) => {
    if (projectId !== '42') throw new Error('provisioned an unselected project');
    return syntheticToken;
  });
  const [row] = await db
    .select({ metadata: platform_integrations.metadata })
    .from(platform_integrations)
    .where(eq(platform_integrations.id, integrationId));
  expect(result).toBe('enrolled');
  expect(row.metadata).toHaveProperty('uts_forge_grant', {
    grant_id: grantId,
    subject_user_id: owner.id,
    organization_id: null,
    provider_account_id: '98',
    config_id: configId,
    config_revision: 1,
    projects: {
      '42': {
        credential_id: credentialId,
        credential_version: 3,
        token_digest: createHash('sha256').update(syntheticToken).digest('hex'),
      },
    },
  });
});

it('does not attach consent to a same-account row rewritten during enrollment', async () => {
  const { owner, integrationId } = await selectedProject();
  process.env.GITLAB_CREDENTIAL_TOKEN_ISSUER = 'enroll';
  mockCreateGitForgeGrant.mockResolvedValue({ kind: 'created', grantId });
  const result = await enrollGitLabForgeGrant(owner, owner.id, async integration => {
    await db
      .update(platform_integrations)
      .set({ metadata: integration.metadata, updated_at: integration.updated_at })
      .where(eq(platform_integrations.id, integrationId));
    return syntheticToken;
  });
  const [row] = await db
    .select({ metadata: platform_integrations.metadata })
    .from(platform_integrations)
    .where(eq(platform_integrations.id, integrationId));
  expect(result).toBe('connection_changed');
  expect(row.metadata).not.toHaveProperty('uts_forge_grant');
});
