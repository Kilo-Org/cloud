import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkerDb } from '@kilocode/db';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { AadBoundEnvelope } from '@kilocode/encryption';
import type { ProfileOwner } from './types';
import type { VarForSession } from './profile-vars-service';
import type { McpServerForSessionRow } from './profile-mcp-service';
import type { SkillForSessionRow } from './profile-skills-service';
import type { AgentForSessionRow } from './profile-agents-service';
import type { KiloCommandForSession } from './profile-kilo-commands-service';
import type { InstructionForSession } from './profile-instructions-service';
import {
  mergeExplicitProfileConfiguration,
  mergeProfileConfiguration,
  ProfileNotFoundError,
} from './profile-session-config';

const getBindingForRepo = vi.hoisted(() => vi.fn());
const getDefaultProfileId = vi.hoisted(() => vi.fn());
const getEffectiveDefaultProfileId = vi.hoisted(() => vi.fn());

vi.mock('./repo-binding-service', () => ({ getBindingForRepo }));
vi.mock('./profile-service', () => ({ getDefaultProfileId, getEffectiveDefaultProfileId }));

const OWNER: ProfileOwner = { type: 'user', id: 'user-1' };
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

type LayerData = {
  vars: VarForSession[];
  commands: string[];
  mcpServers: McpServerForSessionRow[];
  skills: SkillForSessionRow[];
  agents: AgentForSessionRow[];
  kiloCommands: KiloCommandForSession[];
  instructions: InstructionForSession[];
};

type SeededProfile = {
  id: string;
  owned_by_user_id: string | null;
  owned_by_organization_id: string | null;
};

type SqlToken =
  | { kind: 'column'; name: string }
  | { kind: 'param'; value: unknown }
  | { kind: 'op'; text: '(' | ')' | '=' | 'and' | 'or' };

function isSqlChunk(value: unknown): value is { queryChunks: unknown[] } {
  return (
    typeof value === 'object' &&
    value !== null &&
    Array.isArray((value as { queryChunks?: unknown }).queryChunks)
  );
}

function isStringChunk(value: unknown): value is { value: string[] } {
  return (
    typeof value === 'object' &&
    value !== null &&
    Array.isArray((value as { value?: unknown }).value) &&
    (value as { value: unknown[] }).value.every(part => typeof part === 'string') &&
    !('encoder' in value) &&
    !('name' in value) &&
    !isSqlChunk(value)
  );
}

function isColumnChunk(value: unknown): value is { name: string } {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { name?: unknown }).name === 'string' &&
    'table' in value
  );
}

function isParamChunk(value: unknown): value is { value: unknown } {
  return typeof value === 'object' && value !== null && 'value' in value && 'encoder' in value;
}

function collectConditionTokens(node: unknown, tokens: SqlToken[]): void {
  if (isSqlChunk(node)) {
    for (const chunk of node.queryChunks) collectConditionTokens(chunk, tokens);
    return;
  }
  if (isStringChunk(node)) {
    for (const chunk of node.value) {
      for (const part of chunk.split(/(\band\b|\bor\b|=|\(|\))/i)) {
        const text = part.trim().toLowerCase();
        if (text === '') continue;
        if (text === '(' || text === ')' || text === '=' || text === 'and' || text === 'or') {
          tokens.push({ kind: 'op', text: text as '(' | ')' | '=' | 'and' | 'or' });
        } else {
          throw new Error(`unrecognized predicate token: ${text}`);
        }
      }
    }
    return;
  }
  if (isColumnChunk(node)) {
    tokens.push({ kind: 'column', name: node.name });
    return;
  }
  if (isParamChunk(node)) {
    tokens.push({ kind: 'param', value: node.value });
    return;
  }
  throw new Error('unrecognized predicate chunk');
}

/** Evaluate the simple ownership predicates the access lookup builds. */
function matchesCondition(condition: unknown, row: SeededProfile): boolean {
  const tokens: SqlToken[] = [];
  collectConditionTokens(condition, tokens);
  let index = 0;
  const peekOp = () => {
    const token = tokens[index];
    return token?.kind === 'op' ? token.text : undefined;
  };
  const expectOp = (text: '(' | ')' | '=' | 'and' | 'or') => {
    const token = tokens[index];
    if (token?.kind !== 'op' || token.text !== text) {
      throw new Error(`expected predicate operator ${text}`);
    }
    index += 1;
  };
  const parsePrimary = (): boolean => {
    if (peekOp() === '(') {
      index += 1;
      const value = parseExpression();
      expectOp(')');
      return value;
    }
    const column = tokens[index];
    if (column?.kind !== 'column') throw new Error('expected predicate column');
    index += 1;
    expectOp('=');
    const param = tokens[index];
    if (param?.kind !== 'param') throw new Error('expected predicate parameter');
    index += 1;
    const rowValue = row[column.name as keyof SeededProfile];
    // PostgreSQL's uuid equality is case-insensitive for non-canonical input.
    if (column.name === 'id' && typeof rowValue === 'string' && typeof param.value === 'string') {
      return rowValue.toLowerCase() === param.value.toLowerCase();
    }
    return rowValue === param.value;
  };
  const parseConjunction = (): boolean => {
    let value = parsePrimary();
    while (peekOp() === 'and') {
      index += 1;
      const rhs = parsePrimary();
      value = value && rhs;
    }
    return value;
  };
  const parseExpression = (): boolean => {
    let value = parseConjunction();
    while (peekOp() === 'or') {
      index += 1;
      const rhs = parseConjunction();
      value = value || rhs;
    }
    return value;
  };
  const result = parseExpression();
  if (index !== tokens.length) throw new Error('unconsumed predicate tokens');
  return result;
}

type QueryRecord = {
  kind: 'ownership' | 'layers';
  selection: Record<string, unknown>;
  table?: unknown;
  where?: unknown;
};

/**
 * Answers ownership lookups from seeded profile rows and bundled layer loads
 * from seeded child rows, recording every statement the merge issues.
 */
function createFakeDb(
  profiles: SeededProfile[],
  layers: Record<string, Partial<LayerData>> = {},
  options: { rowOrder?: 'requested' | 'reverse' } = {}
) {
  const dialect = new PgDialect();
  const queries: QueryRecord[] = [];
  const select = vi.fn((selection?: Record<string, unknown>) => {
    const kind: QueryRecord['kind'] =
      selection && 'profileId' in selection ? 'layers' : 'ownership';
    const record: QueryRecord = { kind, selection: selection ?? {} };
    const query = {
      from(table: unknown) {
        record.table = table;
        return query;
      },
      where(condition: unknown) {
        record.where = condition;
        queries.push(record);
        const resolveRows = async () => {
          if (kind === 'ownership') {
            return profiles
              .filter(profile => matchesCondition(condition, profile))
              .map(profile => ({ id: profile.id }));
          }
          const params = dialect.sqlToQuery(condition as SQL).params;
          const ids = Array.from(
            new Set(params.filter((param): param is string => typeof param === 'string'))
          );
          const ordered = options.rowOrder === 'reverse' ? [...ids].reverse() : ids;
          return ordered.flatMap(id => {
            const profile = profiles.find(
              candidate => candidate.id.toLowerCase() === id.toLowerCase()
            );
            if (!profile) return [];
            const layer = layers[profile.id] ?? {};
            return [
              {
                profileId: profile.id,
                vars: layer.vars ?? [],
                commands: layer.commands ?? [],
                mcpServers: layer.mcpServers ?? [],
                skills: layer.skills ?? [],
                agents: layer.agents ?? [],
                kiloCommands: layer.kiloCommands ?? [],
                instructions: layer.instructions ?? [],
              },
            ];
          });
        };
        Object.assign(query, {
          limit: async (count: number) => (await resolveRows()).slice(0, count),
          then: (
            onFulfilled?: (value: unknown) => unknown,
            onRejected?: (reason: unknown) => unknown
          ) => resolveRows().then(onFulfilled, onRejected),
        });
        return query;
      },
    };
    return query;
  });
  const transaction = vi.fn(async (callback: (tx: unknown) => unknown) => callback({ select }));
  return { db: { select, transaction } as unknown as WorkerDb, select, transaction, queries };
}

function seededProfiles(): SeededProfile[] {
  return [PROFILE_ID, DEFAULT_PROFILE_ID, BINDING_PROFILE_ID].map(id => ({
    id,
    owned_by_user_id: OWNER.id,
    owned_by_organization_id: null,
  }));
}

function defaultLayers(): Record<string, Partial<LayerData>> {
  return {
    [PROFILE_ID]: { vars: [environmentVar('EXPLICIT_VAR', 'explicit')] },
    [DEFAULT_PROFILE_ID]: { vars: [environmentVar('DEFAULT_VAR', 'default')] },
    [BINDING_PROFILE_ID]: { vars: [environmentVar('BINDING_VAR', 'binding')] },
  };
}

function renderSelection(query: QueryRecord): Record<string, string> {
  const dialect = new PgDialect();
  const rendered: Record<string, string> = {};
  for (const [key, value] of Object.entries(query.selection)) {
    if (key === 'profileId') continue;
    rendered[key] = dialect
      .sqlToQuery(value as SQL)
      .sql.toLowerCase()
      .replace(/\s+/g, ' ');
  }
  return rendered;
}

beforeEach(() => {
  vi.clearAllMocks();
  getBindingForRepo.mockResolvedValue(null);
  getDefaultProfileId.mockResolvedValue(null);
  getEffectiveDefaultProfileId.mockResolvedValue(null);
});

describe('explicit-profile-only resolution', () => {
  it('resolves no profile when the caller names none, even with a binding and a default', async () => {
    getBindingForRepo.mockResolvedValue(BINDING_PROFILE_ID);
    getDefaultProfileId.mockResolvedValue(DEFAULT_PROFILE_ID);
    const { db, select, transaction } = createFakeDb(seededProfiles(), defaultLayers());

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
    expect(getBindingForRepo).not.toHaveBeenCalled();
    expect(getDefaultProfileId).not.toHaveBeenCalled();
    expect(getEffectiveDefaultProfileId).not.toHaveBeenCalled();
    expect(select).not.toHaveBeenCalled();
    expect(transaction).not.toHaveBeenCalled();
  });

  it('uses only the named profile and still skips the binding and the default', async () => {
    getBindingForRepo.mockResolvedValue(BINDING_PROFILE_ID);
    getDefaultProfileId.mockResolvedValue(DEFAULT_PROFILE_ID);
    const { db, transaction, queries } = createFakeDb(seededProfiles(), defaultLayers());

    const merged = await mergeExplicitProfileConfiguration(db, {
      profileId: PROFILE_ID,
      owner: OWNER,
      repoFullName: 'o/r',
      platform: 'github',
    });

    expect(merged.resolvedProfileId).toBe(PROFILE_ID);
    expect(merged.envVars).toEqual({ EXPLICIT_VAR: 'explicit' });
    expect(getBindingForRepo).not.toHaveBeenCalled();
    expect(getDefaultProfileId).not.toHaveBeenCalled();
    expect(transaction).toHaveBeenCalledTimes(1);
    const layerQueries = queries.filter(query => query.kind === 'layers');
    expect(layerQueries).toHaveLength(1);
    const params = new PgDialect().sqlToQuery(layerQueries[0].where as SQL).params;
    expect(params).toEqual([PROFILE_ID]);
  });

  it('loads an explicit profile whose UUID is spelled in uppercase', async () => {
    const { db } = createFakeDb(seededProfiles(), defaultLayers());
    const uppercaseProfileId = PROFILE_ID.toUpperCase();

    const merged = await mergeExplicitProfileConfiguration(db, {
      profileId: uppercaseProfileId,
      owner: OWNER,
    });

    expect(merged.resolvedProfileId).toBe(uppercaseProfileId);
    expect(merged.envVars).toEqual({ EXPLICIT_VAR: 'explicit' });
  });

  it('keeps the environment layer under the explicit profile', async () => {
    const { db } = createFakeDb(seededProfiles(), defaultLayers());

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
    expect(getBindingForRepo).not.toHaveBeenCalled();
    expect(getDefaultProfileId).not.toHaveBeenCalled();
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
    const { db } = createFakeDb(seededProfiles(), {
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
    const { db } = createFakeDb(seededProfiles(), {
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
    const { db } = createFakeDb(seededProfiles(), {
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
  it('selects a personal profile in organization context with one ownership query', async () => {
    const personalProfileId = '44444444-4444-4444-8444-444444444444';
    const orgOwner: ProfileOwner = { type: 'organization', id: 'org-1' };
    const { db, queries } = createFakeDb(
      [
        {
          id: personalProfileId,
          owned_by_user_id: 'user-1',
          owned_by_organization_id: null,
        },
      ],
      { [personalProfileId]: { vars: [environmentVar('PERSONAL_VAR', 'personal')] } }
    );

    const merged = await mergeExplicitProfileConfiguration(db, {
      profileId: personalProfileId,
      owner: orgOwner,
      userId: 'user-1',
    });

    expect(merged.resolvedProfileId).toBe(personalProfileId);
    expect(merged.envVars).toEqual({ PERSONAL_VAR: 'personal' });
    expect(queries.filter(query => query.kind === 'ownership')).toHaveLength(1);
    expect(queries.filter(query => query.kind === 'layers')).toHaveLength(1);
  });

  it('rejects a profile owned by a different user in organization context', async () => {
    const otherProfileId = '55555555-5555-4555-8555-555555555555';
    const orgOwner: ProfileOwner = { type: 'organization', id: 'org-1' };
    const { db, queries } = createFakeDb([
      {
        id: otherProfileId,
        owned_by_user_id: 'user-2',
        owned_by_organization_id: null,
      },
    ]);

    await expect(
      mergeExplicitProfileConfiguration(db, {
        profileId: otherProfileId,
        owner: orgOwner,
        userId: 'user-1',
      })
    ).rejects.toBeInstanceOf(ProfileNotFoundError);
    expect(queries.filter(query => query.kind === 'layers')).toHaveLength(0);
  });
});

describe('layered profile loading', () => {
  it('loads one resolved layer in one SELECT inside one transaction', async () => {
    getDefaultProfileId.mockResolvedValue(DEFAULT_PROFILE_ID);
    const { db, select, transaction, queries } = createFakeDb(seededProfiles(), defaultLayers());

    const merged = await mergeProfileConfiguration(db, { owner: OWNER });

    expect(merged.envVars).toEqual({ DEFAULT_VAR: 'default' });
    expect(select).toHaveBeenCalledTimes(1);
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(queries.filter(query => query.kind === 'layers')).toHaveLength(1);
  });

  it('loads two resolved layers in one SELECT inside one transaction', async () => {
    getBindingForRepo.mockResolvedValue(BINDING_PROFILE_ID);
    getDefaultProfileId.mockResolvedValue(DEFAULT_PROFILE_ID);
    const { db, select, transaction, queries } = createFakeDb(seededProfiles(), defaultLayers());

    const merged = await mergeProfileConfiguration(db, {
      owner: OWNER,
      repoFullName: 'o/r',
      platform: 'github',
    });

    expect(merged.envVars).toEqual({ BINDING_VAR: 'binding', DEFAULT_VAR: 'default' });
    expect(select).toHaveBeenCalledTimes(1);
    expect(transaction).toHaveBeenCalledTimes(1);
    const layerQueries = queries.filter(query => query.kind === 'layers');
    expect(layerQueries).toHaveLength(1);
    const params = new PgDialect().sqlToQuery(layerQueries[0].where as SQL);
    expect(params.sql.toLowerCase()).toContain('"agent_environment_profiles"."id" in');
    expect(params.params).toEqual([BINDING_PROFILE_ID, DEFAULT_PROFILE_ID]);
  });

  it('aggregates every child table with the session filters and ordering in one SELECT', async () => {
    getBindingForRepo.mockResolvedValue(BINDING_PROFILE_ID);
    getDefaultProfileId.mockResolvedValue(DEFAULT_PROFILE_ID);
    const { db, queries } = createFakeDb(seededProfiles(), defaultLayers());

    await mergeProfileConfiguration(db, {
      owner: OWNER,
      repoFullName: 'o/r',
      platform: 'github',
    });

    const layerQueries = queries.filter(query => query.kind === 'layers');
    expect(layerQueries).toHaveLength(1);
    const rendered = renderSelection(layerQueries[0]);

    for (const key of [
      'vars',
      'commands',
      'mcpServers',
      'skills',
      'agents',
      'kiloCommands',
      'instructions',
    ]) {
      expect(rendered[key]).toBeDefined();
      expect(rendered[key]).toContain('coalesce(');
      expect(rendered[key]).toContain("'[]'::json");
      expect(rendered[key]).toContain('"agent_environment_profiles"."id"');
    }

    expect(rendered.vars).toContain('from "agent_environment_profile_vars"');
    expect(rendered.vars).toContain(
      'where "agent_environment_profile_vars"."profile_id" = "agent_environment_profiles"."id"'
    );
    expect(rendered.vars).not.toContain('order by');
    expect(rendered.vars).not.toContain(' and ');

    expect(rendered.commands).toContain('from "agent_environment_profile_commands"');
    expect(rendered.commands).toContain(
      'where "agent_environment_profile_commands"."profile_id" = "agent_environment_profiles"."id"'
    );
    expect(rendered.commands).toContain('order by "agent_environment_profile_commands"."sequence"');
    expect(rendered.commands).not.toContain(' and ');

    expect(rendered.mcpServers).toContain('from "agent_environment_profile_mcp_servers"');
    expect(rendered.mcpServers).toContain(
      'where "agent_environment_profile_mcp_servers"."profile_id" = "agent_environment_profiles"."id"'
    );
    expect(rendered.mcpServers).not.toContain('order by');
    expect(rendered.mcpServers).not.toContain(' and ');

    expect(rendered.skills).toContain('from "agent_environment_profile_skills"');
    expect(rendered.skills).toContain(
      'where "agent_environment_profile_skills"."profile_id" = "agent_environment_profiles"."id"'
    );
    expect(rendered.skills).toContain('and "agent_environment_profile_skills"."enabled" = true');
    expect(rendered.skills).toContain('order by "agent_environment_profile_skills"."name"');

    expect(rendered.agents).toContain('from "agent_environment_profile_agents"');
    expect(rendered.agents).toContain(
      'where "agent_environment_profile_agents"."profile_id" = "agent_environment_profiles"."id"'
    );
    expect(rendered.agents).toContain('order by "agent_environment_profile_agents"."slug"');
    expect(rendered.agents).not.toContain(' and ');

    expect(rendered.kiloCommands).toContain('from "agent_environment_profile_kilo_commands"');
    expect(rendered.kiloCommands).toContain(
      'where "agent_environment_profile_kilo_commands"."profile_id" = "agent_environment_profiles"."id"'
    );
    expect(rendered.kiloCommands).toContain(
      'and "agent_environment_profile_kilo_commands"."enabled" = true'
    );
    expect(rendered.kiloCommands).toContain(
      'order by "agent_environment_profile_kilo_commands"."sort_order", "agent_environment_profile_kilo_commands"."name"'
    );

    expect(rendered.instructions).toContain('from "agent_environment_profile_instructions"');
    expect(rendered.instructions).toContain(
      'where "agent_environment_profile_instructions"."profile_id" = "agent_environment_profiles"."id"'
    );
    expect(rendered.instructions).toContain(
      'and "agent_environment_profile_instructions"."enabled" = true'
    );
    expect(rendered.instructions).toContain(
      'order by "agent_environment_profile_instructions"."name"'
    );
  });

  it('keeps layer and skipped-agent order deterministic across row order', async () => {
    getBindingForRepo.mockResolvedValue(BINDING_PROFILE_ID);
    getDefaultProfileId.mockResolvedValue(DEFAULT_PROFILE_ID);
    const { db } = createFakeDb(
      seededProfiles(),
      {
        [BINDING_PROFILE_ID]: {
          vars: [environmentVar('SHARED', 'base')],
          commands: ['base-command'],
          agents: [{ slug: 'explore', name: 'Explore', config: {} }],
        },
        [DEFAULT_PROFILE_ID]: {
          vars: [environmentVar('SHARED', 'top')],
          commands: ['top-command'],
          agents: [{ slug: 'general', name: 'General', config: {} }],
        },
      },
      { rowOrder: 'reverse' }
    );

    const merged = await mergeProfileConfiguration(db, {
      owner: OWNER,
      repoFullName: 'o/r',
      platform: 'github',
    });

    expect(merged.envVars).toEqual({ SHARED: 'top' });
    expect(merged.setupCommands).toEqual(['base-command', 'top-command']);
    expect(merged.skippedAgentSlugs).toEqual(['explore', 'general']);
    expect(merged.resolvedProfileId).toBe(DEFAULT_PROFILE_ID);
  });

  it('maps aggregated child rows with the shared session mappers', async () => {
    const { db } = createFakeDb(seededProfiles(), {
      [PROFILE_ID]: {
        mcpServers: [
          {
            id: 'server-1',
            name: 'remote',
            type: 'remote',
            enabled: true,
            timeout: null,
            config: {
              url: 'https://mcp.example.com',
              headers: { 'X-Bad': { bogus: true }, 'X-Plain': 'plain' },
            },
          },
        ],
        skills: [
          {
            name: 'deploy',
            sourceType: 'skills-sh',
            sourceUrl: 'https://skills.sh/owner/repo/deploy',
            rawMarkdown: '',
            files: null,
          },
        ],
        agents: [
          { slug: 'reviewer', name: 'Reviewer', config: {} },
          { slug: 'general', name: 'General', config: {} },
        ],
      },
    });

    const merged = await mergeExplicitProfileConfiguration(db, {
      profileId: PROFILE_ID,
      owner: OWNER,
    });

    expect(merged.mcpServers).toEqual([
      {
        name: 'remote',
        type: 'remote',
        enabled: true,
        timeout: undefined,
        url: 'https://mcp.example.com',
        headers: { 'X-Plain': 'plain' },
      },
    ]);
    expect(merged.skills).toEqual([{ name: 'deploy', source: 'owner/repo' }]);
    expect(merged.agents).toEqual([{ slug: 'reviewer', name: 'Reviewer', config: {} }]);
    expect(merged.skippedAgentSlugs).toEqual(['general']);
  });
});

describe('the Web and session resolution', () => {
  it('still layers the repository binding and the owner default', async () => {
    getBindingForRepo.mockResolvedValue(BINDING_PROFILE_ID);
    getDefaultProfileId.mockResolvedValue(DEFAULT_PROFILE_ID);
    const { db } = createFakeDb(seededProfiles(), defaultLayers());

    const merged = await mergeProfileConfiguration(db, {
      owner: OWNER,
      repoFullName: 'o/r',
      platform: 'github',
    });

    expect(getBindingForRepo).toHaveBeenCalledWith(expect.anything(), OWNER, 'o/r', 'github');
    expect(getDefaultProfileId).toHaveBeenCalledWith(expect.anything(), OWNER);
    expect(merged.envVars).toEqual({ BINDING_VAR: 'binding', DEFAULT_VAR: 'default' });
    expect(merged.resolvedProfileId).toBe(DEFAULT_PROFILE_ID);
  });

  it('does not consult the default when the caller names a profile, but keeps the binding', async () => {
    getBindingForRepo.mockResolvedValue(BINDING_PROFILE_ID);
    const { db } = createFakeDb(seededProfiles(), defaultLayers());

    const merged = await mergeProfileConfiguration(db, {
      profileId: PROFILE_ID,
      owner: OWNER,
      repoFullName: 'o/r',
      platform: 'github',
    });

    expect(getBindingForRepo).toHaveBeenCalledTimes(1);
    expect(getDefaultProfileId).not.toHaveBeenCalled();
    expect(merged.envVars).toEqual({ BINDING_VAR: 'binding', EXPLICIT_VAR: 'explicit' });
    expect(merged.resolvedProfileId).toBe(PROFILE_ID);
  });

  it('forwards includePersonalDefault false for organization-scoped sessions', async () => {
    getEffectiveDefaultProfileId.mockResolvedValue(DEFAULT_PROFILE_ID);
    const { db } = createFakeDb(seededProfiles(), defaultLayers());

    const merged = await mergeProfileConfiguration(db, {
      owner: { type: 'organization', id: 'org-1' },
      userId: 'user-1',
      includePersonalDefault: false,
    });

    expect(getEffectiveDefaultProfileId).toHaveBeenCalledWith(
      expect.anything(),
      'user-1',
      'org-1',
      { includePersonalDefault: false }
    );
    expect(merged.resolvedProfileId).toBe(DEFAULT_PROFILE_ID);
  });

  it('starts the repository binding and default lookups concurrently', async () => {
    let resolveBinding!: (profileId: string | null) => void;
    const bindingLookup = new Promise<string | null>(resolve => {
      resolveBinding = resolve;
    });
    let resolveDefault!: (profileId: string | null) => void;
    const defaultLookup = new Promise<string | null>(resolve => {
      resolveDefault = resolve;
    });
    getBindingForRepo.mockReturnValue(bindingLookup);
    getEffectiveDefaultProfileId.mockReturnValue(defaultLookup);
    const { db } = createFakeDb(seededProfiles(), defaultLayers());

    const mergedPromise = mergeProfileConfiguration(db, {
      owner: { type: 'organization', id: 'org-1' },
      userId: 'user-1',
      repoFullName: 'o/r',
      platform: 'github',
    });

    await Promise.resolve();
    expect(getBindingForRepo).toHaveBeenCalledTimes(1);
    expect(getEffectiveDefaultProfileId).toHaveBeenCalledTimes(1);

    resolveBinding(null);
    resolveDefault(DEFAULT_PROFILE_ID);
    await expect(mergedPromise).resolves.toMatchObject({
      envVars: { DEFAULT_VAR: 'default' },
      resolvedProfileId: DEFAULT_PROFILE_ID,
    });
  });
});
