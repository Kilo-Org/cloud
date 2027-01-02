import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { WorkerDb } from '@kilocode/db';
import type { AadBoundEnvelope } from '@kilocode/encryption';
import type { ProfileOwner } from './types';
import {
  mergeExplicitProfileConfiguration,
  mergeProfileConfiguration,
  ProfileNotFoundError,
  sessionCollectionQuery,
} from './profile-session-config';

const resolveSessionProfileSelection = vi.hoisted(() => vi.fn());

vi.mock('./profile-service', () => ({ resolveSessionProfileSelection }));

const OWNER: ProfileOwner = { type: 'user', id: 'user-1' };
const PROFILE_ID = '11111111-1111-4111-8111-111111111111';
const DEFAULT_PROFILE_ID = '22222222-2222-4222-8222-222222222222';
const BINDING_PROFILE_ID = '33333333-3333-4333-8333-333333333333';

function environmentVar(key: string, value: string) {
  return {
    key,
    value,
    isSecret: false,
    delivery: 'env',
    allowedHosts: null,
    locations: null,
  };
}

function selection(
  partial: {
    explicitProfileId?: string | null;
    repoBindingProfileId?: string | null;
    defaultProfileId?: string | null;
  } = {}
) {
  resolveSessionProfileSelection.mockResolvedValue({
    explicitProfileId: null,
    repoBindingProfileId: null,
    defaultProfileId: null,
    ...partial,
  });
}

type SeedProfile = {
  vars?: unknown[];
  commands?: string[];
  mcpServers?: unknown[];
  skills?: unknown[];
  agents?: unknown[];
  kiloCommands?: unknown[];
  instructions?: unknown[];
};

/**
 * A WorkerDb whose only statement is the batched session collection read. It
 * returns one row per populated profile/category, like the UNION ALL query,
 * and exposes the call count so tests can assert structural work.
 */
function fakeDb(profiles: Record<string, SeedProfile> = {}) {
  const rows: Array<{ profile_id: string; kind: string; items: unknown[] }> = [];
  for (const [profileId, data] of Object.entries(profiles)) {
    if (data.vars?.length) rows.push({ profile_id: profileId, kind: 'vars', items: data.vars });
    if (data.commands?.length) {
      rows.push({
        profile_id: profileId,
        kind: 'commands',
        items: data.commands.map(command => ({ command })),
      });
    }
    if (data.mcpServers?.length) {
      rows.push({ profile_id: profileId, kind: 'mcpServers', items: data.mcpServers });
    }
    if (data.skills?.length) {
      rows.push({ profile_id: profileId, kind: 'skills', items: data.skills });
    }
    if (data.agents?.length) {
      rows.push({ profile_id: profileId, kind: 'agents', items: data.agents });
    }
    if (data.kiloCommands?.length) {
      rows.push({ profile_id: profileId, kind: 'kiloCommands', items: data.kiloCommands });
    }
    if (data.instructions?.length) {
      rows.push({ profile_id: profileId, kind: 'instructions', items: data.instructions });
    }
  }

  const execute = vi.fn(async () => ({
    rows,
    fields: [],
    rowCount: rows.length,
    command: 'SELECT',
    oid: 0,
  }));
  const transaction = vi.fn(async (callback: (tx: { execute: typeof execute }) => unknown) =>
    callback({ execute })
  );
  return { db: { transaction } as unknown as WorkerDb, execute, transaction };
}

beforeEach(() => {
  resolveSessionProfileSelection.mockReset();
  resolveSessionProfileSelection.mockImplementation(
    async (_db: unknown, args: { profileId?: string }) => ({
      explicitProfileId: args.profileId ?? null,
      repoBindingProfileId: null,
      defaultProfileId: null,
    })
  );
});

describe('explicit-profile-only resolution', () => {
  it('loads collections for a non-canonical explicit UUID within the transaction bound', async () => {
    const canonicalProfileId = PROFILE_ID.toLowerCase();
    const uppercaseProfileId = PROFILE_ID.toUpperCase();
    selection({ explicitProfileId: canonicalProfileId });
    const { db, execute, transaction } = fakeDb({
      [canonicalProfileId]: { vars: [environmentVar('CANONICAL_VAR', 'canonical')] },
    });

    const merged = await mergeExplicitProfileConfiguration(db, {
      profileId: uppercaseProfileId,
      owner: OWNER,
    });

    expect(merged.resolvedProfileId).toBe(canonicalProfileId);
    expect(merged.envVars).toEqual({ CANONICAL_VAR: 'canonical' });
    expect(resolveSessionProfileSelection).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ profileId: uppercaseProfileId })
    );
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('resolves no profile when the caller names none, even with a binding and a default', async () => {
    const { db, execute, transaction } = fakeDb();

    const merged = await mergeExplicitProfileConfiguration(db, {
      owner: OWNER,
      repoFullName: 'o/r',
      platform: 'github',
    });

    expect(merged).toMatchObject({
      envVars: undefined,
      setupCommands: undefined,
      mcpServers: undefined,
      skills: undefined,
      agents: undefined,
    });
    expect(merged.resolvedProfileId).toBeUndefined();
    expect(resolveSessionProfileSelection).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        owner: OWNER,
        includeBinding: false,
        resolveDefault: false,
      })
    );
    expect(execute).not.toHaveBeenCalled();
    expect(transaction).not.toHaveBeenCalled();
  });

  it('uses only the named profile and still skips the binding and the default', async () => {
    const { db, execute, transaction } = fakeDb({
      [PROFILE_ID]: { vars: [environmentVar('EXPLICIT_VAR', 'explicit')] },
    });

    const merged = await mergeExplicitProfileConfiguration(db, {
      profileId: PROFILE_ID,
      owner: OWNER,
      repoFullName: 'o/r',
      platform: 'github',
    });

    expect(merged.resolvedProfileId).toBe(PROFILE_ID);
    expect(merged.envVars).toEqual({ EXPLICIT_VAR: 'explicit' });
    expect(resolveSessionProfileSelection).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        profileId: PROFILE_ID,
        owner: OWNER,
        includeBinding: false,
        resolveDefault: false,
      })
    );
    expect(execute).toHaveBeenCalledTimes(1);
    expect(transaction).toHaveBeenCalledTimes(1);
  });

  it('keeps the environment layer under the explicit profile', async () => {
    const { db, execute } = fakeDb({
      [PROFILE_ID]: { vars: [environmentVar('EXPLICIT_VAR', 'explicit')] },
    });

    const merged = await mergeExplicitProfileConfiguration(db, {
      profileId: PROFILE_ID,
      owner: OWNER,
      environment: {
        envVars: { ENVIRONMENT_VAR: 'environment' },
        setupCommands: ['environment-setup'],
        startCommands: ['environment-start'],
      },
    });

    expect(merged.envVars).toEqual({
      ENVIRONMENT_VAR: 'environment',
      EXPLICIT_VAR: 'explicit',
    });
    expect(merged.setupCommands).toEqual(['environment-setup']);
    expect(merged.startCommands).toEqual(['environment-start']);
    expect(merged.environmentSetupCommandCount).toBe(1);
    expect(execute).toHaveBeenCalledTimes(1);
  });
});

describe('encrypted profile values', () => {
  const kmsEnvelope = {
    scheme: 'gcp-kms-aes-256-gcm',
    version: 1,
    kmsKeyVersionName:
      'projects/kilocode/locations/europe-west3/keyRings/kilo-envelopes/cryptoKeys/cloud-agent-env/cryptoKeyVersions/1',
    wrappedDek: Buffer.alloc(48, 1).toString('base64'),
    iv: Buffer.alloc(12, 2).toString('base64'),
    tag: Buffer.alloc(16, 3).toString('base64'),
    ciphertext: Buffer.from('sealed').toString('base64'),
  };
  const rsaEnvelope: AadBoundEnvelope = {
    encryptedData: 'data',
    encryptedDEK: 'dek',
    algorithm: 'rsa-aes-256-gcm',
    version: 1,
  };

  it('binds each KMS secret to its profile row AAD and keeps legacy RSA secrets unchanged', async () => {
    const { db } = fakeDb({
      [PROFILE_ID]: {
        vars: [
          { ...environmentVar('KMS_SECRET', JSON.stringify(kmsEnvelope)), isSecret: true },
          { ...environmentVar('RSA_SECRET', JSON.stringify(rsaEnvelope)), isSecret: true },
          {
            key: 'NPM_TOKEN',
            value: JSON.stringify({ network: kmsEnvelope }),
            isSecret: true,
            delivery: 'network',
            allowedHosts: ['registry.npmjs.org'],
            locations: ['header'],
          },
        ],
      },
    });

    const merged = await mergeExplicitProfileConfiguration(db, {
      profileId: PROFILE_ID,
      owner: OWNER,
    });

    expect(merged.encryptedSecrets).toEqual({
      KMS_SECRET: { ...kmsEnvelope, aad: `agent-profile-var:v1:${PROFILE_ID}:KMS_SECRET` },
      RSA_SECRET: rsaEnvelope,
    });
    expect(merged.networkSecrets?.NPM_TOKEN).toEqual({
      allowedHosts: ['registry.npmjs.org'],
      locations: ['header'],
      envelope: { ...kmsEnvelope, aad: `agent-profile-network-secret:v1:${PROFILE_ID}:NPM_TOKEN` },
    });
  });

  it('resolves same-key variables by representation precedence within and across layers', async () => {
    const { db } = fakeDb({
      [PROFILE_ID]: {
        vars: [{ ...environmentVar('SHARED', JSON.stringify(rsaEnvelope)), isSecret: true }],
      },
    });

    const merged = await mergeExplicitProfileConfiguration(db, {
      profileId: PROFILE_ID,
      owner: OWNER,
      envVars: { SHARED: 'inline-plain', SAME_LAYER: 'inline-plain' },
      encryptedSecrets: { SAME_LAYER: rsaEnvelope },
    });

    expect(merged.envVars).toEqual({ SHARED: 'inline-plain' });
    expect(merged.encryptedSecrets).toEqual({ SAME_LAYER: rsaEnvelope });
  });

  it('refuses a tampered KMS secret instead of reading it as legacy RSA', async () => {
    const { db } = fakeDb({
      [PROFILE_ID]: {
        vars: [
          {
            ...environmentVar('KMS_SECRET', JSON.stringify({ ...kmsEnvelope, iv: 'AAAA' })),
            isSecret: true,
          },
        ],
      },
    });

    await expect(
      mergeExplicitProfileConfiguration(db, { profileId: PROFILE_ID, owner: OWNER })
    ).rejects.toThrow();
  });
});

describe('profile access verification', () => {
  it('selects a personal profile in organization context with one selection read', async () => {
    const personalProfileId = '44444444-4444-4444-8444-444444444444';
    const orgOwner: ProfileOwner = { type: 'organization', id: 'org-1' };
    selection({ explicitProfileId: personalProfileId });
    const { db, execute, transaction } = fakeDb();

    const merged = await mergeExplicitProfileConfiguration(db, {
      profileId: personalProfileId,
      owner: orgOwner,
      userId: 'user-1',
    });

    expect(merged.resolvedProfileId).toBe(personalProfileId);
    expect(resolveSessionProfileSelection).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        profileId: personalProfileId,
        owner: orgOwner,
        userId: 'user-1',
        includeBinding: false,
        resolveDefault: false,
      })
    );
    expect(execute).toHaveBeenCalledTimes(1);
    expect(transaction).toHaveBeenCalledTimes(1);
  });

  it('rejects a profile owned by a different user in organization context', async () => {
    const otherProfileId = '55555555-5555-4555-8555-555555555555';
    const orgOwner: ProfileOwner = { type: 'organization', id: 'org-1' };
    selection({ explicitProfileId: null });
    const { db, execute, transaction } = fakeDb();

    await expect(
      mergeExplicitProfileConfiguration(db, {
        profileId: otherProfileId,
        owner: orgOwner,
        userId: 'user-1',
      })
    ).rejects.toBeInstanceOf(ProfileNotFoundError);
    expect(execute).not.toHaveBeenCalled();
    expect(transaction).not.toHaveBeenCalled();
  });
});

describe('the Web and session resolution', () => {
  it('still layers the repository binding and the owner default', async () => {
    selection({ repoBindingProfileId: BINDING_PROFILE_ID, defaultProfileId: DEFAULT_PROFILE_ID });
    const { db, execute } = fakeDb({
      [BINDING_PROFILE_ID]: { vars: [environmentVar('BINDING_VAR', 'binding')] },
      [DEFAULT_PROFILE_ID]: { vars: [environmentVar('DEFAULT_VAR', 'default')] },
    });

    const merged = await mergeProfileConfiguration(db, {
      owner: OWNER,
      repoFullName: 'o/r',
      platform: 'github',
    });

    expect(resolveSessionProfileSelection).toHaveBeenCalledTimes(1);
    expect(resolveSessionProfileSelection).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        owner: OWNER,
        repoFullName: 'o/r',
        platform: 'github',
        includeBinding: true,
        resolveDefault: true,
      })
    );
    expect(merged.envVars).toEqual({ BINDING_VAR: 'binding', DEFAULT_VAR: 'default' });
    expect(merged.resolvedProfileId).toBe(DEFAULT_PROFILE_ID);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('does not consult the default when the caller names a profile, but keeps the binding', async () => {
    selection({ explicitProfileId: PROFILE_ID, repoBindingProfileId: BINDING_PROFILE_ID });
    const { db, execute } = fakeDb({
      [BINDING_PROFILE_ID]: { vars: [environmentVar('BINDING_VAR', 'binding')] },
      [PROFILE_ID]: { vars: [environmentVar('EXPLICIT_VAR', 'explicit')] },
    });

    const merged = await mergeProfileConfiguration(db, {
      profileId: PROFILE_ID,
      owner: OWNER,
      repoFullName: 'o/r',
      platform: 'github',
    });

    expect(resolveSessionProfileSelection).toHaveBeenCalledTimes(1);
    expect(resolveSessionProfileSelection).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        profileId: PROFILE_ID,
        owner: OWNER,
        includeBinding: true,
        resolveDefault: false,
      })
    );
    expect(merged.envVars).toEqual({ BINDING_VAR: 'binding', EXPLICIT_VAR: 'explicit' });
    expect(merged.resolvedProfileId).toBe(PROFILE_ID);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('forwards includePersonalDefault false for organization-scoped sessions', async () => {
    selection({ defaultProfileId: DEFAULT_PROFILE_ID });
    const { db } = fakeDb({
      [DEFAULT_PROFILE_ID]: { vars: [environmentVar('DEFAULT_VAR', 'default')] },
    });

    const merged = await mergeProfileConfiguration(db, {
      owner: { type: 'organization', id: 'org-1' },
      userId: 'user-1',
      includePersonalDefault: false,
    });

    expect(resolveSessionProfileSelection).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        owner: { type: 'organization', id: 'org-1' },
        userId: 'user-1',
        includePersonalDefault: false,
        includeBinding: false,
        resolveDefault: true,
      })
    );
    expect(merged.resolvedProfileId).toBe(DEFAULT_PROFILE_ID);
  });

  it('resolves binding and default together for organization context', async () => {
    selection({ repoBindingProfileId: BINDING_PROFILE_ID, defaultProfileId: DEFAULT_PROFILE_ID });
    const { db, execute } = fakeDb({
      [BINDING_PROFILE_ID]: { vars: [environmentVar('BINDING_VAR', 'binding')] },
      [DEFAULT_PROFILE_ID]: { vars: [environmentVar('DEFAULT_VAR', 'default')] },
    });

    const merged = await mergeProfileConfiguration(db, {
      owner: { type: 'organization', id: 'org-1' },
      userId: 'user-1',
      repoFullName: 'o/r',
      platform: 'github',
    });

    expect(resolveSessionProfileSelection).toHaveBeenCalledTimes(1);
    expect(merged.envVars).toEqual({ BINDING_VAR: 'binding', DEFAULT_VAR: 'default' });
    expect(merged.resolvedProfileId).toBe(DEFAULT_PROFILE_ID);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('skips collection reads when no profile resolves', async () => {
    selection({ repoBindingProfileId: null, defaultProfileId: null });
    const { db, execute } = fakeDb();

    const merged = await mergeProfileConfiguration(db, { owner: OWNER });

    expect(merged.envVars).toBeUndefined();
    expect(resolveSessionProfileSelection).toHaveBeenCalledTimes(1);
    expect(execute).not.toHaveBeenCalled();
  });

  it('loads both resolved layers and every collection in one statement', async () => {
    selection({ explicitProfileId: PROFILE_ID, repoBindingProfileId: BINDING_PROFILE_ID });
    const { db, execute } = fakeDb({
      [BINDING_PROFILE_ID]: {
        vars: [environmentVar('SHARED', 'base'), environmentVar('BASE_ONLY', 'base-value')],
        commands: ['base-command'],
        mcpServers: [
          {
            id: 'mcp-base',
            name: 'base-server',
            type: 'local',
            enabled: true,
            timeout: null,
            config: { command: ['base-mcp'], environment: { PLAIN: 'base' } },
          },
        ],
        skills: [
          {
            name: 'base-skill',
            sourceType: 'custom',
            sourceUrl: null,
            rawMarkdown: 'base skill',
            files: {},
          },
        ],
        agents: [
          { slug: 'build', name: 'Reserved', config: { prompt: 'reserved' } },
          { slug: 'base-agent', name: 'Base', config: { prompt: 'base' } },
        ],
        kiloCommands: [
          {
            name: 'shared-command',
            description: null,
            template: 'base-template',
            agent: null,
            model: null,
            subtask: false,
          },
        ],
        instructions: [{ name: 'base-instruction', content: 'base content' }],
      },
      [PROFILE_ID]: {
        vars: [
          environmentVar('SHARED', 'override'),
          environmentVar('OVERRIDE_ONLY', 'override-value'),
        ],
        commands: ['override-command'],
        skills: [
          {
            name: 'override-skill',
            sourceType: 'custom',
            sourceUrl: null,
            rawMarkdown: 'override skill',
            files: {},
          },
        ],
        agents: [{ slug: 'override-agent', name: 'Override', config: { prompt: 'override' } }],
        kiloCommands: [
          {
            name: 'shared-command',
            description: null,
            template: 'override-template',
            agent: 'reviewer',
            model: null,
            subtask: true,
          },
          {
            name: 'override-command',
            description: 'desc',
            template: 'override-only-template',
            agent: null,
            model: null,
            subtask: false,
          },
        ],
        instructions: [{ name: 'override-instruction', content: 'override content' }],
      },
    });

    const merged = await mergeProfileConfiguration(db, {
      profileId: PROFILE_ID,
      owner: OWNER,
      repoFullName: 'o/r',
      platform: 'github',
    });

    expect(merged.envVars).toEqual({
      SHARED: 'override',
      BASE_ONLY: 'base-value',
      OVERRIDE_ONLY: 'override-value',
    });
    expect(merged.setupCommands).toEqual(['base-command', 'override-command']);
    expect(merged.mcpServers?.map(server => server.name)).toEqual(['base-server']);
    expect(merged.skills?.map(skill => skill.name).sort()).toEqual([
      'base-skill',
      'override-skill',
    ]);
    expect(merged.agents?.map(agent => agent.slug).sort()).toEqual([
      'base-agent',
      'override-agent',
    ]);
    expect(merged.skippedAgentSlugs).toEqual(['build']);
    expect(merged.kiloCommands?.find(command => command.name === 'shared-command')).toMatchObject({
      template: 'override-template',
      agent: 'reviewer',
      subtask: true,
    });
    expect(merged.kiloCommands?.map(command => command.name).sort()).toEqual([
      'override-command',
      'shared-command',
    ]);
    expect(merged.instructions?.map(instruction => instruction.name).sort()).toEqual([
      'base-instruction',
      'override-instruction',
    ]);
    expect(merged.resolvedProfileId).toBe(PROFILE_ID);
    expect(execute).toHaveBeenCalledTimes(1);
  });
});

describe('batched session collection query', () => {
  const compiled = new PgDialect().sqlToQuery(sessionCollectionQuery([PROFILE_ID]));

  it('uses the shared projections, enabled filters, and sort orders', () => {
    const sqlText = compiled.sql;
    for (const fragment of [
      `jsonb_build_object('key', "agent_environment_profile_vars"."key"`,
      `'isSecret', "agent_environment_profile_vars"."is_secret"`,
      `'locations', "agent_environment_profile_vars"."injection_locations"`,
      `jsonb_build_object('command', "agent_environment_profile_commands"."command")`,
      `'config', "agent_environment_profile_mcp_servers"."config"`,
      `'sourceType', "agent_environment_profile_skills"."source_type"`,
      `'rawMarkdown', "agent_environment_profile_skills"."raw_markdown"`,
      `'slug', "agent_environment_profile_agents"."slug"`,
      `'subtask', "agent_environment_profile_kilo_commands"."subtask"`,
      `jsonb_build_object('name', "agent_environment_profile_instructions"."name", 'content', "agent_environment_profile_instructions"."content")`,
      `order by "agent_environment_profile_commands"."sequence" asc`,
      `order by "agent_environment_profile_skills"."name" asc`,
      `order by "agent_environment_profile_agents"."slug" asc`,
      `order by "agent_environment_profile_kilo_commands"."sort_order" asc, "agent_environment_profile_kilo_commands"."name" asc`,
      `order by "agent_environment_profile_instructions"."name" asc`,
    ]) {
      expect(sqlText).toContain(fragment);
    }
    expect(compiled.params.filter(value => value === PROFILE_ID)).toHaveLength(7);
    expect(compiled.params.filter(value => value === true)).toHaveLength(3);
    expect(sqlText.match(/ union all /g)).toHaveLength(6);
  });
});
