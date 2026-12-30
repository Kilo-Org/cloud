import { beforeEach, describe, expect, test } from '@jest/globals';
import { cleanupDbForTest } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import type { User } from '@kilocode/db/schema';
import { agentProfilesRouter } from './agent-profiles-router';

type CallableCaller = Record<string, (input: unknown) => Promise<unknown>>;

type ProcedureCase = {
  name: string;
  input: (ids: { profileId: string; id: string }) => Record<string, unknown>;
};

const profileId = '11111111-1111-4111-8111-111111111111';

const cases: ProcedureCase[] = [
  { name: 'list', input: () => ({}) },
  { name: 'listMetadata', input: () => ({}) },
  { name: 'get', input: () => ({ profileId }) },
  { name: 'overview', input: () => ({ profileId }) },
  { name: 'agents', input: () => ({ profileId }) },
  { name: 'effectiveDefaultAgents', input: () => ({}) },
  { name: 'vars', input: () => ({ profileId }) },
  { name: 'commands', input: () => ({ profileId }) },
  { name: 'mcpServers', input: () => ({ profileId }) },
  { name: 'skills', input: () => ({ profileId }) },
  { name: 'kiloCommands', input: () => ({ profileId }) },
  { name: 'instructions', input: () => ({ profileId }) },
  { name: 'instructionsMetadata', input: () => ({ profileId }) },
  { name: 'instruction', input: ({ id }) => ({ profileId, instructionId: id }) },
  { name: 'listRepoBindings', input: () => ({}) },
  { name: 'previewConfigImport', input: () => ({ profileId, archive: 'not-a-zip' }) },
  { name: 'create', input: () => ({ name: 'Scoped profile' }) },
  { name: 'update', input: () => ({ profileId, name: 'Renamed' }) },
  { name: 'delete', input: () => ({ profileId }) },
  { name: 'setAsDefault', input: () => ({ profileId }) },
  { name: 'clearDefault', input: () => ({ profileId }) },
  { name: 'setVar', input: () => ({ profileId, key: 'KEY', value: 'value', isSecret: false }) },
  {
    name: 'setVars',
    input: () => ({ profileId, vars: [{ key: 'KEY', value: 'value', isSecret: false }] }),
  },
  { name: 'deleteVar', input: () => ({ profileId, key: 'KEY' }) },
  { name: 'setCommands', input: () => ({ profileId, commands: [] }) },
  {
    name: 'bindToRepo',
    input: () => ({ profileId, repoFullName: 'owner/repo', platform: 'github' }),
  },
  { name: 'unbindRepo', input: () => ({ repoFullName: 'owner/repo', platform: 'github' }) },
  {
    name: 'createMcp',
    input: () => ({
      profileId,
      server: { type: 'local', name: 'mcp', config: { command: ['node'] } },
    }),
  },
  {
    name: 'updateMcp',
    input: ({ id }) => ({
      profileId,
      mcpServerId: id,
      server: { type: 'local', name: 'mcp', config: { command: ['node'] } },
    }),
  },
  { name: 'deleteMcp', input: ({ id }) => ({ profileId, mcpServerId: id }) },
  { name: 'setMcpEnabled', input: ({ id }) => ({ profileId, mcpServerId: id, enabled: true }) },
  {
    name: 'createCustomSkill',
    input: () => ({ profileId, name: 'skill', rawMarkdown: '# skill' }),
  },
  {
    name: 'createSkillsShSkill',
    input: () => ({ profileId, source: 'owner/repo@skill' }),
  },
  { name: 'updateSkill', input: ({ id }) => ({ profileId, skillId: id, name: 'skill' }) },
  { name: 'deleteSkill', input: ({ id }) => ({ profileId, skillId: id }) },
  { name: 'setSkillEnabled', input: ({ id }) => ({ profileId, skillId: id, enabled: true }) },
  {
    name: 'createAgent',
    input: () => ({ profileId, slug: 'reviewer', name: 'Reviewer', config: {} }),
  },
  {
    name: 'updateAgent',
    input: ({ id }) => ({ profileId, agentId: id, slug: 'reviewer' }),
  },
  { name: 'deleteAgent', input: ({ id }) => ({ profileId, agentId: id }) },
  {
    name: 'createKiloCommand',
    input: () => ({ profileId, name: 'deploy', template: 'do it' }),
  },
  {
    name: 'updateKiloCommand',
    input: ({ id }) => ({ profileId, commandId: id, name: 'deploy' }),
  },
  { name: 'deleteKiloCommand', input: ({ id }) => ({ profileId, commandId: id }) },
  {
    name: 'setKiloCommandEnabled',
    input: ({ id }) => ({ profileId, commandId: id, enabled: true }),
  },
  { name: 'reorderKiloCommands', input: ({ id }) => ({ profileId, orderedIds: [id] }) },
  {
    name: 'createInstruction',
    input: () => ({ profileId, name: 'rules', content: 'content' }),
  },
  {
    name: 'updateInstruction',
    input: ({ id }) => ({ profileId, instructionId: id, name: 'rules' }),
  },
  { name: 'deleteInstruction', input: ({ id }) => ({ profileId, instructionId: id }) },
  {
    name: 'setInstructionEnabled',
    input: ({ id }) => ({ profileId, instructionId: id, enabled: true }),
  },
  {
    name: 'applyConfigImport',
    input: () => ({
      profileId,
      archive: 'not-a-zip',
      selection: { agents: [], commands: [], skills: [], instructions: [] },
    }),
  },
];

type CredentialScope = {
  signedOrganizationId?: string;
  utsSignedOrganizationId?: string;
  utsPersonalScopeOnly?: true;
};

function callerFor(user: User, scope: CredentialScope): CallableCaller {
  return agentProfilesRouter.createCaller({ user, ...scope }) as unknown as CallableCaller;
}

beforeEach(cleanupDbForTest);

describe('agentProfilesRouter signed organization scope', () => {
  test('covers every optional-organizationId procedure', () => {
    const expected = [
      ...cases.map(entry => entry.name),
      'listCombined',
      'listCombinedMetadata',
    ].sort();
    expect(Object.keys(agentProfilesRouter._def.procedures).sort()).toEqual(expected);
  });

  test('refuses personal namespace access for organization-scoped credentials', async () => {
    const user = await insertTestUser();
    const organization = await createTestOrganization('Signed scope org', user.id, 0);
    const otherOrganization = await createTestOrganization('Other signed scope org', user.id, 0);
    const ids = { profileId, id: profileId };

    for (const entry of cases) {
      const baseInput = entry.input(ids);

      for (const scope of [
        { signedOrganizationId: organization.id },
        { utsSignedOrganizationId: organization.id },
      ]) {
        const caller = callerFor(user, scope);
        await expect(caller[entry.name](baseInput)).rejects.toMatchObject({
          code: 'FORBIDDEN',
        });
      }

      await expect(
        callerFor(user, { signedOrganizationId: organization.id })[entry.name]({
          ...baseInput,
          organizationId: otherOrganization.id,
        })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });

      await expect(
        callerFor(user, { utsPersonalScopeOnly: true })[entry.name]({
          ...baseInput,
          organizationId: organization.id,
        })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    }
  });

  test('effectiveDefaultAgents prefers the personal default except for delegated credentials', async () => {
    const user = await insertTestUser();
    const organization = await createTestOrganization('Effective default org', user.id, 0);
    const personalCaller = callerFor(user, {});
    const personalProfile = (await personalCaller.create({
      name: 'Personal default',
      setAsDefault: true,
    })) as { id: string };
    await personalCaller.createAgent({
      profileId: personalProfile.id,
      slug: 'personal-role',
      name: 'Personal role',
      config: {},
    });

    const signedCaller = callerFor(user, { signedOrganizationId: organization.id });
    const organizationProfile = (await signedCaller.create({
      name: 'Organization default',
      organizationId: organization.id,
      setAsDefault: true,
    })) as { id: string };
    await signedCaller.createAgent({
      profileId: organizationProfile.id,
      organizationId: organization.id,
      slug: 'organization-role',
      name: 'Organization role',
      config: {},
    });

    const unscopedCaller = callerFor(user, {});
    await expect(
      unscopedCaller.effectiveDefaultAgents({ organizationId: organization.id })
    ).resolves.toEqual([expect.objectContaining({ slug: 'personal-role', name: 'Personal role' })]);
    await expect(
      signedCaller.effectiveDefaultAgents({ organizationId: organization.id })
    ).resolves.toEqual([
      expect.objectContaining({ slug: 'organization-role', name: 'Organization role' }),
    ]);
  });

  test('allows unscoped personal access and matching signed organization access', async () => {
    const user = await insertTestUser();
    const organization = await createTestOrganization('Matching scope org', user.id, 0);

    const personalCaller = callerFor(user, {});
    const personalProfile = (await personalCaller.create({ name: 'Personal profile' })) as {
      id: string;
    };
    await expect(personalCaller.list({})).resolves.toEqual([
      expect.objectContaining({ id: personalProfile.id }),
    ]);

    const personalOnlyCaller = callerFor(user, { utsPersonalScopeOnly: true });
    await expect(personalOnlyCaller.get({ profileId: personalProfile.id })).resolves.toMatchObject({
      id: personalProfile.id,
    });

    const signedCaller = callerFor(user, { signedOrganizationId: organization.id });
    const orgProfile = (await signedCaller.create({
      name: 'Org profile',
      organizationId: organization.id,
    })) as { id: string };
    await expect(
      signedCaller.get({ profileId: orgProfile.id, organizationId: organization.id })
    ).resolves.toMatchObject({ id: orgProfile.id });
  });
});
