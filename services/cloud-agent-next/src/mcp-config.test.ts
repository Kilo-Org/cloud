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
  mcpValidationMessage,
  parseSessionAttachMcpServers,
  sessionAttachMcpValidationReason,
  type CliMcpServer,
} from './mcp-config.js';
import { encryptWithPublicKey } from './utils/encryption.js';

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

describe('materializeMcpServers', () => {
  it('decrypts encrypted headers and passes plain values through', () => {
    const materialized = materializeMcpServers(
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

  it('never parses a key for plaintext-only or empty configurations', () => {
    expect(materializeMcpServers({}, 'not-a-pem')).toEqual({});
    expect(
      materializeMcpServers(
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
      materializeMcpServers(
        { local: { type: 'local', command: ['node'], environment: { PLAIN: 'value' } } },
        undefined
      )
    ).toEqual({
      local: { type: 'local', command: ['node'], environment: { PLAIN: 'value' } },
    });
    expect(vi.mocked(createPrivateKey)).not.toHaveBeenCalled();
  });

  it('parses the key once per call across servers and secrets and reuses it across calls', () => {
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
    expect(materializeMcpServers(servers, privateKey)).toEqual(expected);
    expect(vi.mocked(createPrivateKey)).toHaveBeenCalledTimes(1);

    expect(materializeMcpServers(servers, privateKey)).toEqual(expected);
    expect(vi.mocked(createPrivateKey)).toHaveBeenCalledTimes(1);

    clearMcpPrivateKeyCache();
    expect(materializeMcpServers(servers, privateKey)).toEqual(expected);
    expect(vi.mocked(createPrivateKey)).toHaveBeenCalledTimes(2);
  });

  it('expires cached keys after the TTL', () => {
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
      materializeMcpServers(servers, privateKey);
      expect(vi.mocked(createPrivateKey)).toHaveBeenCalledTimes(1);
      now += MCP_PRIVATE_KEY_CACHE_TTL_MS - 1;
      materializeMcpServers(servers, privateKey);
      expect(vi.mocked(createPrivateKey)).toHaveBeenCalledTimes(1);
      now += 1;
      materializeMcpServers(servers, privateKey);
      expect(vi.mocked(createPrivateKey)).toHaveBeenCalledTimes(2);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('evicts the least recently used key when the cache is full', () => {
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
    const run = (index: number) =>
      materializeMcpServers(entries[index]!.servers, entries[index]!.privateKey);

    for (let index = 0; index < MCP_PRIVATE_KEY_CACHE_MAX; index++) run(index);
    expect(vi.mocked(createPrivateKey)).toHaveBeenCalledTimes(MCP_PRIVATE_KEY_CACHE_MAX);
    run(0);
    expect(vi.mocked(createPrivateKey)).toHaveBeenCalledTimes(MCP_PRIVATE_KEY_CACHE_MAX);
    run(MCP_PRIVATE_KEY_CACHE_MAX);
    expect(vi.mocked(createPrivateKey)).toHaveBeenCalledTimes(MCP_PRIVATE_KEY_CACHE_MAX + 1);
    run(0);
    expect(vi.mocked(createPrivateKey)).toHaveBeenCalledTimes(MCP_PRIVATE_KEY_CACHE_MAX + 1);
    run(1);
    expect(vi.mocked(createPrivateKey)).toHaveBeenCalledTimes(MCP_PRIVATE_KEY_CACHE_MAX + 2);
  });

  it('does not cache malformed keys and keeps valid keys after failed decryptions', () => {
    const servers = {
      github: {
        type: 'remote' as const,
        url: 'https://mcp.example.com/github',
        headers: { Authorization: encryptWithPublicKey('secret', publicKey) },
      },
    };
    expect(() => materializeMcpServers(servers, 'not-a-pem')).toThrow(McpConfigurationError);
    expect(vi.mocked(createPrivateKey)).toHaveBeenCalledTimes(1);

    expect(() => materializeMcpServers(servers, wrongPrivateKey)).toThrow(McpConfigurationError);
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
    expect(() => materializeMcpServers(invalidEnvelopeServers, privateKey)).toThrow(
      McpConfigurationError
    );
    expect(vi.mocked(createPrivateKey)).toHaveBeenCalledTimes(3);

    expect(materializeMcpServers(servers, privateKey)).toEqual({
      github: {
        type: 'remote',
        url: 'https://mcp.example.com/github',
        headers: { Authorization: 'secret' },
      },
    });
    expect(vi.mocked(createPrivateKey)).toHaveBeenCalledTimes(3);
  });

  it('reports a static, name-free reason for each decryption failure', () => {
    const servers = {
      github: {
        type: 'remote' as const,
        url: 'https://mcp.example.com/github',
        headers: { Authorization: encryptWithPublicKey('secret', publicKey) },
      },
    };
    const noKey = (() => {
      try {
        materializeMcpServers(servers, undefined);
      } catch (error) {
        return error;
      }
    })();
    expect(noKey).toBeInstanceOf(McpConfigurationError);
    expect((noKey as McpConfigurationError).code).toBe('key_unavailable');
    expect((noKey as McpConfigurationError).message).toBe(
      'MCP server "github" headers cannot be decrypted because the worker decryption key is unavailable'
    );
    expect(mcpConfigurationFailureReason(noKey as McpConfigurationError)).not.toContain('github');

    const emptyKey = (() => {
      try {
        materializeMcpServers(servers, '');
      } catch (error) {
        return error;
      }
    })();
    expect(emptyKey).toBeInstanceOf(McpConfigurationError);
    expect((emptyKey as McpConfigurationError).code).toBe('key_unavailable');

    const wrongKey = (() => {
      try {
        materializeMcpServers(servers, wrongPrivateKey);
      } catch (error) {
        return error;
      }
    })();
    expect(wrongKey).toBeInstanceOf(McpConfigurationError);
    expect((wrongKey as McpConfigurationError).code).toBe('invalid_encrypted_value');
    expect(mcpConfigurationFailureReason(wrongKey as McpConfigurationError)).not.toContain(
      'github'
    );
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
      Array.from({ length: 21 }, (_, index) => [`server-${index}`, remote()])
    );
    expect(reasonFor(servers)).toBe(
      'Invalid session.attach payload: A session can have at most 20 MCP servers'
    );
  });

  it('maps the entry-count limit', () => {
    const headers = Object.fromEntries(
      Array.from({ length: 51 }, (_, index) => [`H${index}`, 'v'])
    );
    expect(reasonFor({ remote: remote({ headers }) })).toBe(
      'Invalid session.attach payload: An MCP server can have at most 50 environment variables or headers'
    );
  });

  it('maps the timeout limit without echoing the value', () => {
    expect(reasonFor({ remote: remote({ timeout: 1.5 }) })).toBe(
      'Invalid session.attach payload: MCP server timeout must be a positive integer no greater than 3600000 ms'
    );
  });

  it('maps the command-count and argument-length limits', () => {
    expect(
      reasonFor({ local: { type: 'local', command: Array.from({ length: 51 }, () => 'x') } })
    ).toBe(
      'Invalid session.attach payload: MCP server commands must contain between 1 and 50 arguments'
    );
    expect(reasonFor({ local: { type: 'local', command: ['x'.repeat(8193)] } })).toBe(
      'Invalid session.attach payload: MCP server command arguments must not exceed 8192 characters'
    );
  });

  it('maps the URL limit', () => {
    expect(
      reasonFor({ remote: { type: 'remote', url: `https://x.test/${'a'.repeat(4096)}` } })
    ).toBe('Invalid session.attach payload: MCP server URLs must not exceed 4096 characters');
  });

  it('maps header and environment name/value limits with a static field name', () => {
    expect(reasonFor({ remote: remote({ headers: { ['h'.repeat(257)]: 'v' } }) })).toBe(
      'Invalid session.attach payload: MCP server header names must be between 1 and 256 characters'
    );
    expect(reasonFor({ remote: remote({ headers: { Authorization: 'v'.repeat(8193) } }) })).toBe(
      'Invalid session.attach payload: MCP server header values must not exceed 8192 characters'
    );
    expect(
      reasonFor({
        local: { type: 'local', command: ['node'], environment: { KEY: 'v'.repeat(8193) } },
      })
    ).toBe(
      'Invalid session.attach payload: MCP server environment variable values must not exceed 8192 characters'
    );
  });

  it('maps the server-name limit without echoing the name', () => {
    const name = 's'.repeat(101);
    const reason = reasonFor({ [name]: remote() });
    expect(reason).toBe(
      'Invalid session.attach payload: MCP server names must be between 1 and 100 characters'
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
