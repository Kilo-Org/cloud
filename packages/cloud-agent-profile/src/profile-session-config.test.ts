import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkerDb } from '@kilocode/db';
import type { AadBoundEnvelope } from '@kilocode/encryption';
import type { ProfileOwner } from './types';
import {
  mergeExplicitProfileConfiguration,
  mergeProfileConfiguration,
  ProfileNotFoundError,
} from './profile-session-config';

const getBindingForRepo = vi.hoisted(() => vi.fn());
const getDefaultProfileId = vi.hoisted(() => vi.fn());
const getEffectiveDefaultProfileId = vi.hoisted(() => vi.fn());
const getVarsForSession = vi.hoisted(() => vi.fn());
const getCommandsForSession = vi.hoisted(() => vi.fn());
const getMcpServersForSession = vi.hoisted(() => vi.fn());
const getSkillsForSession = vi.hoisted(() => vi.fn());
const getAgentsForSession = vi.hoisted(() => vi.fn());
const getKiloCommandsForSession = vi.hoisted(() => vi.fn());
const getInstructionsForSession = vi.hoisted(() => vi.fn());

vi.mock('./repo-binding-service', () => ({ getBindingForRepo }));
vi.mock('./profile-service', () => ({ getDefaultProfileId, getEffectiveDefaultProfileId }));
vi.mock('./profile-vars-service', () => ({ getVarsForSession }));
vi.mock('./profile-commands-service', () => ({ getCommandsForSession }));
vi.mock('./profile-mcp-service', () => ({ getMcpServersForSession }));
vi.mock('./profile-skills-service', () => ({ getSkillsForSession }));
vi.mock('./profile-agents-service', () => ({ getAgentsForSession }));
vi.mock('./profile-kilo-commands-service', () => ({ getKiloCommandsForSession }));
vi.mock('./profile-instructions-service', () => ({ getInstructionsForSession }));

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

/**
 * The profile row lookups the merge makes with `select`. The fake answers one
 * profile id; the merge's own variable/command reads are mocked above.
 */
function fakeDb() {
  const limit = vi.fn(async () => [{ id: PROFILE_ID }]);
  const where = vi.fn(() => ({ limit }));
  const from = vi.fn(() => ({ where }));
  const select = vi.fn(() => ({ from }));
  const transaction = vi.fn(async (callback: (tx: unknown) => unknown) => callback({}));
  return { select, transaction } as unknown as WorkerDb;
}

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
    return row[column.name as keyof SeededProfile] === param.value;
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

/**
 * Answers profile ownership lookups from seeded rows by evaluating the query
 * predicate, so the number of queries and the matched owner are observable.
 */
function ownershipFakeDb(profiles: SeededProfile[]) {
  const select = vi.fn(() => ({
    from: () => ({
      where: (condition: unknown) => ({
        limit: async () =>
          profiles
            .filter(profile => matchesCondition(condition, profile))
            .map(profile => ({ id: profile.id })),
      }),
    }),
  }));
  const transaction = vi.fn(async (callback: (tx: unknown) => unknown) => callback({}));
  return { db: { select, transaction } as unknown as WorkerDb, select };
}

beforeEach(() => {
  vi.clearAllMocks();
  getBindingForRepo.mockResolvedValue(null);
  getDefaultProfileId.mockResolvedValue(null);
  getEffectiveDefaultProfileId.mockResolvedValue(null);
  getVarsForSession.mockImplementation(async (_db: unknown, profileId: string) =>
    profileId === PROFILE_ID
      ? [environmentVar('EXPLICIT_VAR', 'explicit')]
      : profileId === DEFAULT_PROFILE_ID
        ? [environmentVar('DEFAULT_VAR', 'default')]
        : profileId === BINDING_PROFILE_ID
          ? [environmentVar('BINDING_VAR', 'binding')]
          : []
  );
  getCommandsForSession.mockResolvedValue([]);
  getMcpServersForSession.mockResolvedValue([]);
  getSkillsForSession.mockResolvedValue([]);
  getAgentsForSession.mockResolvedValue({ agents: [], skippedSlugs: [] });
  getKiloCommandsForSession.mockResolvedValue([]);
  getInstructionsForSession.mockResolvedValue([]);
});

describe('explicit-profile-only resolution', () => {
  it('resolves no profile when the caller names none, even with a binding and a default', async () => {
    getBindingForRepo.mockResolvedValue(BINDING_PROFILE_ID);
    getDefaultProfileId.mockResolvedValue(DEFAULT_PROFILE_ID);

    const merged = await mergeExplicitProfileConfiguration(fakeDb(), {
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
    expect(getVarsForSession).not.toHaveBeenCalled();
  });

  it('uses only the named profile and still skips the binding and the default', async () => {
    getBindingForRepo.mockResolvedValue(BINDING_PROFILE_ID);
    getDefaultProfileId.mockResolvedValue(DEFAULT_PROFILE_ID);

    const merged = await mergeExplicitProfileConfiguration(fakeDb(), {
      profileId: PROFILE_ID,
      owner: OWNER,
      repoFullName: 'o/r',
      platform: 'github',
    });

    expect(merged.resolvedProfileId).toBe(PROFILE_ID);
    expect(merged.envVars).toEqual({ EXPLICIT_VAR: 'explicit' });
    expect(getBindingForRepo).not.toHaveBeenCalled();
    expect(getDefaultProfileId).not.toHaveBeenCalled();
    expect(getVarsForSession).toHaveBeenCalledTimes(1);
    expect(getVarsForSession).toHaveBeenCalledWith(expect.anything(), PROFILE_ID);
  });

  it('keeps the environment layer under the explicit profile', async () => {
    const merged = await mergeExplicitProfileConfiguration(fakeDb(), {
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
    getVarsForSession.mockResolvedValue([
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
    ]);

    const merged = await mergeExplicitProfileConfiguration(fakeDb(), {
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
    getVarsForSession.mockResolvedValue([
      { ...environmentVar('SHARED', JSON.stringify(rsaEnvelope)), isSecret: true },
    ]);

    const merged = await mergeExplicitProfileConfiguration(fakeDb(), {
      profileId: PROFILE_ID,
      owner: OWNER,
      envVars: { SHARED: 'inline-plain', SAME_LAYER: 'inline-plain' },
      encryptedSecrets: { SAME_LAYER: rsaEnvelope },
    });

    expect(merged.envVars).toEqual({ SHARED: 'inline-plain' });
    expect(merged.encryptedSecrets).toEqual({ SAME_LAYER: rsaEnvelope });
  });

  it('refuses a tampered KMS secret instead of reading it as legacy RSA', async () => {
    getVarsForSession.mockResolvedValue([
      {
        ...environmentVar('KMS_SECRET', JSON.stringify({ ...kmsEnvelope, iv: 'AAAA' })),
        isSecret: true,
      },
    ]);

    await expect(
      mergeExplicitProfileConfiguration(fakeDb(), { profileId: PROFILE_ID, owner: OWNER })
    ).rejects.toThrow();
  });
});

describe('profile access verification', () => {
  it('selects a personal profile in organization context with one ownership query', async () => {
    const personalProfileId = '44444444-4444-4444-8444-444444444444';
    const orgOwner: ProfileOwner = { type: 'organization', id: 'org-1' };
    const { db, select } = ownershipFakeDb([
      {
        id: personalProfileId,
        owned_by_user_id: 'user-1',
        owned_by_organization_id: null,
      },
    ]);

    const merged = await mergeExplicitProfileConfiguration(db, {
      profileId: personalProfileId,
      owner: orgOwner,
      userId: 'user-1',
    });

    expect(merged.resolvedProfileId).toBe(personalProfileId);
    expect(getVarsForSession).toHaveBeenCalledWith(expect.anything(), personalProfileId);
    expect(select).toHaveBeenCalledTimes(1);
  });

  it('rejects a profile owned by a different user in organization context', async () => {
    const otherProfileId = '55555555-5555-4555-8555-555555555555';
    const orgOwner: ProfileOwner = { type: 'organization', id: 'org-1' };
    const { db } = ownershipFakeDb([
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
  });
});

describe('the Web and session resolution', () => {
  it('still layers the repository binding and the owner default', async () => {
    getBindingForRepo.mockResolvedValue(BINDING_PROFILE_ID);
    getDefaultProfileId.mockResolvedValue(DEFAULT_PROFILE_ID);

    const merged = await mergeProfileConfiguration(fakeDb(), {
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

    const merged = await mergeProfileConfiguration(fakeDb(), {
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

    const merged = await mergeProfileConfiguration(fakeDb(), {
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

    const mergedPromise = mergeProfileConfiguration(fakeDb(), {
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
