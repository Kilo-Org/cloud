import { createHash, randomUUID } from 'node:crypto';
import {
  agent_configs,
  platform_access_token_credentials,
  platform_integrations,
} from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { eq } from 'drizzle-orm';
import type { createGitForgeGrant, endGitForgeGrant } from '../git-forge-grants';
import type { enrollGitLabForgeGrant as EnrollGitLabForgeGrant } from './forge-grant';

let enrollGitLabForgeGrant: typeof EnrollGitLabForgeGrant;
let mockCreateGitForgeGrant: jest.MockedFunction<typeof createGitForgeGrant>;
let mockEndGitForgeGrant: jest.MockedFunction<typeof endGitForgeGrant>;
jest.mock('../git-forge-grants', () => ({
  createGitForgeGrant: jest.fn(),
  endGitForgeGrant: jest.fn(),
  gitForgeIssuer: (variable: string) => process.env[variable] ?? 'legacy',
}));
jest.mock('next/headers', () => ({ headers: () => Promise.resolve(new Headers()) }));

beforeAll(async () => {
  const grants = await import('../git-forge-grants');
  mockCreateGitForgeGrant = jest.mocked(grants.createGitForgeGrant);
  mockEndGitForgeGrant = jest.mocked(grants.endGitForgeGrant);
  ({ enrollGitLabForgeGrant } = await import('./forge-grant'));
});

const grantId = randomUUID();
const syntheticToken = 'fixture-project-credential';
const providerBase = 'https://gitlab.example.test';
const target = (integrationId: string) => `gitlab-credential:${integrationId}`;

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

function binding(ownerId: string, configId: string, credentialId: string, grant: string) {
  return {
    grant_id: grant,
    subject_user_id: ownerId,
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
  };
}

const oldSelector = process.env.GITLAB_CREDENTIAL_TOKEN_ISSUER;
afterEach(() => {
  if (oldSelector === undefined) delete process.env.GITLAB_CREDENTIAL_TOKEN_ISSUER;
  else process.env.GITLAB_CREDENTIAL_TOKEN_ISSUER = oldSelector;
  mockCreateGitForgeGrant.mockReset();
  mockEndGitForgeGrant.mockReset();
});

it('pins the enabled project’s provisioned source and binds the one live grant', async () => {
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
  expect(mockEndGitForgeGrant).not.toHaveBeenCalled();
  expect(row.metadata).toHaveProperty(
    'uts_forge_grant',
    binding(owner.id, configId, credentialId, grantId)
  );
});

it('retires the created grant when the connection changes during provisioning', async () => {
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
  expect(mockEndGitForgeGrant).toHaveBeenCalledTimes(1);
  expect(mockEndGitForgeGrant).toHaveBeenCalledWith(grantId, target(integrationId));
  expect(row.metadata).not.toHaveProperty('uts_forge_grant');
});

it('retires the created grant when provisioning throws after it was created', async () => {
  const { owner, integrationId } = await selectedProject();
  process.env.GITLAB_CREDENTIAL_TOKEN_ISSUER = 'enroll';
  mockCreateGitForgeGrant.mockResolvedValue({ kind: 'created', grantId });
  await expect(
    enrollGitLabForgeGrant(owner, owner.id, async () => {
      throw new Error('provider refused the project token');
    })
  ).rejects.toThrow('provider refused the project token');
  expect(mockEndGitForgeGrant).toHaveBeenCalledTimes(1);
  expect(mockEndGitForgeGrant).toHaveBeenCalledWith(grantId, target(integrationId));
});

it('replaces the binding of a prior grant and retires the displaced one', async () => {
  const { owner, integrationId, configId, credentialId } = await selectedProject();
  const prior = randomUUID();
  await db
    .update(platform_integrations)
    .set({
      metadata: {
        gitlab_instance_url: providerBase,
        uts_forge_grant: binding(owner.id, configId, credentialId, prior),
      },
    })
    .where(eq(platform_integrations.id, integrationId));
  process.env.GITLAB_CREDENTIAL_TOKEN_ISSUER = 'enroll';
  const live = new Set<string>([prior]);
  let created = '';
  mockCreateGitForgeGrant.mockImplementation(async () => {
    created = randomUUID();
    live.add(created);
    return { kind: 'created', grantId: created };
  });
  mockEndGitForgeGrant.mockImplementation(async retired => {
    live.delete(retired);
  });
  const result = await enrollGitLabForgeGrant(owner, owner.id, async () => syntheticToken);
  const [row] = await db
    .select({ metadata: platform_integrations.metadata })
    .from(platform_integrations)
    .where(eq(platform_integrations.id, integrationId));
  expect(result).toBe('enrolled');
  expect(created).not.toBe(prior);
  expect(row.metadata).toHaveProperty(
    'uts_forge_grant',
    binding(owner.id, configId, credentialId, created)
  );
  expect(mockEndGitForgeGrant).toHaveBeenCalledWith(prior, target(integrationId));
  expect([...live]).toEqual([created]);
});

it('surfaces a retirement the issuer did not acknowledge as retryable', async () => {
  const { owner, integrationId } = await selectedProject();
  process.env.GITLAB_CREDENTIAL_TOKEN_ISSUER = 'enroll';
  mockCreateGitForgeGrant.mockResolvedValue({ kind: 'created', grantId });
  mockEndGitForgeGrant.mockRejectedValue(new Error('issuer unavailable'));
  const result = await enrollGitLabForgeGrant(owner, owner.id, async integration => {
    await db
      .update(platform_integrations)
      .set({ metadata: integration.metadata, updated_at: integration.updated_at })
      .where(eq(platform_integrations.id, integrationId));
    return syntheticToken;
  });
  expect(result).toBe('retirement_failed');
});
