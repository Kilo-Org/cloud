import { describe, expect, test } from 'vitest';
import {
  ENVIRONMENT_LIMITS,
  ENVIRONMENT_SETUP_LIMITS,
  MAX_PROFILE_COMMANDS,
  MAX_PROFILE_VARS,
  environmentRepositoryEntrySchema,
  environmentResponseSchema,
  environmentSecretChangesSchema,
  environmentSecretsSchema,
  environmentPlainVarsSchema,
  environmentRequiredHostsSchema,
  profileResponseSchema,
  updateEnvironmentBodySchema,
  createEnvironmentBodySchema,
  createProfileBodySchema,
  environmentRepositorySelectionSchema,
  environmentRepositorySelectionListSchema,
  environmentRepositoryFilterSchema,
} from '../index';
import * as canonical from './config-schemas';

const ID = '00000000-0000-4000-8000-000000000001';
const TIMESTAMP = '2026-01-01T00:00:00.000Z';

function plainVars(count: number): Record<string, string> {
  return Object.fromEntries(Array.from({ length: count }, (_, index) => [`VAR_${index}`, 'value']));
}

function secrets(count: number): Record<string, string> {
  return Object.fromEntries(
    Array.from({ length: count }, (_, index) => [`SECRET_${index}`, 'value'])
  );
}

function secretChanges(count: number): Array<{ key: string; value: string }> {
  return Array.from({ length: count }, (_, index) => ({
    key: `SECRET_${index}`,
    value: 'value',
  }));
}

function hosts(count: number): string[] {
  return Array.from({ length: count }, (_, index) => `h${index}.example.com`);
}

function commands(count: number): string[] {
  return Array.from({ length: count }, (_, index) => `echo ${index}`);
}

describe('canonical configuration schemas', () => {
  test('are re-exported unchanged from the package entrypoint', () => {
    expect(canonical.environmentSecretsSchema).toBe(environmentSecretsSchema);
    expect(canonical.environmentPlainVarsSchema).toBe(environmentPlainVarsSchema);
    expect(canonical.environmentRequiredHostsSchema).toBe(environmentRequiredHostsSchema);
    expect(canonical.environmentSecretChangesSchema).toBe(environmentSecretChangesSchema);
    expect(canonical.createEnvironmentBodySchema).toBe(createEnvironmentBodySchema);
    expect(canonical.updateEnvironmentBodySchema).toBe(updateEnvironmentBodySchema);
    expect(canonical.createProfileBodySchema).toBe(createProfileBodySchema);
  });
});

describe('environment input contracts', () => {
  test('cap plaintext variables and secret maps at the variable cap', () => {
    expect(
      environmentPlainVarsSchema.safeParse(plainVars(ENVIRONMENT_LIMITS.MAX_VARS)).success
    ).toBe(true);
    expect(
      environmentPlainVarsSchema.safeParse(plainVars(ENVIRONMENT_LIMITS.MAX_VARS + 1)).success
    ).toBe(false);
    expect(environmentSecretsSchema.safeParse(secrets(ENVIRONMENT_LIMITS.MAX_VARS)).success).toBe(
      true
    );
    expect(
      environmentSecretsSchema.safeParse(secrets(ENVIRONMENT_LIMITS.MAX_VARS + 1)).success
    ).toBe(false);
  });

  test('bound a secret change list at one whole replacement', () => {
    expect(
      environmentSecretChangesSchema.safeParse(secretChanges(2 * ENVIRONMENT_LIMITS.MAX_VARS))
        .success
    ).toBe(true);
    expect(
      environmentSecretChangesSchema.safeParse(secretChanges(2 * ENVIRONMENT_LIMITS.MAX_VARS + 1))
        .success
    ).toBe(false);
  });

  test('cap required hosts at the shared required-host limit', () => {
    expect(
      environmentRequiredHostsSchema.safeParse(hosts(ENVIRONMENT_SETUP_LIMITS.MAX_REQUIRED_HOSTS))
        .success
    ).toBe(true);
    expect(
      environmentRequiredHostsSchema.safeParse(
        hosts(ENVIRONMENT_SETUP_LIMITS.MAX_REQUIRED_HOSTS + 1)
      ).success
    ).toBe(false);
    expect(
      updateEnvironmentBodySchema.safeParse({
        requiredHosts: hosts(ENVIRONMENT_SETUP_LIMITS.MAX_REQUIRED_HOSTS + 1),
      }).success
    ).toBe(false);
  });

  test('enforce environment key and value caps and command count', () => {
    expect(environmentPlainVarsSchema.safeParse({ 'bad-key': 'value' }).success).toBe(false);
    expect(
      environmentPlainVarsSchema.safeParse({
        KEY: 'x'.repeat(ENVIRONMENT_LIMITS.MAX_PLAINTEXT_VALUE_LENGTH + 1),
      }).success
    ).toBe(false);
    expect(
      environmentSecretsSchema.safeParse({
        KEY: 'x'.repeat(ENVIRONMENT_LIMITS.MAX_SECRET_VALUE_LENGTH + 1),
      }).success
    ).toBe(false);
    expect(
      updateEnvironmentBodySchema.safeParse({
        commands: commands(ENVIRONMENT_LIMITS.MAX_COMMANDS),
      }).success
    ).toBe(true);
    expect(
      updateEnvironmentBodySchema.safeParse({
        commands: commands(ENVIRONMENT_LIMITS.MAX_COMMANDS + 1),
      }).success
    ).toBe(false);
  });

  test('preserve repository selection shapes across platforms', () => {
    const github = { platform: 'github' as const, fullName: 'acme/widgets' };
    const gitlab = { platform: 'gitlab' as const, projectPath: 'group/project' };
    const bitbucket = {
      platform: 'bitbucket' as const,
      fullName: 'team/repo',
      workspaceUuid: ID,
      repositoryUuid: '00000000-0000-4000-8000-000000000002',
    };
    for (const selection of [github, gitlab, bitbucket]) {
      expect(environmentRepositorySelectionSchema.safeParse(selection).success).toBe(true);
    }
    expect(environmentRepositorySelectionListSchema.safeParse([]).success).toBe(false);
    expect(environmentRepositorySelectionListSchema.safeParse([github]).success).toBe(true);
    const repositories = (count: number) =>
      Array.from({ length: count }, (_, index) => ({
        platform: 'github' as const,
        fullName: `acme/repo-${index}`,
      }));
    expect(
      environmentRepositorySelectionListSchema.safeParse(
        repositories(ENVIRONMENT_LIMITS.MAX_REPOSITORIES)
      ).success
    ).toBe(true);
    expect(
      environmentRepositorySelectionListSchema.safeParse(
        repositories(ENVIRONMENT_LIMITS.MAX_REPOSITORIES + 1)
      ).success
    ).toBe(false);
  });

  test('accept repository filters with optional Bitbucket fullName bounds', () => {
    const github = { platform: 'github' as const, fullName: 'acme/widgets' };
    const gitlab = { platform: 'gitlab' as const, projectPath: 'group/project' };
    const bitbucketWithoutName = {
      platform: 'bitbucket' as const,
      workspaceUuid: ID,
      repositoryUuid: '00000000-0000-4000-8000-000000000002',
    };
    const bitbucketWithName = { ...bitbucketWithoutName, fullName: 'team/repo' };

    for (const filter of [github, gitlab, bitbucketWithoutName]) {
      expect(environmentRepositoryFilterSchema.safeParse(filter).success).toBe(true);
    }
    expect(environmentRepositoryFilterSchema.parse(bitbucketWithName)).toEqual(bitbucketWithName);
    expect(
      environmentRepositoryFilterSchema.safeParse({ ...bitbucketWithName, fullName: '' }).success
    ).toBe(false);
    expect(
      environmentRepositoryFilterSchema.safeParse({
        ...bitbucketWithName,
        fullName: 'x'.repeat(501),
      }).success
    ).toBe(false);
  });

  test('keep environment request egress policy strict for auditing', () => {
    expect(createEnvironmentBodySchema.safeParse({ name: 'prod' }).success).toBe(true);
    expect(createEnvironmentBodySchema.safeParse({ name: 'prod', egressAudit: true }).success).toBe(
      false
    );
    expect(
      createEnvironmentBodySchema.safeParse({
        name: 'prod',
        egressAllowlist: ['api.example.com'],
      }).success
    ).toBe(false);
  });
});

describe('environment response contracts', () => {
  const common = {
    id: ID,
    name: 'prod',
    createdAt: TIMESTAMP,
    updatedAt: TIMESTAMP,
    plainVars: [],
    commands: [],
    startCommands: [],
    secretKeys: [],
    configurationRevision: 1,
    sandboxAllocation: null,
    egressMode: null,
    egressAllowlist: null,
    egressRequiredHosts: [],
    isDraft: false,
  };

  test('accept the V1 identity and the V2 repository list', () => {
    const v1 = {
      ...common,
      platform: 'github' as const,
      repoFullName: 'acme/widgets',
      gitlabCloneUrl: null,
      bitbucketWorkspaceUuid: null,
      bitbucketRepositoryUuid: null,
    };
    const v2 = {
      ...common,
      repositories: [{ platform: 'github' as const, repoFullName: 'acme/widgets' }],
    };
    expect(environmentResponseSchema.safeParse(v1).success).toBe(true);
    const parsed = environmentResponseSchema.safeParse(v2);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.repositories).toEqual([
        environmentRepositoryEntrySchema.parse({
          platform: 'github',
          repoFullName: 'acme/widgets',
        }),
      ]);
    }
    expect(
      environmentResponseSchema.safeParse({ ...v1, repositories: v2.repositories }).success
    ).toBe(false);
  });
});

describe('profile input contracts', () => {
  test('cap profile variables and setup commands', () => {
    const vars = Array.from({ length: MAX_PROFILE_VARS }, (_, index) => ({
      key: `VAR_${index}`,
      value: 'value',
      isSecret: false,
    }));
    expect(createProfileBodySchema.safeParse({ name: 'default', vars }).success).toBe(true);
    expect(
      createProfileBodySchema.safeParse({
        name: 'default',
        vars: [...vars, { key: 'OVER', value: 'value', isSecret: false }],
      }).success
    ).toBe(false);

    const atCap = commands(MAX_PROFILE_COMMANDS);
    expect(createProfileBodySchema.safeParse({ name: 'default', commands: atCap }).success).toBe(
      true
    );
    expect(
      createProfileBodySchema.safeParse({
        name: 'default',
        commands: [...atCap, '   '],
      }).success
    ).toBe(true);
    expect(
      createProfileBodySchema.safeParse({
        name: 'default',
        commands: [...atCap, '   ', '\t', ''],
      }).success
    ).toBe(true);
    expect(
      createProfileBodySchema.safeParse({
        name: 'default',
        commands: Array.from({ length: MAX_PROFILE_COMMANDS + 1 }, () => ''),
      }).success
    ).toBe(false);
    expect(
      createProfileBodySchema.safeParse({
        name: 'default',
        commands: [...atCap, 'echo over'],
      }).success
    ).toBe(false);
    expect(
      createProfileBodySchema.safeParse({
        name: 'default',
        commands: [`x`.repeat(501)],
      }).success
    ).toBe(false);
  });

  test('enforce canonical environment key and secret value length limits on profile vars', () => {
    const atKeyLimit = 'K'.repeat(ENVIRONMENT_LIMITS.MAX_KEY_LENGTH);
    const atValueLimit = 'v'.repeat(ENVIRONMENT_LIMITS.MAX_SECRET_VALUE_LENGTH);
    expect(
      createProfileBodySchema.safeParse({
        name: 'default',
        vars: [{ key: atKeyLimit, value: atValueLimit, isSecret: true }],
      }).success
    ).toBe(true);
    expect(
      createProfileBodySchema.safeParse({
        name: 'default',
        vars: [{ key: `${atKeyLimit}K`, value: 'value', isSecret: false }],
      }).success
    ).toBe(false);
    expect(
      createProfileBodySchema.safeParse({
        name: 'default',
        vars: [{ key: 'KEY', value: `${atValueLimit}v`, isSecret: false }],
      }).success
    ).toBe(false);
  });

  test('validate profile agent config through the canonical agent contract', () => {
    const profileWithAgentConfig = (config: Record<string, unknown>) => ({
      id: ID,
      name: 'default',
      description: null,
      isDefault: false,
      createdAt: TIMESTAMP,
      updatedAt: TIMESTAMP,
      lastUsedAt: null,
      vars: [],
      commands: [],
      mcpServers: [],
      skills: [],
      agents: [
        {
          id: ID,
          slug: 'planner',
          name: 'Planner',
          config,
          createdAt: TIMESTAMP,
          updatedAt: TIMESTAMP,
        },
      ],
      kiloCommands: [],
      instructions: [],
    });
    expect(
      profileResponseSchema.safeParse(profileWithAgentConfig({ variant: 'fast' })).success
    ).toBe(false);
    expect(
      profileResponseSchema.safeParse(
        profileWithAgentConfig({ model: 'test/model', variant: 'fast' })
      ).success
    ).toBe(true);
  });
});
