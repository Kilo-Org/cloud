import type * as NodeCrypto from 'node:crypto';
import { createPrivateKey, generateKeyPairSync } from 'node:crypto';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as Zod from 'zod';
import {
  MAX_MCP_VALIDATION_MESSAGE_LENGTH,
  McpConfigurationError,
  MCP_PRIVATE_KEY_CACHE_MAX,
  MCP_PRIVATE_KEY_CACHE_TTL_MS,
  clearMcpPrivateKeyCache,
  materializeMcpServers,
  mcpConfigurationFailureReason,
  openMcpServers,
  mcpValidationMessage,
  parseSessionAttachMcpServers,
  sessionAttachMcpValidationReason,
  type CliMcpServer,
} from './mcp-config.js';
import { buildAgentProfileMcpSecretAad } from '@kilocode/encryption';
import { encryptWithPublicKey } from './utils/encryption.js';
import { cloudAgentEnvelopeKeys, type EnvelopeKeys } from './kms-envelope.js';
import type { MCPServerConfig } from './persistence/types.js';
import { fakeKmsBinding } from '../test/helpers/fake-kms.js';
import {
  MAX_MCP_COMMAND_ARGS,
  MAX_MCP_COMMAND_ARG_LENGTH,
  MAX_MCP_ENV_OR_HEADERS_PER_SERVER,
  MAX_MCP_ENV_OR_HEADER_KEY_LENGTH,
  MAX_MCP_REMOTE_URL_LENGTH,
  MAX_MCP_SECRET_VALUE_LENGTH,
  MAX_MCP_SERVERS,
  MAX_MCP_SERVER_NAME_LENGTH,
  MAX_MCP_TIMEOUT_MS,
} from './shared/prepare-session-limits.js';

vi.mock('node:crypto', async importOriginal => {
  const actual = await importOriginal<typeof NodeCrypto>();
  return {
    ...actual,
    createPrivateKey: vi.fn(actual.createPrivateKey),
  };
});

const schemaConstructions = vi.hoisted(() => ({ count: 0 }));

vi.mock('zod', async importOriginal => {
  const actual = await importOriginal<typeof Zod>();
  const countConstruction =
    (fn: (...args: unknown[]) => unknown) =>
    (...args: unknown[]) => {
      schemaConstructions.count += 1;
      return fn(...args);
    };
  return {
    ...actual,
    z: {
      ...actual.z,
      object: countConstruction(actual.z.object as unknown as (...args: unknown[]) => unknown),
    },
  } as unknown as typeof actual;
});

function keyPair(modulusLength = 2048) {
  return generateKeyPairSync('rsa', {
    modulusLength,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
}

let publicKey: string;
let privateKey: string;
let wrongPrivateKey: string;

beforeAll(() => {
  ({ publicKey, privateKey } = keyPair());
  ({ privateKey: wrongPrivateKey } = keyPair());
});

beforeEach(() => {
  clearMcpPrivateKeyCache();
  vi.mocked(createPrivateKey).mockClear();
  schemaConstructions.count = 0;
});

function reasonFor(mcp: Record<string, unknown>): string {
  const parsed = parseSessionAttachMcpServers(mcp as Record<string, CliMcpServer>);
  if (parsed.success) throw new Error('expected validation to fail');
  return parsed.reason;
}

function legacyKeys(privateKeyPem: string | undefined): EnvelopeKeys {
  return cloudAgentEnvelopeKeys({ AGENT_ENV_VARS_PRIVATE_KEY: privateKeyPem }, 'cloud-agent-env');
}

async function materialize(
  servers: Record<string, MCPServerConfig>,
  privateKeyPem: string | undefined
): Promise<Record<string, CliMcpServer>> {
  return materializeMcpServers(await openMcpServers(servers, legacyKeys(privateKeyPem)));
}

async function failure(promise: Promise<unknown>): Promise<McpConfigurationError> {
  const error = await promise.then(
    () => undefined,
    (rejection: unknown) => rejection
  );
  if (!(error instanceof McpConfigurationError)) throw new Error('expected an MCP failure');
  return error;
}

describe('materializeMcpServers', () => {
  it('decrypts encrypted headers and passes plain values through', async () => {
    const materialized = await materialize(
      {
        github: {
          type: 'remote',
          url: 'https://mcp.example.com/github',
          headers: {
            'X-Plain': 'plain',
            Authorization: encryptWithPublicKey('secret-header', publicKey),
          },
        },
      },
      privateKey
    );
    expect(materialized).toEqual({
      github: {
        type: 'remote',
        url: 'https://mcp.example.com/github',
        headers: { 'X-Plain': 'plain', Authorization: 'secret-header' },
      },
    });
  });

  it('never parses a key for plaintext-only or empty configurations', async () => {
    expect(await materialize({}, 'not-a-pem')).toEqual({});
    expect(
      await materialize(
        {
          local: {
            type: 'local',
            command: ['node'],
            environment: { PLAIN: 'value' },
          },
          remote: {
            type: 'remote',
            url: 'https://mcp.example.com/x',
            headers: { 'X-Plain': 'value' },
          },
        },
        'not-a-pem'
      )
    ).toEqual({
      local: {
        type: 'local',
        command: ['node'],
        environment: { PLAIN: 'value' },
      },
      remote: {
        type: 'remote',
        url: 'https://mcp.example.com/x',
        headers: { 'X-Plain': 'value' },
      },
    });
    expect(
      materializeMcpServers({
        local: { type: 'local', command: ['node'], environment: { PLAIN: 'value' } },
      })
    ).toEqual({
      local: { type: 'local', command: ['node'], environment: { PLAIN: 'value' } },
    });
    expect(vi.mocked(createPrivateKey)).not.toHaveBeenCalled();
  });

  it('parses the key once across servers and secrets and reuses it across calls', async () => {
    const encrypted = encryptWithPublicKey('secret', publicKey);
    const servers = {
      github: {
        type: 'remote' as const,
        url: 'https://mcp.example.com/github',
        headers: { Authorization: encrypted, 'X-Other': encrypted },
      },
      local: {
        type: 'local' as const,
        command: ['node'],
        environment: { TOKEN: encrypted, PLAIN: 'value' },
      },
    };
    const expected = {
      github: {
        type: 'remote',
        url: 'https://mcp.example.com/github',
        headers: { Authorization: 'secret', 'X-Other': 'secret' },
      },
      local: {
        type: 'local',
        command: ['node'],
        environment: { TOKEN: 'secret', PLAIN: 'value' },
      },
    };
    expect(await materialize(servers, privateKey)).toEqual(expected);
    expect(vi.mocked(createPrivateKey)).toHaveBeenCalledTimes(1);

    expect(await materialize(servers, privateKey)).toEqual(expected);
    expect(vi.mocked(createPrivateKey)).toHaveBeenCalledTimes(1);

    clearMcpPrivateKeyCache();
    expect(await materialize(servers, privateKey)).toEqual(expected);
    expect(vi.mocked(createPrivateKey)).toHaveBeenCalledTimes(2);
  });

  it('expires cached keys after the TTL', async () => {
    let now = 1_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const servers = {
      github: {
        type: 'remote' as const,
        url: 'https://mcp.example.com/github',
        headers: { Authorization: encryptWithPublicKey('secret', publicKey) },
      },
    };
    try {
      await materialize(servers, privateKey);
      expect(vi.mocked(createPrivateKey)).toHaveBeenCalledTimes(1);
      now += MCP_PRIVATE_KEY_CACHE_TTL_MS - 1;
      await materialize(servers, privateKey);
      expect(vi.mocked(createPrivateKey)).toHaveBeenCalledTimes(1);
      now += 1;
      await materialize(servers, privateKey);
      expect(vi.mocked(createPrivateKey)).toHaveBeenCalledTimes(2);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('evicts the least recently used key when the cache is full', async () => {
    const entries = Array.from({ length: MCP_PRIVATE_KEY_CACHE_MAX + 1 }, (_, index) => {
      const pair = keyPair(1024);
      return {
        privateKey: pair.privateKey,
        servers: {
          server: {
            type: 'remote' as const,
            url: 'https://mcp.example.com/x',
            headers: { Authorization: encryptWithPublicKey(`value-${index}`, pair.publicKey) },
          },
        },
      };
    });
    const run = (index: number) => materialize(entries[index]!.servers, entries[index]!.privateKey);

    for (let index = 0; index < MCP_PRIVATE_KEY_CACHE_MAX; index++) await run(index);
    expect(vi.mocked(createPrivateKey)).toHaveBeenCalledTimes(MCP_PRIVATE_KEY_CACHE_MAX);
    await run(0);
    expect(vi.mocked(createPrivateKey)).toHaveBeenCalledTimes(MCP_PRIVATE_KEY_CACHE_MAX);
    await run(MCP_PRIVATE_KEY_CACHE_MAX);
    expect(vi.mocked(createPrivateKey)).toHaveBeenCalledTimes(MCP_PRIVATE_KEY_CACHE_MAX + 1);
    await run(0);
    expect(vi.mocked(createPrivateKey)).toHaveBeenCalledTimes(MCP_PRIVATE_KEY_CACHE_MAX + 1);
    await run(1);
    expect(vi.mocked(createPrivateKey)).toHaveBeenCalledTimes(MCP_PRIVATE_KEY_CACHE_MAX + 2);
  });

  it('does not cache malformed keys and keeps valid keys after failed decryptions', async () => {
    const servers = {
      github: {
        type: 'remote' as const,
        url: 'https://mcp.example.com/github',
        headers: { Authorization: encryptWithPublicKey('secret', publicKey) },
      },
    };
    await expect(materialize(servers, 'not-a-pem')).rejects.toThrow(McpConfigurationError);
    expect(vi.mocked(createPrivateKey)).toHaveBeenCalledTimes(1);

    await expect(materialize(servers, wrongPrivateKey)).rejects.toThrow(McpConfigurationError);
    expect(vi.mocked(createPrivateKey)).toHaveBeenCalledTimes(2);

    const invalidEnvelopeServers = {
      github: {
        type: 'remote' as const,
        url: 'https://mcp.example.com/github',
        headers: {
          Authorization: {
            algorithm: 'rsa-aes-256-gcm' as const,
            version: 1 as const,
            encryptedData: 'AA==',
            encryptedDEK: 'AA==',
          },
        },
      },
    };
    await expect(materialize(invalidEnvelopeServers, privateKey)).rejects.toThrow(
      McpConfigurationError
    );
    expect(vi.mocked(createPrivateKey)).toHaveBeenCalledTimes(3);

    expect(await materialize(servers, privateKey)).toEqual({
      github: {
        type: 'remote',
        url: 'https://mcp.example.com/github',
        headers: { Authorization: 'secret' },
      },
    });
    expect(vi.mocked(createPrivateKey)).toHaveBeenCalledTimes(3);
  });

  it('reports a static, name-free reason for each decryption failure', async () => {
    const servers = {
      github: {
        type: 'remote' as const,
        url: 'https://mcp.example.com/github',
        headers: { Authorization: encryptWithPublicKey('secret', publicKey) },
      },
    };
    const noKey = await failure(materialize(servers, undefined));
    expect(noKey.code).toBe('key_unavailable');
    expect(noKey.message).toBe(
      'MCP server "github" headers cannot be decrypted because the worker decryption key is unavailable'
    );
    expect(mcpConfigurationFailureReason(noKey)).not.toContain('github');

    const emptyKey = await failure(materialize(servers, ''));
    expect(emptyKey.code).toBe('key_unavailable');

    const wrongKey = await failure(materialize(servers, wrongPrivateKey));
    expect(wrongKey.code).toBe('invalid_encrypted_value');
    expect(mcpConfigurationFailureReason(wrongKey)).not.toContain('github');
  });

  it('refuses to shape an envelope that was never opened', () => {
    expect(() =>
      materializeMcpServers({
        github: {
          type: 'remote',
          url: 'https://mcp.example.com/github',
          headers: { Authorization: encryptWithPublicKey('secret', publicKey) },
        },
      })
    ).toThrow(McpConfigurationError);
  });
});

describe('KMS MCP leaves', () => {
  const profileId = '11111111-1111-4111-8111-111111111111';
  const serverId = '22222222-2222-4222-8222-222222222222';
  const aad = buildAgentProfileMcpSecretAad(profileId, serverId, 'headers', 'Authorization');

  function kmsKeys(binding: ReturnType<typeof fakeKmsBinding>['binding']): EnvelopeKeys {
    return cloudAgentEnvelopeKeys({ KMS_GCP: binding }, 'cloud-agent-env');
  }

  it('opens a KMS leaf with its leaf AAD next to a plaintext header', async () => {
    const kms = fakeKmsBinding();
    const envelope = await kms.seal('cloud-agent-env', 'kms-header', aad);
    const servers: Record<string, MCPServerConfig> = {
      github: {
        type: 'remote',
        url: 'https://mcp.example.com/github',
        headers: { Authorization: { ...envelope, aad }, 'X-Plain': 'plain' },
      },
    };

    expect(materializeMcpServers(await openMcpServers(servers, kmsKeys(kms.binding)))).toEqual({
      github: {
        type: 'remote',
        url: 'https://mcp.example.com/github',
        headers: { Authorization: 'kms-header', 'X-Plain': 'plain' },
      },
    });
    expect(vi.mocked(createPrivateKey)).not.toHaveBeenCalled();
  });

  it('refuses a KMS leaf carried under another leaf AAD', async () => {
    const kms = fakeKmsBinding();
    const envelope = await kms.seal('cloud-agent-env', 'kms-header', aad);
    const moved = buildAgentProfileMcpSecretAad(profileId, serverId, 'headers', 'X-Other');
    const error = await failure(
      openMcpServers(
        {
          github: {
            type: 'remote',
            url: 'https://mcp.example.com/github',
            headers: { 'X-Other': { ...envelope, aad: moved } },
          },
        },
        kmsKeys(kms.binding)
      )
    );
    expect(error.code).toBe('invalid_encrypted_value');
  });

  it('refuses a tampered KMS leaf without falling back to RSA', async () => {
    const kms = fakeKmsBinding();
    const envelope = await kms.seal('cloud-agent-env', 'kms-header', aad);
    const error = await failure(
      openMcpServers(
        {
          github: {
            type: 'remote',
            url: 'https://mcp.example.com/github',
            headers: { Authorization: { ...envelope, aad, iv: 'AAAA' } },
          },
        },
        kmsKeys(kms.binding)
      )
    );
    expect(error.code).toBe('invalid_encrypted_value');
  });

  it('reports a KMS leaf without the KMS binding as a missing key', async () => {
    const kms = fakeKmsBinding();
    const envelope = await kms.seal('cloud-agent-env', 'kms-header', aad);
    const error = await failure(
      openMcpServers(
        {
          github: {
            type: 'remote',
            url: 'https://mcp.example.com/github',
            headers: { Authorization: { ...envelope, aad } },
          },
        },
        legacyKeys(privateKey)
      )
    );
    expect(error.code).toBe('key_unavailable');
  });
});

describe('parseSessionAttachMcpServers reasons', () => {
  it('reuses the module-scoped payload schema across validations', () => {
    expect(schemaConstructions.count).toBe(0);
    parseSessionAttachMcpServers({});
    parseSessionAttachMcpServers({ local: { type: 'local', command: ['node'] } });
    expect(schemaConstructions.count).toBe(0);
  });
  const remote = (extra: Record<string, unknown> = {}) => ({
    type: 'remote',
    url: 'https://mcp.example.com/x',
    ...extra,
  });

  it('accepts an empty command argument', () => {
    expect(
      parseSessionAttachMcpServers({ local: { type: 'local', command: ['node', '-e', ''] } })
    ).toEqual({ success: true, data: { local: { type: 'local', command: ['node', '-e', ''] } } });
  });

  it('maps the server-count limit', () => {
    const servers = Object.fromEntries(
      Array.from({ length: MAX_MCP_SERVERS + 1 }, (_, index) => [`server-${index}`, remote()])
    );
    expect(reasonFor(servers)).toBe(
      `Invalid session.attach payload: A session can have at most ${MAX_MCP_SERVERS} MCP servers`
    );
  });

  it('maps the entry-count limit', () => {
    const headers = Object.fromEntries(
      Array.from({ length: MAX_MCP_ENV_OR_HEADERS_PER_SERVER + 1 }, (_, index) => [
        `H${index}`,
        'v',
      ])
    );
    expect(reasonFor({ remote: remote({ headers }) })).toBe(
      `Invalid session.attach payload: An MCP server can have at most ${MAX_MCP_ENV_OR_HEADERS_PER_SERVER} environment variables or headers`
    );
  });

  it('maps the timeout limit without echoing the value', () => {
    expect(reasonFor({ remote: remote({ timeout: 1.5 }) })).toBe(
      `Invalid session.attach payload: MCP server timeout must be a positive integer no greater than ${MAX_MCP_TIMEOUT_MS} ms`
    );
  });

  it('maps the command-count and argument-length limits', () => {
    expect(
      reasonFor({
        local: {
          type: 'local',
          command: Array.from({ length: MAX_MCP_COMMAND_ARGS + 1 }, () => 'x'),
        },
      })
    ).toBe(
      `Invalid session.attach payload: MCP server commands must contain between 1 and ${MAX_MCP_COMMAND_ARGS} arguments`
    );
    expect(
      reasonFor({
        local: { type: 'local', command: ['x'.repeat(MAX_MCP_COMMAND_ARG_LENGTH + 1)] },
      })
    ).toBe(
      `Invalid session.attach payload: MCP server command arguments must not exceed ${MAX_MCP_COMMAND_ARG_LENGTH} characters`
    );
  });

  it('maps the URL limit', () => {
    expect(
      reasonFor({
        remote: {
          type: 'remote',
          url: `https://x.test/${'a'.repeat(MAX_MCP_REMOTE_URL_LENGTH)}`,
        },
      })
    ).toBe(
      `Invalid session.attach payload: MCP server URLs must not exceed ${MAX_MCP_REMOTE_URL_LENGTH} characters`
    );
  });

  it('maps header and environment name/value limits with a static field name', () => {
    expect(
      reasonFor({
        remote: remote({ headers: { ['h'.repeat(MAX_MCP_ENV_OR_HEADER_KEY_LENGTH + 1)]: 'v' } }),
      })
    ).toBe(
      `Invalid session.attach payload: MCP server header names must be between 1 and ${MAX_MCP_ENV_OR_HEADER_KEY_LENGTH} characters`
    );
    expect(
      reasonFor({
        remote: remote({
          headers: { Authorization: 'v'.repeat(MAX_MCP_SECRET_VALUE_LENGTH + 1) },
        }),
      })
    ).toBe(
      `Invalid session.attach payload: MCP server header values must not exceed ${MAX_MCP_SECRET_VALUE_LENGTH} characters`
    );
    expect(
      reasonFor({
        local: {
          type: 'local',
          command: ['node'],
          environment: { KEY: 'v'.repeat(MAX_MCP_SECRET_VALUE_LENGTH + 1) },
        },
      })
    ).toBe(
      `Invalid session.attach payload: MCP server environment variable values must not exceed ${MAX_MCP_SECRET_VALUE_LENGTH} characters`
    );
  });

  it('maps the server-name limit without echoing the name', () => {
    const name = 's'.repeat(MAX_MCP_SERVER_NAME_LENGTH + 1);
    const reason = reasonFor({ [name]: remote() });
    expect(reason).toBe(
      `Invalid session.attach payload: MCP server names must be between 1 and ${MAX_MCP_SERVER_NAME_LENGTH} characters`
    );
    expect(reason).not.toContain(name);
  });

  it('caps the sanitized message at 512 characters', () => {
    expect(mcpValidationMessage('x'.repeat(600)).length).toBe(MAX_MCP_VALIDATION_MESSAGE_LENGTH);
    expect(
      sessionAttachMcpValidationReason([{ code: 'custom', path: ['other'], message: 'ignored' }])
    ).toBeUndefined();
  });
});
