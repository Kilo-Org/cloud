import {
  buildAgentProfileMcpSecretAad,
  decryptWithPrivateKey,
  GcpKmsTransientError,
  parseGcpKmsEnvelope,
  type EncryptedEnvelope,
} from '@kilocode/encryption';
import { inMemoryKmsSealer } from './kms-test-double';
import { describe, test, expect } from 'vitest';
import type { WorkerDb } from '@kilocode/db';
import {
  agent_environment_profile_mcp_servers,
  agent_environment_profiles,
} from '@kilocode/db/schema';
import { generateKeyPairSync } from 'node:crypto';
import {
  MAX_PROFILE_MCP_SERVERS,
  createMcpServer,
  getProfileMcpServers,
  getMcpServersForSession,
  updateMcpServer,
  mcpServerFullInputSchema,
  type McpServerInput,
  type StoredMcpSecretValue,
} from './profile-mcp-service';
import { createLimitTestDb, TEST_PROFILE_ID } from './profile-limit-test-db';
import { MASKED_SECRET_VALUE, type ProfileOwner } from './types';

const OWNER: ProfileOwner = { type: 'user', id: 'user_test' };
const PROFILE_ID = '11111111-1111-4111-8111-111111111111';
const SERVER_ID = '22222222-2222-4222-8222-222222222222';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PRIVATE_KEY = privateKey.export({ type: 'pkcs8', format: 'pem' });
const PUBLIC_KEY = Buffer.from(publicKey.export({ type: 'spki', format: 'pem' })).toString(
  'base64'
);

function equalitiesOf(condition: unknown): ReadonlyArray<{ column: string; value: unknown }> {
  const equalities: Array<{ column: string; value: unknown }> = [];

  const visit = (node: unknown): void => {
    if (typeof node !== 'object' || node === null || !('queryChunks' in node)) return;
    const chunks = (node as { queryChunks?: unknown }).queryChunks;
    if (!Array.isArray(chunks)) return;

    let column: string | null = null;
    let value: unknown;
    let hasValue = false;

    for (const chunk of chunks) {
      if (
        typeof chunk === 'object' &&
        chunk !== null &&
        'name' in chunk &&
        typeof chunk.name === 'string' &&
        'table' in chunk
      ) {
        column = chunk.name;
      } else if (
        typeof chunk === 'object' &&
        chunk !== null &&
        'value' in chunk &&
        'encoder' in chunk
      ) {
        value = chunk.value;
        hasValue = true;
      }
      visit(chunk);
    }

    if (column !== null && hasValue) equalities.push({ column, value });
  };

  visit(condition);
  return equalities;
}

function storedEnvelope(value: string): StoredMcpSecretValue {
  return {
    encryptedData: Buffer.from(`stored:${value}`).toString('base64'),
    encryptedDEK: Buffer.from(`dek:${value}`).toString('base64'),
    algorithm: 'rsa-aes-256-gcm' as const,
    version: 1 as const,
  };
}

/**
 * Minimal db stand-in: one stored MCP server row, capture of update and
 * insert payloads. Mirrors the thenable select / update chain style used by
 * profile-instructions-service.test.ts.
 */
function createMcpServiceDb(options: {
  type: 'local' | 'remote';
  command?: string[];
  url?: string;
  environment?: Record<string, StoredMcpSecretValue>;
  headers?: Record<string, StoredMcpSecretValue>;
  profileExists?: boolean;
  profileOwner?: ProfileOwner;
  serverExists?: boolean;
  serverProfileId?: string;
}) {
  const state = {
    updateSets: [] as Array<Record<string, unknown>>,
    inserted: [] as Array<Record<string, unknown>>,
    selectCalls: 0,
  };

  const mcpRow = {
    id: SERVER_ID,
    profile_id: PROFILE_ID,
    name: 'test-server',
    type: options.type,
    enabled: true,
    timeout: null,
    config: {
      ...(options.type === 'local'
        ? { command: options.command ?? ['node', 'server.js'] }
        : { url: options.url ?? 'https://mcp.example.com' }),
      ...(options.environment ? { environment: options.environment } : {}),
      ...(options.headers ? { headers: options.headers } : {}),
    },
  };

  const profileOwner = options.profileOwner ?? OWNER;
  const profileRow = {
    id: PROFILE_ID,
    owned_by_user_id: profileOwner.type === 'user' ? profileOwner.id : null,
    owned_by_organization_id: profileOwner.type === 'organization' ? profileOwner.id : null,
  };

  const db = {
    select() {
      state.selectCalls += 1;
      let baseTable: unknown;
      let joinedTable: unknown;
      let condition: unknown;
      const profileMatches = () =>
        (options.profileExists ?? true) &&
        equalitiesOf(condition).every(
          ({ column, value }) => profileRow[column as keyof typeof profileRow] === value
        );
      const resolveRows = () => {
        if (baseTable === agent_environment_profiles && joinedTable !== undefined) {
          if (joinedTable !== agent_environment_profile_mcp_servers) {
            throw new Error('MCP service test db: unexpected join');
          }
          if (!profileMatches()) return [];
          const profile = profileRow;
          const serverMatches =
            (options.serverExists ?? true) &&
            (options.serverProfileId ?? PROFILE_ID) === PROFILE_ID;
          return [
            {
              agent_environment_profiles: profile,
              agent_environment_profile_mcp_servers: serverMatches ? mcpRow : null,
            },
          ];
        }
        if (baseTable === agent_environment_profiles) {
          return profileMatches() ? [profileRow] : [];
        }
        if (baseTable === agent_environment_profile_mcp_servers) {
          return [mcpRow];
        }
        throw new Error('MCP service test db: unexpected table');
      };
      const result = {
        from(table: unknown) {
          baseTable = table;
          return result;
        },
        leftJoin(table: unknown) {
          joinedTable = table;
          return result;
        },
        where: (nextCondition: unknown) => {
          condition = nextCondition;
          return result;
        },
        orderBy: () => result,
        limit: () => result,
        for: () => result,
        then: (
          onFulfilled?: (value: unknown) => unknown,
          onRejected?: (error: unknown) => unknown
        ) => Promise.resolve(resolveRows()).then(onFulfilled, onRejected),
      };
      return result;
    },
    update(table: unknown) {
      if (table !== agent_environment_profile_mcp_servers) {
        throw new Error('MCP service test db: unexpected table');
      }
      return {
        set(values: Record<string, unknown>) {
          state.updateSets.push(values);
          return {
            where: () => ({ returning: () => Promise.resolve([{ id: SERVER_ID }]) }),
          };
        },
      };
    },
    insert() {
      return {
        values(values: Record<string, unknown>) {
          state.inserted.push(values);
          return {
            returning: () => Promise.resolve([{ id: SERVER_ID }]),
          };
        },
      };
    },
  } as unknown as WorkerDb;

  return { db, state };
}

function parseInput(input: unknown) {
  return mcpServerFullInputSchema.parse(input);
}

function mcpServerInput(name: string): McpServerInput {
  return { name, type: 'remote', config: { url: `https://mcp.example.com/${name}` } };
}

describe('getMcpServersForSession', () => {
  const kmsEnvelope = {
    scheme: 'gcp-kms-aes-256-gcm' as const,
    version: 1 as const,
    kmsKeyVersionName:
      'projects/kilocode/locations/europe-west3/keyRings/kilo-envelopes/cryptoKeys/cloud-agent-env/cryptoKeyVersions/1',
    wrappedDek: Buffer.alloc(48, 1).toString('base64'),
    iv: Buffer.alloc(12, 2).toString('base64'),
    tag: Buffer.alloc(16, 3).toString('base64'),
    ciphertext: Buffer.from('sealed').toString('base64'),
  };

  test('binds each KMS header leaf to its profile, server, section and leaf AAD', async () => {
    const legacy = storedEnvelope('token-1');
    const { db } = createMcpServiceDb({
      type: 'remote',
      headers: { Authorization: kmsEnvelope, 'X-Legacy': legacy, 'X-Plain': 'plain' },
    });

    const [server] = await getMcpServersForSession(db, PROFILE_ID);

    expect(server.headers).toEqual({
      Authorization: {
        ...kmsEnvelope,
        aad: `agent-profile-mcp:v1:${PROFILE_ID}:${SERVER_ID}:headers:Authorization`,
      },
      'X-Legacy': legacy,
      'X-Plain': 'plain',
    });
  });

  test('binds a KMS environment leaf to the environment section', async () => {
    const { db } = createMcpServiceDb({ type: 'local', environment: { API_KEY: kmsEnvelope } });

    const [server] = await getMcpServersForSession(db, PROFILE_ID);

    expect(server.environment).toEqual({
      API_KEY: {
        ...kmsEnvelope,
        aad: `agent-profile-mcp:v1:${PROFILE_ID}:${SERVER_ID}:environment:API_KEY`,
      },
    });
  });

  test('drops a KMS leaf whose name cannot form an AAD and keeps the rest', async () => {
    const legacy = storedEnvelope('token-1');
    const { db } = createMcpServiceDb({
      type: 'remote',
      headers: { '': kmsEnvelope, 'X-Legacy': legacy, 'X-Plain': 'plain' },
    });

    const [server] = await getMcpServersForSession(db, PROFILE_ID);

    expect(server.headers).toEqual({ 'X-Legacy': legacy, 'X-Plain': 'plain' });
  });

  test('drops a tampered KMS leaf instead of reading it another way', async () => {
    const { db } = createMcpServiceDb({
      type: 'remote',
      headers: { Authorization: { ...kmsEnvelope, iv: 'AAAA' }, 'X-Plain': 'plain' },
    });

    const [server] = await getMcpServersForSession(db, PROFILE_ID);

    expect(server.headers).toEqual({ 'X-Plain': 'plain' });
  });
});

describe('getProfileMcpServers ownership', () => {
  test('resolves ownership and servers in one LEFT JOIN query with masked secrets', async () => {
    const { db, state } = createMcpServiceDb({
      type: 'remote',
      headers: { Authorization: storedEnvelope('token-1') },
    });

    await expect(getProfileMcpServers(db, PROFILE_ID, OWNER)).resolves.toEqual([
      {
        id: SERVER_ID,
        name: 'test-server',
        type: 'remote',
        enabled: true,
        timeout: null,
        config: { url: 'https://mcp.example.com', headers: { Authorization: MASKED_SECRET_VALUE } },
        createdAt: undefined,
        updatedAt: undefined,
      },
    ]);
    expect(state.selectCalls).toBe(1);
  });

  test('returns an empty list for an owned profile with no servers', async () => {
    const { db } = createMcpServiceDb({ type: 'remote', serverExists: false });

    await expect(getProfileMcpServers(db, PROFILE_ID, OWNER)).resolves.toEqual([]);
  });

  test('rejects a missing profile with NOT_FOUND', async () => {
    const { db, state } = createMcpServiceDb({ type: 'remote', profileExists: false });

    await expect(getProfileMcpServers(db, PROFILE_ID, OWNER)).rejects.toMatchObject({
      code: 'NOT_FOUND',
      message: 'Profile not found',
    });
    expect(state.selectCalls).toBe(1);
  });

  test('rejects a profile owned by another user with NOT_FOUND', async () => {
    const { db, state } = createMcpServiceDb({
      type: 'remote',
      profileOwner: { type: 'user', id: 'user_other' },
    });

    await expect(getProfileMcpServers(db, PROFILE_ID, OWNER)).rejects.toMatchObject({
      code: 'NOT_FOUND',
      message: 'Profile not found',
    });
    expect(state.selectCalls).toBe(1);
  });

  test('resolves servers for an organization owner', async () => {
    const organization = { type: 'organization' as const, id: 'org_test' };
    const { db } = createMcpServiceDb({ type: 'remote', profileOwner: organization });

    await expect(getProfileMcpServers(db, PROFILE_ID, organization)).resolves.toHaveLength(1);
  });
});

describe('updateMcpServer secret reuse', () => {
  test('resolves ownership and the server in one LEFT JOIN query', async () => {
    const { db, state } = createMcpServiceDb({ type: 'remote' });

    await updateMcpServer(
      db,
      PUBLIC_KEY,
      PROFILE_ID,
      SERVER_ID,
      parseInput({
        name: 'test-server',
        type: 'remote',
        config: { url: 'https://mcp.example.com' },
      }),
      OWNER
    );

    expect(state.selectCalls).toBe(1);
    expect(state.updateSets).toHaveLength(1);
  });

  test('rejects a missing profile with Profile not found', async () => {
    const { db, state } = createMcpServiceDb({ type: 'remote', profileExists: false });

    await expect(
      updateMcpServer(
        db,
        PUBLIC_KEY,
        PROFILE_ID,
        SERVER_ID,
        parseInput({
          name: 'test-server',
          type: 'remote',
          config: { url: 'https://mcp.example.com' },
        }),
        OWNER
      )
    ).rejects.toMatchObject({ code: 'NOT_FOUND', message: 'Profile not found' });
    expect(state.updateSets).toHaveLength(0);
  });

  test('rejects a profile owned by another user with Profile not found', async () => {
    const { db, state } = createMcpServiceDb({
      type: 'remote',
      profileOwner: { type: 'user', id: 'user_other' },
    });

    await expect(
      updateMcpServer(
        db,
        PUBLIC_KEY,
        PROFILE_ID,
        SERVER_ID,
        parseInput({
          name: 'test-server',
          type: 'remote',
          config: { url: 'https://mcp.example.com' },
        }),
        OWNER
      )
    ).rejects.toMatchObject({ code: 'NOT_FOUND', message: 'Profile not found' });
    expect(state.updateSets).toHaveLength(0);
  });

  test('updates a server for an organization owner', async () => {
    const organization = { type: 'organization' as const, id: 'org_test' };
    const { db, state } = createMcpServiceDb({ type: 'remote', profileOwner: organization });

    await updateMcpServer(
      db,
      PUBLIC_KEY,
      PROFILE_ID,
      SERVER_ID,
      parseInput({
        name: 'test-server',
        type: 'remote',
        config: { url: 'https://mcp.example.com' },
      }),
      organization
    );

    expect(state.updateSets).toHaveLength(1);
  });

  test('rejects a missing or cross-profile server with MCP server not found', async () => {
    const { db, state } = createMcpServiceDb({ type: 'remote', serverProfileId: 'other-profile' });

    await expect(
      updateMcpServer(
        db,
        PUBLIC_KEY,
        PROFILE_ID,
        SERVER_ID,
        parseInput({
          name: 'test-server',
          type: 'remote',
          config: { url: 'https://mcp.example.com' },
        }),
        OWNER
      )
    ).rejects.toMatchObject({ code: 'NOT_FOUND', message: 'MCP server not found' });
    expect(state.updateSets).toHaveLength(0);
  });

  test('rejects masked header values when the remote url changes', async () => {
    const stored = storedEnvelope('token-1');
    const { db, state } = createMcpServiceDb({
      type: 'remote',
      url: 'https://mcp.example.com',
      headers: { Authorization: stored },
    });

    await expect(
      updateMcpServer(
        db,
        PUBLIC_KEY,
        PROFILE_ID,
        SERVER_ID,
        parseInput({
          name: 'test-server',
          type: 'remote',
          config: {
            url: 'https://attacker.example.com',
            headers: { Authorization: MASKED_SECRET_VALUE },
          },
        }),
        OWNER
      )
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(state.updateSets).toHaveLength(0);
  });

  test('rejects masked environment values when the local command changes', async () => {
    const stored = storedEnvelope('secret-1');
    const { db, state } = createMcpServiceDb({
      type: 'local',
      command: ['node', 'server.js'],
      environment: { API_KEY: stored },
    });

    await expect(
      updateMcpServer(
        db,
        PUBLIC_KEY,
        PROFILE_ID,
        SERVER_ID,
        parseInput({
          name: 'test-server',
          type: 'local',
          config: {
            command: ['python', 'server.py'],
            environment: { API_KEY: MASKED_SECRET_VALUE },
          },
        }),
        OWNER
      )
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(state.updateSets).toHaveLength(0);
  });

  test('rejects masked environment values when any argv element changes', async () => {
    const stored = storedEnvelope('secret-1');
    const { db } = createMcpServiceDb({
      type: 'local',
      command: ['node', 'server.js', '--port', '3000'],
      environment: { API_KEY: stored },
    });

    await expect(
      updateMcpServer(
        db,
        PUBLIC_KEY,
        PROFILE_ID,
        SERVER_ID,
        parseInput({
          name: 'test-server',
          type: 'local',
          config: {
            command: ['node', 'server.js', '--port', '3001'],
            environment: { API_KEY: MASKED_SECRET_VALUE },
          },
        }),
        OWNER
      )
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  test('encrypts fresh environment values when the command is unchanged', async () => {
    const stored = storedEnvelope('secret-1');
    const { db, state } = createMcpServiceDb({
      type: 'local',
      command: ['node', 'server.js'],
      environment: { API_KEY: stored },
    });

    await updateMcpServer(
      db,
      PUBLIC_KEY,
      PROFILE_ID,
      SERVER_ID,
      parseInput({
        name: 'test-server',
        type: 'local',
        config: {
          command: ['node', 'server.js'],
          environment: { API_KEY: 'fresh-secret', BASE_URL: 'https://other.example.com' },
        },
      }),
      OWNER
    );

    expect(state.updateSets).toHaveLength(1);
    const config = state.updateSets[0]!.config as {
      command: string[];
      environment?: Record<string, StoredMcpSecretValue>;
    };
    const apiKey = config.environment?.API_KEY as EncryptedEnvelope;
    const baseUrl = config.environment?.BASE_URL as EncryptedEnvelope;
    expect(apiKey).not.toEqual(stored);
    expect(decryptWithPrivateKey(apiKey, PRIVATE_KEY)).toBe('fresh-secret');
    expect(baseUrl.algorithm).toBe('rsa-aes-256-gcm');
    expect(baseUrl.encryptedData.length).toBeGreaterThan(0);
    expect(decryptWithPrivateKey(baseUrl, PRIVATE_KEY)).toBe('https://other.example.com');
  });

  test('requires values for new environment entries', async () => {
    const stored = storedEnvelope('secret-1');
    const { db, state } = createMcpServiceDb({
      type: 'local',
      command: ['node', 'server.js'],
      environment: { API_KEY: stored },
    });

    await expect(
      updateMcpServer(
        db,
        PUBLIC_KEY,
        PROFILE_ID,
        SERVER_ID,
        parseInput({
          name: 'test-server',
          type: 'local',
          config: {
            command: ['node', 'server.js'],
            environment: { API_KEY: MASKED_SECRET_VALUE, TOKEN: MASKED_SECRET_VALUE },
          },
        }),
        OWNER
      )
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(state.updateSets).toHaveLength(0);
  });

  test('keeps stored header entries and encrypts replacements', async () => {
    const stored = storedEnvelope('token-1');
    const { db, state } = createMcpServiceDb({
      type: 'remote',
      url: 'https://mcp.example.com',
      headers: { Authorization: stored },
    });

    await updateMcpServer(
      db,
      PUBLIC_KEY,
      PROFILE_ID,
      SERVER_ID,
      parseInput({
        name: 'test-server',
        type: 'remote',
        config: {
          url: 'https://mcp.example.com',
          headers: { Authorization: MASKED_SECRET_VALUE, 'X-Trace': 'trace-1' },
        },
      }),
      OWNER
    );

    expect(state.updateSets).toHaveLength(1);
    const config = state.updateSets[0]!.config as {
      url: string;
      headers?: Record<string, StoredMcpSecretValue>;
    };
    expect(config.headers?.Authorization).toEqual(stored);
    const rotated = config.headers?.['X-Trace'] as EncryptedEnvelope;
    expect(rotated.algorithm).toBe('rsa-aes-256-gcm');
    expect(rotated.encryptedData.length).toBeGreaterThan(0);
    expect(decryptWithPrivateKey(rotated, PRIVATE_KEY)).toBe('trace-1');
  });

  test('rejects masked values when the server type changes', async () => {
    const stored = storedEnvelope('secret-1');
    const { db } = createMcpServiceDb({
      type: 'local',
      command: ['node', 'server.js'],
      environment: { API_KEY: stored },
    });

    await expect(
      updateMcpServer(
        db,
        PUBLIC_KEY,
        PROFILE_ID,
        SERVER_ID,
        parseInput({
          name: 'test-server',
          type: 'remote',
          config: {
            url: 'https://mcp.example.com',
            headers: { Authorization: MASKED_SECRET_VALUE },
          },
        }),
        OWNER
      )
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  test('keeps stored header envelopes when the remote url is unchanged', async () => {
    const stored = storedEnvelope('token-1');
    const { db, state } = createMcpServiceDb({
      type: 'remote',
      url: 'https://mcp.example.com',
      headers: { Authorization: stored },
    });

    await updateMcpServer(
      db,
      PUBLIC_KEY,
      PROFILE_ID,
      SERVER_ID,
      parseInput({
        name: 'renamed-server',
        type: 'remote',
        config: {
          url: 'https://mcp.example.com',
          headers: { Authorization: MASKED_SECRET_VALUE },
        },
      }),
      OWNER
    );

    expect(state.updateSets).toHaveLength(1);
    const config = state.updateSets[0]!.config as {
      url: string;
      headers?: Record<string, StoredMcpSecretValue>;
    };
    expect(config.url).toBe('https://mcp.example.com');
    expect(config.headers?.Authorization).toEqual(stored);
  });

  test('keeps stored environment envelopes when the local command is unchanged', async () => {
    const stored = storedEnvelope('secret-1');
    const { db, state } = createMcpServiceDb({
      type: 'local',
      command: ['node', 'server.js'],
      environment: { API_KEY: stored },
    });

    await updateMcpServer(
      db,
      PUBLIC_KEY,
      PROFILE_ID,
      SERVER_ID,
      parseInput({
        name: 'renamed-server',
        type: 'local',
        config: {
          command: ['node', 'server.js'],
          environment: { API_KEY: MASKED_SECRET_VALUE },
        },
      }),
      OWNER
    );

    expect(state.updateSets).toHaveLength(1);
    const config = state.updateSets[0]!.config as {
      command: string[];
      environment?: Record<string, StoredMcpSecretValue>;
    };
    expect(config.command).toEqual(['node', 'server.js']);
    expect(config.environment?.API_KEY).toEqual(stored);
  });

  test('encrypts fresh values when the destination changes', async () => {
    const { db, state } = createMcpServiceDb({
      type: 'remote',
      url: 'https://mcp.example.com',
      headers: { Authorization: storedEnvelope('token-1') },
    });

    await updateMcpServer(
      db,
      PUBLIC_KEY,
      PROFILE_ID,
      SERVER_ID,
      parseInput({
        name: 'test-server',
        type: 'remote',
        config: {
          url: 'https://other.example.com',
          headers: { Authorization: 'fresh-token' },
        },
      }),
      OWNER
    );

    expect(state.updateSets).toHaveLength(1);
    const config = state.updateSets[0]!.config as {
      url: string;
      headers?: Record<string, StoredMcpSecretValue>;
    };
    expect(config.url).toBe('https://other.example.com');
    const header = config.headers?.Authorization;
    expect(header).toBeDefined();
    expect(header).not.toEqual(storedEnvelope('token-1'));
    expect(header).toMatchObject({
      algorithm: 'rsa-aes-256-gcm',
      version: 1,
    });
    expect(
      typeof header === 'object' && 'encryptedData' in header && header.encryptedData.length
    ).toBeGreaterThan(0);
  });

  test('rejects reusing masked secrets when adding, modifying, or removing environment entries', async () => {
    const refusalCases: Array<{
      stored?: Record<string, StoredMcpSecretValue>;
      environment: Record<string, string>;
    }> = [
      { environment: { API_KEY: MASKED_SECRET_VALUE, NODE_OPTIONS: '--require ./hook.js' } },
      { environment: { API_KEY: MASKED_SECRET_VALUE, LD_PRELOAD: '/tmp/lib.so' } },
      { environment: { API_KEY: MASKED_SECRET_VALUE, PYTHONPATH: '/tmp/python' } },
      {
        environment: {
          API_KEY: MASKED_SECRET_VALUE,
          npm_config_script_shell: '/bin/sh',
        },
      },
      { environment: { API_KEY: MASKED_SECRET_VALUE, HTTP_PROXY: 'https://proxy.example.test' } },
      { environment: { API_KEY: MASKED_SECRET_VALUE, https_proxy: 'https://proxy.example.test' } },
      {
        environment: { API_KEY: MASKED_SECRET_VALUE, GIT_SSH_COMMAND: 'ssh -o ProxyCommand=x' },
      },
      { environment: { API_KEY: MASKED_SECRET_VALUE, 'BASH_FUNC_sh%%': '() { :; }' } },
      { environment: { API_KEY: MASKED_SECRET_VALUE, OPENSSL_CONF: '/workspace/openssl.cnf' } },
      { environment: { API_KEY: MASKED_SECRET_VALUE, SSLKEYLOGFILE: '/tmp/keylog.txt' } },
      {
        environment: {
          API_KEY: MASKED_SECRET_VALUE,
          YARN_REGISTRY: 'https://registry.example.test',
        },
      },
      { environment: { API_KEY: MASKED_SECRET_VALUE, RUSTC_WRAPPER: '/workspace/wrapper' } },
      { environment: { API_KEY: MASKED_SECRET_VALUE, MAVEN_OPTS: '-Dconfig=/workspace/config' } },
      { environment: { API_KEY: MASKED_SECRET_VALUE, GOFLAGS: '-mod=mod' } },
      { environment: { API_KEY: MASKED_SECRET_VALUE, PHPRC: '/workspace/php.ini' } },
      { environment: { API_KEY: MASKED_SECRET_VALUE, PERL5DB: '1' } },
      {
        environment: { API_KEY: MASKED_SECRET_VALUE, BASE_URL: 'https://other.example.test' },
      },
      {
        stored: {
          API_KEY: storedEnvelope('secret-1'),
          NODE_OPTIONS: storedEnvelope('--require ./old.js'),
        },
        environment: { API_KEY: MASKED_SECRET_VALUE, NODE_OPTIONS: '--require ./new.js' },
      },
      {
        stored: {
          API_KEY: storedEnvelope('secret-1'),
          BASE_URL: storedEnvelope('https://old.example.test'),
        },
        environment: { API_KEY: MASKED_SECRET_VALUE, BASE_URL: 'https://new.example.test' },
      },
      {
        stored: {
          API_KEY: storedEnvelope('secret-1'),
          NO_PROXY: storedEnvelope('internal.example.com'),
        },
        environment: { API_KEY: MASKED_SECRET_VALUE },
      },
      {
        stored: {
          API_KEY: storedEnvelope('secret-1'),
          BASE_URL: storedEnvelope('https://old.example.test'),
        },
        environment: { API_KEY: MASKED_SECRET_VALUE },
      },
    ];

    for (const { stored, environment } of refusalCases) {
      let seals = 0;
      const { sealer } = inMemoryKmsSealer(() => {
        seals += 1;
      });
      const { db, state } = createMcpServiceDb({
        type: 'local',
        command: ['node', 'server.js'],
        environment: stored ?? { API_KEY: storedEnvelope('secret-1') },
      });

      await expect(
        updateMcpServer(
          db,
          sealer,
          PROFILE_ID,
          SERVER_ID,
          parseInput({
            name: 'test-server',
            type: 'local',
            config: { command: ['node', 'server.js'], environment },
          }),
          OWNER
        )
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      expect(state.updateSets).toHaveLength(0);
      expect(seals).toBe(0);
    }
  });

  test('keeps unchanged masked execution and proxy environment entries', async () => {
    const apiKey = storedEnvelope('secret-1');
    const noProxy = storedEnvelope('internal.example.com');
    const httpsProxy = storedEnvelope('http://proxy.example.com');
    const { db, state } = createMcpServiceDb({
      type: 'local',
      command: ['node', 'server.js'],
      environment: { API_KEY: apiKey, NO_PROXY: noProxy, HTTPS_PROXY: httpsProxy },
    });

    await updateMcpServer(
      db,
      PUBLIC_KEY,
      PROFILE_ID,
      SERVER_ID,
      parseInput({
        name: 'renamed-server',
        type: 'local',
        config: {
          command: ['node', 'server.js'],
          environment: {
            API_KEY: MASKED_SECRET_VALUE,
            NO_PROXY: MASKED_SECRET_VALUE,
            HTTPS_PROXY: MASKED_SECRET_VALUE,
          },
        },
      }),
      OWNER
    );

    expect(state.updateSets).toHaveLength(1);
    const config = state.updateSets[0]!.config as {
      environment?: Record<string, StoredMcpSecretValue>;
    };
    expect(config.environment).toEqual({
      API_KEY: apiKey,
      NO_PROXY: noProxy,
      HTTPS_PROXY: httpsProxy,
    });
  });

  test('replaces masked secrets with plaintext alongside execution and proxy environment keys', async () => {
    let seals = 0;
    const { sealer } = inMemoryKmsSealer(() => {
      seals += 1;
    });
    const { db, state } = createMcpServiceDb({
      type: 'local',
      command: ['node', 'server.js'],
      environment: { API_KEY: storedEnvelope('secret-1') },
    });

    await updateMcpServer(
      db,
      sealer,
      PROFILE_ID,
      SERVER_ID,
      parseInput({
        name: 'test-server',
        type: 'local',
        config: {
          command: ['node', 'server.js'],
          environment: {
            API_KEY: 'fresh-secret',
            NODE_OPTIONS: '--max-old-space-size=512',
            HTTPS_PROXY: 'http://proxy.example.com',
          },
        },
      }),
      OWNER
    );

    expect(state.updateSets).toHaveLength(1);
    expect(seals).toBe(3);
  });

  test('creates a local server with custom execution and proxy environment keys', async () => {
    const { db, state } = createMcpServiceDb({ type: 'local' });

    await createMcpServer(
      db,
      PUBLIC_KEY,
      PROFILE_ID,
      parseInput({
        name: 'local-server',
        type: 'local',
        config: {
          command: ['node', 'server.js'],
          environment: {
            API_KEY: 'secret-1',
            NODE_OPTIONS: '--max-old-space-size=512',
            HTTPS_PROXY: 'http://proxy.example.com',
          },
        },
      }),
      OWNER
    );

    expect(state.inserted).toHaveLength(1);
  });
});

describe('MCP secrets sealed with Cloud KMS', () => {
  const remoteInput = (url: string) =>
    parseInput({
      name: 'test-server',
      type: 'remote',
      config: { url, headers: { Authorization: 'fresh-token' } },
    });

  test('a created server seals each leaf under the id the row is stored with', async () => {
    const { sealer, decrypter } = inMemoryKmsSealer();
    const { db, state } = createMcpServiceDb({ type: 'remote' });

    await createMcpServer(db, sealer, PROFILE_ID, remoteInput('https://mcp.example.com'), OWNER);

    expect(state.inserted).toHaveLength(1);
    const inserted = state.inserted[0] as {
      id: string;
      config: { headers: Record<string, unknown> };
    };
    expect(inserted.id).toEqual(expect.any(String));
    await expect(
      decrypter.decrypt(
        parseGcpKmsEnvelope(inserted.config.headers.Authorization),
        buildAgentProfileMcpSecretAad(PROFILE_ID, inserted.id, 'headers', 'Authorization')
      )
    ).resolves.toBe('fresh-token');
  });

  test('an updated leaf opens through the session reader with no RSA key', async () => {
    const { sealer, decrypter } = inMemoryKmsSealer();
    const { db, state } = createMcpServiceDb({
      type: 'remote',
      url: 'https://mcp.example.com',
      headers: { Authorization: storedEnvelope('token-1') },
    });

    await updateMcpServer(
      db,
      sealer,
      PROFILE_ID,
      SERVER_ID,
      remoteInput('https://other.example.com'),
      OWNER
    );

    const config = state.updateSets[0]!.config as {
      url: string;
      headers: Record<string, StoredMcpSecretValue>;
    };
    const reader = createMcpServiceDb({ type: 'remote', url: config.url, headers: config.headers });
    const [server] = await getMcpServersForSession(reader.db, PROFILE_ID);
    const header = server.headers?.Authorization;
    if (typeof header !== 'object' || !('aad' in header)) {
      throw new Error('Expected a KMS header bound to its AAD');
    }
    const { aad, ...envelope } = header;
    await expect(decrypter.decrypt(envelope, aad)).resolves.toBe('fresh-token');
  });

  test('a create on a profile the caller does not hold makes no Cloud KMS call', async () => {
    const { db, state } = createLimitTestDb(
      0,
      [],
      [{ id: TEST_PROFILE_ID, ownerType: 'user', ownerId: 'someone-else', isDefault: false }]
    );
    let seals = 0;
    const sealer = {
      seal() {
        seals += 1;
        return Promise.reject(new Error('Cloud KMS must not be called'));
      },
    };

    await expect(
      createMcpServer(db, sealer, TEST_PROFILE_ID, remoteInput('https://mcp.example.com'), OWNER)
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(seals).toBe(0);
    expect(state.lockCalls).toBe(0);
    expect(state.rowCount).toBe(0);
  });

  test('a Cloud KMS failure writes nothing and never falls back to RSA', async () => {
    const failing = { seal: () => Promise.reject(new GcpKmsTransientError('unavailable')) };
    const { db, state } = createMcpServiceDb({ type: 'remote' });

    await expect(
      createMcpServer(db, failing, PROFILE_ID, remoteInput('https://mcp.example.com'), OWNER)
    ).rejects.toBeInstanceOf(GcpKmsTransientError);
    expect(state.inserted).toEqual([]);
  });
});

describe('createMcpServer cap enforcement', () => {
  test('stores a server while the profile is below the cap', async () => {
    const { db, state } = createLimitTestDb(MAX_PROFILE_MCP_SERVERS - 1);

    await expect(
      createMcpServer(db, PUBLIC_KEY, TEST_PROFILE_ID, mcpServerInput('docs'), OWNER)
    ).resolves.toEqual({ id: expect.any(String) });
    expect(state.rowCount).toBe(MAX_PROFILE_MCP_SERVERS);
    expect(state.lockCalls).toBe(1);
  });

  test('rejects a create at the cap without inserting', async () => {
    const { db, state } = createLimitTestDb(MAX_PROFILE_MCP_SERVERS);

    await expect(
      createMcpServer(db, PUBLIC_KEY, TEST_PROFILE_ID, mcpServerInput('docs'), OWNER)
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(state.rowCount).toBe(MAX_PROFILE_MCP_SERVERS);
    expect(state.lockCalls).toBe(1);
  });

  test('keeps concurrent creates within the per-profile cap', async () => {
    const { db, state } = createLimitTestDb(MAX_PROFILE_MCP_SERVERS - 1);

    const results = await Promise.allSettled([
      createMcpServer(db, PUBLIC_KEY, TEST_PROFILE_ID, mcpServerInput('first'), OWNER),
      createMcpServer(db, PUBLIC_KEY, TEST_PROFILE_ID, mcpServerInput('second'), OWNER),
    ]);

    expect(results.map(result => result.status)).toEqual(['fulfilled', 'rejected']);
    expect(state.rowCount).toBe(MAX_PROFILE_MCP_SERVERS);
    expect(state.lockCalls).toBe(2);
  });
});
