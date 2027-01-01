import { describe, expect, it, vi } from 'vitest';
import type { WorkerDb } from '@kilocode/db';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { ProfileOwner } from './types';
import type { VarForSession } from './profile-vars-service';
import {
  mergeExplicitProfileConfiguration,
  mergeProfileConfiguration,
  ProfileNotFoundError,
} from './profile-session-config';

const OWNER: ProfileOwner = { type: 'user', id: 'user-1' };
const ORG_OWNER: ProfileOwner = { type: 'organization', id: 'org-1' };
const PROFILE_ID = '11111111-1111-4111-8111-111111111111';
const DEFAULT_PROFILE_ID = '22222222-2222-4222-8222-222222222222';
const BINDING_PROFILE_ID = '33333333-3333-4333-8333-333333333333';

function environmentVar(key: string, value: string): VarForSession {
  return {
    key,
    value,
    isSecret: false,
    delivery: 'env',
    allowedHosts: null,
    locations: null,
  };
}

type ResolutionRow = {
  bindingProfileId?: string | null;
  explicitAccessible?: boolean;
  effectiveDefaultProfileId?: string | null;
};

type CollectionData = {
  vars?: ReturnType<typeof environmentVar>[];
  commands?: string[];
  mcpServers?: Array<Record<string, unknown>>;
  skills?: Array<Record<string, unknown>>;
  agents?: Array<Record<string, unknown>>;
  kiloCommands?: Array<Record<string, unknown>>;
  instructions?: Array<Record<string, unknown>>;
};

const DIALECT = new PgDialect();

/**
 * Stands in for PostgreSQL: resolution queries return the configured row, and
 * the single collection query returns seeded rows for the requested ids. Every
 * execute call is recorded so tests can assert bounded statement counts.
 */
function fakeDb(
  options: {
    resolution?: ResolutionRow | ((renderedSql: string) => ResolutionRow);
    collections?: Record<string, CollectionData>;
  } = {}
) {
  const statements: string[] = [];
  const collectionBatches: string[][] = [];
  const resolutionStatements: string[] = [];
  const execute = vi.fn(async (query: SQL) => {
    const rendered = DIALECT.sqlToQuery(query);
    statements.push(rendered.sql);
    if (rendered.sql.includes('WITH requested')) {
      const ids = rendered.params[0] as string[];
      collectionBatches.push(ids);
      return {
        rows: ids.map(profileId => {
          const data = options.collections?.[profileId] ?? {};
          return {
            profileId,
            vars: data.vars ?? [],
            commands: data.commands ?? [],
            mcpServers: data.mcpServers ?? [],
            skills: data.skills ?? [],
            agents: data.agents ?? [],
            kiloCommands: data.kiloCommands ?? [],
            instructions: data.instructions ?? [],
          };
        }),
      };
    }
    resolutionStatements.push(rendered.sql);
    const resolution =
      typeof options.resolution === 'function'
        ? options.resolution(rendered.sql)
        : options.resolution;
    return {
      rows: [
        {
          bindingProfileId: null,
          explicitAccessible: true,
          effectiveDefaultProfileId: null,
          ...resolution,
        },
      ],
    };
  });
  return {
    db: { execute } as unknown as WorkerDb,
    execute,
    statements,
    collectionBatches,
    resolutionStatements,
  };
}

describe('explicit-profile-only resolution', () => {
  it('resolves no profile when the caller names none, even with a binding and a default', async () => {
    const fake = fakeDb();

    const merged = await mergeExplicitProfileConfiguration(fake.db, {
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
    expect(fake.execute).not.toHaveBeenCalled();
  });

  it('uses only the named profile and still skips the binding and the default', async () => {
    const fake = fakeDb({
      resolution: { bindingProfileId: null, explicitAccessible: true },
      collections: {
        [PROFILE_ID]: { vars: [environmentVar('EXPLICIT_VAR', 'explicit')] },
      },
    });

    const merged = await mergeExplicitProfileConfiguration(fake.db, {
      profileId: PROFILE_ID,
      owner: OWNER,
      repoFullName: 'o/r',
      platform: 'github',
    });

    expect(merged.resolvedProfileId).toBe(PROFILE_ID);
    expect(merged.envVars).toEqual({ EXPLICIT_VAR: 'explicit' });
    expect(fake.resolutionStatements).toHaveLength(1);
    expect(fake.collectionBatches).toEqual([[PROFILE_ID]]);
    expect(fake.statements).toHaveLength(2);
  });

  it('keeps the environment layer under the explicit profile', async () => {
    const fake = fakeDb({
      resolution: { explicitAccessible: true },
      collections: {
        [PROFILE_ID]: { vars: [environmentVar('EXPLICIT_VAR', 'explicit')] },
      },
    });

    const merged = await mergeExplicitProfileConfiguration(fake.db, {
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
  const rsaEnvelope = {
    encryptedData: 'data',
    encryptedDEK: 'dek',
    algorithm: 'rsa-aes-256-gcm',
    version: 1,
  };

  it('binds each KMS secret to its profile row AAD and keeps legacy RSA secrets unchanged', async () => {
    const fake = fakeDb({
      resolution: { explicitAccessible: true },
      collections: {
        [PROFILE_ID]: {
          vars: [
            {
              ...environmentVar('KMS_SECRET', JSON.stringify(kmsEnvelope)),
              isSecret: true,
            },
            {
              ...environmentVar('RSA_SECRET', JSON.stringify(rsaEnvelope)),
              isSecret: true,
            },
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
      },
    });

    const merged = await mergeExplicitProfileConfiguration(fake.db, {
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

  it('refuses a tampered KMS secret instead of reading it as legacy RSA', async () => {
    const fake = fakeDb({
      resolution: { explicitAccessible: true },
      collections: {
        [PROFILE_ID]: {
          vars: [
            {
              ...environmentVar('KMS_SECRET', JSON.stringify({ ...kmsEnvelope, iv: 'AAAA' })),
              isSecret: true,
            },
          ],
        },
      },
    });

    await expect(
      mergeExplicitProfileConfiguration(fake.db, { profileId: PROFILE_ID, owner: OWNER })
    ).rejects.toThrow();
  });
});

describe('profile access verification', () => {
  it('rejects an inaccessible explicit profile before loading any collection', async () => {
    const fake = fakeDb({ resolution: { explicitAccessible: false } });

    await expect(
      mergeExplicitProfileConfiguration(fake.db, {
        profileId: PROFILE_ID,
        owner: ORG_OWNER,
        userId: 'user-1',
      })
    ).rejects.toBeInstanceOf(ProfileNotFoundError);
    expect(fake.resolutionStatements).toHaveLength(1);
    expect(fake.collectionBatches).toEqual([]);
  });

  it('checks explicit access against personal and organization ownership in org context', async () => {
    const fake = fakeDb({ resolution: { explicitAccessible: true } });

    const merged = await mergeExplicitProfileConfiguration(fake.db, {
      profileId: PROFILE_ID,
      owner: ORG_OWNER,
      userId: 'user-1',
    });

    expect(merged.resolvedProfileId).toBe(PROFILE_ID);
    const [resolutionSql] = fake.resolutionStatements;
    expect(resolutionSql).toContain('"owned_by_organization_id"');
    expect(resolutionSql).toContain('"owned_by_user_id"');
    expect(fake.statements).toHaveLength(2);
  });
});

describe('the Web and session resolution', () => {
  it('still layers the repository binding and the owner default in two statements', async () => {
    const fake = fakeDb({
      resolution: {
        bindingProfileId: BINDING_PROFILE_ID,
        effectiveDefaultProfileId: DEFAULT_PROFILE_ID,
      },
      collections: {
        [BINDING_PROFILE_ID]: {
          vars: [environmentVar('BINDING_VAR', 'binding')],
          agents: [{ slug: 'base-agent', name: 'Base', config: {} }],
        },
        [DEFAULT_PROFILE_ID]: {
          vars: [environmentVar('DEFAULT_VAR', 'default')],
          commands: ['default-setup'],
          agents: [{ slug: 'top-agent', name: 'Top', config: {} }],
        },
      },
    });

    const merged = await mergeProfileConfiguration(fake.db, {
      owner: OWNER,
      repoFullName: 'o/r',
      platform: 'github',
    });

    expect(merged.envVars).toEqual({ BINDING_VAR: 'binding', DEFAULT_VAR: 'default' });
    expect(merged.setupCommands).toEqual(['default-setup']);
    expect(merged.agents?.map(agent => agent.slug)).toEqual(['base-agent', 'top-agent']);
    expect(merged.resolvedProfileId).toBe(DEFAULT_PROFILE_ID);
    // One resolution statement plus one collection statement for both layers.
    expect(fake.statements).toHaveLength(2);
    expect(fake.resolutionStatements).toHaveLength(1);
    expect(fake.collectionBatches).toEqual([[BINDING_PROFILE_ID, DEFAULT_PROFILE_ID]]);
  });

  it('does not consult the default when the caller names a profile, but keeps the binding', async () => {
    const fake = fakeDb({
      resolution: {
        bindingProfileId: BINDING_PROFILE_ID,
        explicitAccessible: true,
      },
      collections: {
        [BINDING_PROFILE_ID]: { vars: [environmentVar('BINDING_VAR', 'binding')] },
        [PROFILE_ID]: { vars: [environmentVar('EXPLICIT_VAR', 'explicit')] },
      },
    });

    const merged = await mergeProfileConfiguration(fake.db, {
      profileId: PROFILE_ID,
      owner: OWNER,
      repoFullName: 'o/r',
      platform: 'github',
    });

    expect(merged.envVars).toEqual({ BINDING_VAR: 'binding', EXPLICIT_VAR: 'explicit' });
    expect(merged.resolvedProfileId).toBe(PROFILE_ID);
    expect(fake.statements).toHaveLength(2);
    expect(fake.collectionBatches).toEqual([[BINDING_PROFILE_ID, PROFILE_ID]]);
  });

  it('reads a duplicated binding and explicit profile only once', async () => {
    const fake = fakeDb({
      resolution: {
        bindingProfileId: PROFILE_ID,
        explicitAccessible: true,
      },
      collections: {
        [PROFILE_ID]: { vars: [environmentVar('ONLY_VAR', 'once')] },
      },
    });

    const merged = await mergeProfileConfiguration(fake.db, {
      profileId: PROFILE_ID,
      owner: OWNER,
      repoFullName: 'o/r',
      platform: 'github',
    });

    expect(merged.envVars).toEqual({ ONLY_VAR: 'once' });
    expect(merged.resolvedProfileId).toBe(PROFILE_ID);
    expect(fake.collectionBatches).toEqual([[PROFILE_ID]]);
  });

  it('forwards includePersonalDefault false for organization-scoped sessions', async () => {
    const fake = fakeDb({
      resolution: sqlText => {
        expect(sqlText).not.toContain('"owned_by_user_id"');
        return { effectiveDefaultProfileId: DEFAULT_PROFILE_ID };
      },
      collections: {
        [DEFAULT_PROFILE_ID]: { vars: [environmentVar('DEFAULT_VAR', 'default')] },
      },
    });

    const merged = await mergeProfileConfiguration(fake.db, {
      owner: ORG_OWNER,
      userId: 'user-1',
      includePersonalDefault: false,
    });

    expect(merged.resolvedProfileId).toBe(DEFAULT_PROFILE_ID);
    expect(fake.statements).toHaveLength(2);
  });

  it('keeps personal defaults ahead of organization defaults in org context', async () => {
    const personalDefault = '44444444-4444-4444-8444-444444444444';
    const fake = fakeDb({
      resolution: sqlText => {
        expect(sqlText).toContain('CASE WHEN');
        return { effectiveDefaultProfileId: personalDefault };
      },
      collections: {
        [personalDefault]: { vars: [environmentVar('PERSONAL_VAR', 'personal')] },
      },
    });

    const merged = await mergeProfileConfiguration(fake.db, {
      owner: ORG_OWNER,
      userId: 'user-1',
    });

    expect(merged.envVars).toEqual({ PERSONAL_VAR: 'personal' });
    expect(merged.resolvedProfileId).toBe(personalDefault);
  });

  it('uses one resolution statement and no collection read when no profile resolves', async () => {
    const fake = fakeDb({ resolution: {} });

    const merged = await mergeProfileConfiguration(fake.db, { owner: OWNER });

    expect(merged.envVars).toBeUndefined();
    expect(fake.statements).toHaveLength(1);
    expect(fake.collectionBatches).toEqual([]);
  });

  it('reports reserved stored agents while keeping them out of the session', async () => {
    const fake = fakeDb({
      resolution: { explicitAccessible: true },
      collections: {
        [PROFILE_ID]: {
          agents: [
            { slug: 'reviewer', name: 'Reviewer', config: { prompt: 'review' } },
            { slug: 'explore', name: 'Explore', config: {} },
          ],
        },
      },
    });

    const merged = await mergeExplicitProfileConfiguration(fake.db, {
      profileId: PROFILE_ID,
      owner: OWNER,
    });

    expect(merged.agents?.map(agent => agent.slug)).toEqual(['reviewer']);
    expect(merged.skippedAgentSlugs).toEqual(['explore']);
  });

  it('loads all collections for two populated layers in one collection statement', async () => {
    const fake = fakeDb({
      resolution: {
        bindingProfileId: BINDING_PROFILE_ID,
        effectiveDefaultProfileId: DEFAULT_PROFILE_ID,
      },
      collections: {
        [BINDING_PROFILE_ID]: {
          vars: [environmentVar('SHARED', 'base'), environmentVar('BASE_ONLY', 'base')],
          commands: ['base-command'],
          skills: [
            {
              name: 'base-skill',
              sourceType: 'custom',
              sourceUrl: null,
              rawMarkdown: 'base body',
              files: {},
            },
          ],
          kiloCommands: [
            {
              name: 'base-kilo',
              description: null,
              template: 'base template',
              agent: null,
              model: null,
              subtask: false,
            },
          ],
          instructions: [{ name: 'base-instruction', content: 'base content' }],
        },
        [DEFAULT_PROFILE_ID]: {
          vars: [environmentVar('SHARED', 'top'), environmentVar('TOP_ONLY', 'top')],
          commands: ['top-command'],
          skills: [
            {
              name: 'top-skill',
              sourceType: 'custom',
              sourceUrl: null,
              rawMarkdown: 'top body',
              files: {},
            },
          ],
          kiloCommands: [
            {
              name: 'top-kilo',
              description: null,
              template: 'top template',
              agent: null,
              model: null,
              subtask: false,
            },
          ],
          instructions: [{ name: 'top-instruction', content: 'top content' }],
        },
      },
    });

    const merged = await mergeProfileConfiguration(fake.db, { owner: OWNER });

    expect(merged.envVars).toEqual({
      SHARED: 'top',
      BASE_ONLY: 'base',
      TOP_ONLY: 'top',
    });
    expect(merged.setupCommands).toEqual(['base-command', 'top-command']);
    expect(merged.skills?.map(skill => skill.name)).toEqual(['base-skill', 'top-skill']);
    expect(merged.kiloCommands?.map(command => command.name)).toEqual(['base-kilo', 'top-kilo']);
    expect(merged.instructions?.map(instruction => instruction.name)).toEqual([
      'base-instruction',
      'top-instruction',
    ]);
    expect(fake.statements).toHaveLength(2);
    expect(fake.collectionBatches).toEqual([[BINDING_PROFILE_ID, DEFAULT_PROFILE_ID]]);
  });
});
