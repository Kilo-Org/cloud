import { describe, it, expect, vi } from 'vitest';
import * as z from 'zod';
import {
  AttachmentsSchema,
  EncryptedSecretEnvelopeSchema,
  MCPServerConfigSchema,
  MetadataSchema,
  modelIdSchema,
  RuntimeAgentSchema,
  RuntimeAgentsSchema,
  RuntimeInstructionSchema,
  RuntimeInstructionsSchema,
  RuntimeSkillSchema,
  RuntimeSkillsSchema,
  SessionProfileBundleSchema,
  StoredEncryptedSecretsSchema,
  StoredMCPServerConfigSchema,
} from './schemas.js';
import {
  MAX_ENCRYPTED_DATA_LENGTH,
  MAX_ENCRYPTED_DEK_LENGTH,
  MAX_MCP_PLAINTEXT_BYTES,
  mcpServersRecordSchema,
} from '../shared/prepare-session-limits.js';
import type { MCPServerConfig } from './types.js';

describe('stored KMS secret envelopes', () => {
  const kmsLeaf = (ciphertextLength: number) => ({
    scheme: 'gcp-kms-aes-256-gcm' as const,
    version: 1 as const,
    kmsKeyVersionName:
      'projects/kilocode/locations/europe-west3/keyRings/kilo-envelopes/cryptoKeys/cloud-agent-env/cryptoKeyVersions/1',
    wrappedDek: Buffer.alloc(48, 1).toString('base64'),
    iv: Buffer.alloc(12, 2).toString('base64'),
    tag: Buffer.alloc(16, 3).toString('base64'),
    ciphertext: 'A'.repeat(ciphertextLength),
    aad: 'agent-profile-mcp:v1:profile:server:headers:Authorization',
  });

  it('caps the ciphertext of a stored KMS envelope like a legacy one', () => {
    expect(
      StoredEncryptedSecretsSchema.safeParse({ TOKEN: kmsLeaf(MAX_ENCRYPTED_DATA_LENGTH) }).success
    ).toBe(true);
    expect(
      StoredEncryptedSecretsSchema.safeParse({ TOKEN: kmsLeaf(MAX_ENCRYPTED_DATA_LENGTH + 4) })
        .success
    ).toBe(false);
  });

  it('charges KMS leaves their plaintext toward the MCP budget', () => {
    // 30,000 base64 characters decode to 22,500 plaintext bytes per leaf: three fit the
    // 80 KiB budget, four do not.
    const servers = (leaves: number) => ({
      remote: {
        type: 'remote' as const,
        url: 'https://mcp.example.com/x',
        headers: Object.fromEntries(
          Array.from({ length: leaves }, (_, index) => [`X-Secret-${index}`, kmsLeaf(30_000)])
        ),
      },
    });
    const schema = mcpServersRecordSchema(StoredMCPServerConfigSchema);
    expect(schema.safeParse(servers(3)).success).toBe(true);
    expect(schema.safeParse(servers(4)).success).toBe(false);
  });
});

describe('AttachmentsSchema', () => {
  it('accepts image and document UUID filenames up to the message limit', () => {
    const attachments = {
      path: '123e4567-e89b-12d3-a456-426614174000',
      files: [
        '123e4567-e89b-12d3-a456-426614174001.pdf',
        '123e4567-e89b-12d3-a456-426614174002.txt',
        '123e4567-e89b-12d3-a456-426614174003.md',
        '123e4567-e89b-12d3-a456-426614174004.csv',
        '123e4567-e89b-12d3-a456-426614174005.jpeg',
      ],
    };

    expect(AttachmentsSchema.parse(attachments)).toEqual(attachments);
  });

  it('rejects unsupported document filename suffixes and more than five attachments', () => {
    // `.docx` matches the relaxed `[a-z0-9]{1,16}` pattern. The deny-list
    // covers the unsafe execution set; the storage layer now accepts any
    // non-denied extension.
    expect(
      AttachmentsSchema.safeParse({
        path: '123e4567-e89b-12d3-a456-426614174000',
        files: ['123e4567-e89b-12d3-a456-426614174001.docx'],
      }).success
    ).toBe(true);
    expect(
      AttachmentsSchema.safeParse({
        path: '123e4567-e89b-12d3-a456-426614174000',
        files: [
          '123e4567-e89b-12d3-a456-426614174001.pdf',
          '123e4567-e89b-12d3-a456-426614174002.txt',
          '123e4567-e89b-12d3-a456-426614174003.md',
          '123e4567-e89b-12d3-a456-426614174004.png',
          '123e4567-e89b-12d3-a456-426614174005.jpg',
          '123e4567-e89b-12d3-a456-426614174006.gif',
        ],
      }).success
    ).toBe(false);
  });

  it('accepts any non-denied alphanumeric extension up to 16 characters', () => {
    expect(
      AttachmentsSchema.safeParse({
        path: '123e4567-e89b-12d3-a456-426614174000',
        files: ['123e4567-e89b-12d3-a456-426614174001.docx'],
      }).success
    ).toBe(true);
    expect(
      AttachmentsSchema.safeParse({
        path: '123e4567-e89b-12d3-a456-426614174000',
        files: ['123e4567-e89b-12d3-a456-426614174001.tar'],
      }).success
    ).toBe(true);
    expect(
      AttachmentsSchema.safeParse({
        path: '123e4567-e89b-12d3-a456-426614174000',
        files: ['123e4567-e89b-12d3-a456-426614174001.kilocode'],
      }).success
    ).toBe(true);
  });

  it('rejects filenames whose extension is in the deny-list', () => {
    for (const extension of ['exe', 'dll', 'msi', 'com', 'scr', 'apk', 'ipa', 'dmg', 'pkg']) {
      const result = AttachmentsSchema.safeParse({
        path: '123e4567-e89b-12d3-a456-426614174000',
        files: [`123e4567-e89b-12d3-a456-426614174001.${extension}`],
      });
      expect(result.success).toBe(false);
    }
  });

  it('rejects extensions longer than 16 characters and extensions with non-alphanumeric characters', () => {
    expect(
      AttachmentsSchema.safeParse({
        path: '123e4567-e89b-12d3-a456-426614174000',
        files: ['123e4567-e89b-12d3-a456-426614174001.abcdefghijklmnopq'],
      }).success
    ).toBe(false);
    expect(
      AttachmentsSchema.safeParse({
        path: '123e4567-e89b-12d3-a456-426614174000',
        files: ['123e4567-e89b-12d3-a456-426614174001.tar.gz'],
      }).success
    ).toBe(false);
    expect(
      AttachmentsSchema.safeParse({
        path: '123e4567-e89b-12d3-a456-426614174000',
        files: ['123e4567-e89b-12d3-a456-426614174001.TAR'],
      }).success
    ).toBe(false);
  });
});

describe('MCPServerConfigSchema', () => {
  describe('valid local configuration', () => {
    it('should accept valid local config with command array', () => {
      const config = {
        type: 'local' as const,
        command: ['npx', '-y', '@modelcontextprotocol/server-puppeteer'],
      };

      const result = MCPServerConfigSchema.parse(config);
      expect(result).toEqual({
        type: 'local',
        command: ['npx', '-y', '@modelcontextprotocol/server-puppeteer'],
      });
    });

    it('should accept local config with all optional fields', () => {
      const envelope = {
        encryptedData: 'ciphertext',
        encryptedDEK: 'dek',
        algorithm: 'rsa-aes-256-gcm' as const,
        version: 1 as const,
      };
      const config = {
        type: 'local' as const,
        command: ['node', 'server.js'],
        environment: { NODE_ENV: envelope },
        enabled: true,
        timeout: 30000,
      };

      const result = MCPServerConfigSchema.parse(config);
      expect(result).toEqual({
        type: 'local',
        command: ['node', 'server.js'],
        environment: { NODE_ENV: envelope },
        enabled: true,
        timeout: 30000,
      });
    });

    it('should accept local config with enabled: false', () => {
      const config = {
        type: 'local' as const,
        command: ['node', 'server.js'],
        enabled: false,
      };

      const result = MCPServerConfigSchema.parse(config);
      expect(result.enabled).toBe(false);
    });
  });

  describe('valid remote configuration', () => {
    it('should accept valid remote config with URL', () => {
      const config = {
        type: 'remote' as const,
        url: 'https://mcp-server.example.com/sse',
      };

      const result = MCPServerConfigSchema.parse(config);
      expect(result).toEqual({
        type: 'remote',
        url: 'https://mcp-server.example.com/sse',
      });
    });

    it('should accept remote config with headers', () => {
      const envelope = {
        encryptedData: 'ciphertext',
        encryptedDEK: 'dek',
        algorithm: 'rsa-aes-256-gcm' as const,
        version: 1 as const,
      };
      const config = {
        type: 'remote' as const,
        url: 'https://example.com/mcp',
        headers: {
          Authorization: envelope,
          'X-Custom-Header': envelope,
        },
      };

      const result = MCPServerConfigSchema.parse(config);
      expect(result).toEqual({
        type: 'remote',
        url: 'https://example.com/mcp',
        headers: {
          Authorization: envelope,
          'X-Custom-Header': envelope,
        },
      });
    });

    it('should accept remote config with all optional fields', () => {
      const envelope = {
        encryptedData: 'ciphertext',
        encryptedDEK: 'dek',
        algorithm: 'rsa-aes-256-gcm' as const,
        version: 1 as const,
      };
      const config = {
        type: 'remote' as const,
        url: 'https://example.com/mcp',
        headers: { 'X-API-Key': envelope },
        enabled: false,
        timeout: 60000,
      };

      const result = MCPServerConfigSchema.parse(config);
      expect(result).toEqual({
        type: 'remote',
        url: 'https://example.com/mcp',
        headers: { 'X-API-Key': envelope },
        enabled: false,
        timeout: 60000,
      });
    });
  });

  describe('local missing/invalid command', () => {
    it('should reject local config without command field', () => {
      const config = { type: 'local' };
      expect(() => MCPServerConfigSchema.parse(config)).toThrow();
    });

    it('should reject local config with empty command array', () => {
      const config = {
        type: 'local' as const,
        command: [],
      };
      expect(() => MCPServerConfigSchema.parse(config)).toThrow();
    });
  });

  describe('remote invalid URL', () => {
    it('should reject remote config with malformed URL', () => {
      const config = {
        type: 'remote' as const,
        url: 'not-a-valid-url',
      };

      const result = MCPServerConfigSchema.safeParse(config);
      expect(result.success).toBe(false);
    });

    it('should reject remote config without protocol', () => {
      const config = {
        type: 'remote' as const,
        url: 'example.com/mcp',
      };

      const result = MCPServerConfigSchema.safeParse(config);
      expect(result.success).toBe(false);
    });
  });

  describe('missing type discriminator', () => {
    it('should reject config without type field', () => {
      const config = { command: ['node', 'server.js'] };
      const result = MCPServerConfigSchema.safeParse(config);
      expect(result.success).toBe(false);
    });

    it('should reject config with unknown type', () => {
      const config = { type: 'stdio', command: 'node' };
      const result = MCPServerConfigSchema.safeParse(config);
      expect(result.success).toBe(false);
    });
  });

  describe('strict mode rejects unknown fields', () => {
    it('should reject local config with url field', () => {
      const config = {
        type: 'local' as const,
        command: ['node'],
        url: 'https://example.com',
      };
      expect(() => MCPServerConfigSchema.parse(config)).toThrow();
    });

    it('should reject local config with headers field', () => {
      const config = {
        type: 'local' as const,
        command: ['node'],
        headers: { Authorization: 'Bearer token' },
      };
      expect(() => MCPServerConfigSchema.parse(config)).toThrow();
    });

    it('should reject remote config with command field', () => {
      const config = {
        type: 'remote' as const,
        url: 'https://example.com',
        command: ['node'],
      };
      expect(() => MCPServerConfigSchema.parse(config)).toThrow();
    });

    it('should reject remote config with environment field', () => {
      const config = {
        type: 'remote' as const,
        url: 'https://example.com',
        environment: {
          NODE_ENV: {
            encryptedData: 'c',
            encryptedDEK: 'k',
            algorithm: 'rsa-aes-256-gcm',
            version: 1,
          },
        },
      };
      expect(() => MCPServerConfigSchema.parse(config)).toThrow();
    });

    it('should reject local config with legacy fields', () => {
      const config = {
        type: 'local' as const,
        command: ['node'],
        alwaysAllow: ['tool1'],
      };
      expect(() => MCPServerConfigSchema.parse(config)).toThrow();
    });
  });

  describe('optional fields', () => {
    it('should accept timeout on local config', () => {
      const config = {
        type: 'local' as const,
        command: ['node'],
        timeout: 30000,
      };

      const result = MCPServerConfigSchema.parse(config);
      expect(result.timeout).toBe(30000);
    });

    it('should not add defaults for missing optional fields', () => {
      const config = {
        type: 'local' as const,
        command: ['node'],
      };

      const result = MCPServerConfigSchema.parse(config);
      expect(result).toEqual({ type: 'local', command: ['node'] });
    });
  });
});

describe('gateThreshold enums', () => {
  it('derives all gateThreshold enums from the canonical GATE_THRESHOLDS export', async () => {
    vi.resetModules();
    vi.doMock('@kilocode/app-shared/code-review', async importOriginal => {
      const actual = (await importOriginal()) as Record<string, unknown>;
      return { ...actual, GATE_THRESHOLDS: ['sentinel'] };
    });
    try {
      const { MetadataSchema: DynamicMetadataSchema } = await import('./schemas.js');
      const { CurrentSessionMetadataSchema } = await import('./session-metadata.js');
      const { PrepareSessionInput, StartSessionInput } = await import('../router/schemas.js');

      const metadata = (gateThreshold: string) => ({
        version: 1,
        sessionId: 'session123',
        userId: 'user123',
        timestamp: 1,
        gateThreshold,
      });
      const currentMetadata = (gateThreshold: string) => ({
        metadataSchemaVersion: 2,
        identity: { sessionId: 'session123', userId: 'user123' },
        auth: {},
        lifecycle: { version: 1, timestamp: 1 },
        finalization: { gateThreshold },
      });
      const prepareSession = (gateThreshold: string) => ({
        prompt: 'continue',
        mode: 'code',
        model: 'claude-sonnet-4-5-20250929',
        variant: 'thinking',
        githubRepo: 'acme/repo',
        gateThreshold,
      });
      const startSession = (gateThreshold: string) => ({
        message: { prompt: 'continue' },
        agent: { mode: 'code', model: 'claude-sonnet-4-5-20250929', variant: 'thinking' },
        repository: { type: 'github', repo: 'acme/repo' },
        finalization: { gateThreshold },
      });

      for (const schema of [
        DynamicMetadataSchema,
        CurrentSessionMetadataSchema,
        PrepareSessionInput,
        StartSessionInput,
      ]) {
        const build =
          schema === DynamicMetadataSchema
            ? metadata
            : schema === CurrentSessionMetadataSchema
              ? currentMetadata
              : schema === PrepareSessionInput
                ? prepareSession
                : startSession;
        expect(schema.safeParse(build('sentinel')).success).toBe(true);
        expect(schema.safeParse(build('warning')).success).toBe(false);
      }
    } finally {
      vi.doUnmock('@kilocode/app-shared/code-review');
      vi.resetModules();
    }
  });
});

describe('MetadataSchema', () => {
  const legacyMetadata = {
    version: 1,
    sessionId: 'session123',
    userId: 'user123',
    timestamp: 1,
  };

  it.each([
    ['envVars', { FEATURE: 'enabled' }, { ['A'.repeat(257)]: 'value' }],
    [
      'encryptedSecrets',
      {
        API_TOKEN: {
          encryptedData: 'ciphertext',
          encryptedDEK: 'encrypted-key',
          algorithm: 'rsa-aes-256-gcm',
          version: 1,
        },
      },
      {
        API_TOKEN: {
          encryptedData: 'ciphertext',
          encryptedDEK: 'encrypted-key',
          algorithm: 'rsa-aes-256-gcm',
          version: 2,
        },
      },
    ],
    ['setupCommands', ['pnpm install'], ['x'.repeat(16_001)]],
    [
      'mcpServers',
      { docs: { type: 'remote', url: 'https://example.com/mcp' } },
      { docs: { type: 'remote', url: 'not-a-url' } },
    ],
    [
      'runtimeSkills',
      [{ name: 'review', rawMarkdown: '# Review' }],
      [{ name: 'Not-A-Slug', rawMarkdown: '# Review' }],
    ],
    [
      'runtimeAgents',
      [{ slug: 'reviewer', name: 'Reviewer', config: { prompt: 'Review the diff' } }],
      [{ slug: 'Reviewer', name: 'Reviewer', config: {} }],
    ],
  ] as const)(
    'keeps nested and legacy-flat %s validation equivalent for representative values',
    (field, valid, invalid) => {
      expect(SessionProfileBundleSchema.safeParse({ [field]: valid }).success).toBe(true);
      expect(MetadataSchema.safeParse({ ...legacyMetadata, [field]: valid }).success).toBe(true);
      expect(SessionProfileBundleSchema.safeParse({ [field]: invalid }).success).toBe(false);
      expect(MetadataSchema.safeParse({ ...legacyMetadata, [field]: invalid }).success).toBe(false);
    }
  );

  it.each([
    ['SessionProfileBundleSchema', (stored: object) => SessionProfileBundleSchema.parse(stored)],
    ['MetadataSchema', (stored: object) => MetadataSchema.parse({ ...legacyMetadata, ...stored })],
  ] as const)(
    'drops a stored agent with a CLI-owned id so the bundle still loads in %s',
    (_name, parse) => {
      const cliOwnedAgent = { slug: 'code', name: 'Code override', config: {} };
      const customAgent = { slug: 'reviewer', name: 'Reviewer', config: {} };

      expect(parse({ runtimeAgents: [cliOwnedAgent] }).runtimeAgents).toEqual([]);
      expect(parse({ runtimeAgents: [cliOwnedAgent, customAgent] }).runtimeAgents).toEqual([
        customAgent,
      ]);
    }
  );

  it('rejects an agent with a CLI-owned id supplied on the wire', () => {
    expect(
      RuntimeAgentsSchema.safeParse([{ slug: 'code', name: 'Code override', config: {} }]).success
    ).toBe(false);
  });

  it('loads a stored bundle written under an earlier slug rule', () => {
    const parsed = SessionProfileBundleSchema.parse({
      runtimeAgents: [
        { slug: 'explore', name: 'Explore', config: {} },
        { slug: 'reviewer', name: 'Reviewer', config: {} },
      ],
    });

    expect(parsed.runtimeAgents).toEqual([{ slug: 'reviewer', name: 'Reviewer', config: {} }]);
  });

  it('keeps kilo commands in nested profiles only', () => {
    const kiloCommands = [{ name: 'review', template: 'Review $ARGUMENTS' }];

    expect(SessionProfileBundleSchema.parse({ kiloCommands })).toMatchObject({ kiloCommands });
    expect(MetadataSchema.parse({ ...legacyMetadata, profile: { kiloCommands } })).toMatchObject({
      profile: { kiloCommands },
    });
    expect(
      MetadataSchema.parse({
        ...legacyMetadata,
        kiloCommands,
      })
    ).not.toHaveProperty('kiloCommands');
  });

  describe('valid envVars', () => {
    it('should accept valid environment variables within limits', () => {
      const metadata = {
        version: 1,
        sessionId: 'session123',
        orgId: 'org456',
        userId: 'user789',
        timestamp: Date.now(),
        envVars: {
          NODE_ENV: 'production',
          API_KEY: 'secret123',
          DEBUG: 'true',
        },
      };

      const result = MetadataSchema.parse(metadata);
      expect(result.envVars).toEqual({
        NODE_ENV: 'production',
        API_KEY: 'secret123',
        DEBUG: 'true',
      });
    });

    it('should accept exactly 50 environment variables', () => {
      const envVars: Record<string, string> = {};
      for (let i = 1; i <= 50; i++) {
        envVars[`VAR_${i}`] = `value${i}`;
      }

      const metadata = {
        version: 1,
        sessionId: 'session123',
        orgId: 'org456',
        userId: 'user789',
        timestamp: Date.now(),
        envVars,
      };

      const result = MetadataSchema.parse(metadata);
      expect(Object.keys(result.envVars!).length).toBe(50);
    });

    it('should accept keys and values at maximum length', () => {
      const longKey = 'A'.repeat(256);
      const longValue = 'B'.repeat(256);

      const metadata = {
        version: 1,
        sessionId: 'session123',
        orgId: 'org456',
        userId: 'user789',
        timestamp: Date.now(),
        envVars: {
          [longKey]: longValue,
        },
      };

      const result = MetadataSchema.parse(metadata);
      expect(result.envVars![longKey]).toBe(longValue);
    });
  });

  describe('too many envVars', () => {
    it('should reject more than 50 environment variables', () => {
      const envVars: Record<string, string> = {};
      for (let i = 1; i <= 51; i++) {
        envVars[`VAR_${i}`] = `value${i}`;
      }

      const metadata = {
        version: 1,
        sessionId: 'session123',
        orgId: 'org456',
        userId: 'user789',
        timestamp: Date.now(),
        envVars,
      };

      const result = MetadataSchema.safeParse(metadata);
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.issues[0].message).toContain(
          'Maximum 50 environment variables allowed'
        );
      }
    });
  });

  describe('key too long', () => {
    it('should reject env var keys exceeding 256 characters', () => {
      const longKey = 'A'.repeat(257);

      const metadata = {
        version: 1,
        sessionId: 'session123',
        orgId: 'org456',
        userId: 'user789',
        timestamp: Date.now(),
        envVars: {
          [longKey]: 'value',
        },
      };

      const result = MetadataSchema.safeParse(metadata);
      expect(result.success).toBe(false);
    });
  });

  describe('value too long', () => {
    it('should reject env var values exceeding 256 characters', () => {
      const longValue = 'B'.repeat(257);

      const metadata = {
        version: 1,
        sessionId: 'session123',
        orgId: 'org456',
        userId: 'user789',
        timestamp: Date.now(),
        envVars: {
          KEY: longValue,
        },
      };

      const result = MetadataSchema.safeParse(metadata);
      expect(result.success).toBe(false);
    });
  });

  describe('valid setupCommands', () => {
    it('should accept valid setup commands within limits', () => {
      const metadata = {
        version: 1,
        sessionId: 'session123',
        orgId: 'org456',
        userId: 'user789',
        timestamp: Date.now(),
        setupCommands: ['npm install', 'npm run build', 'npm test'],
      };

      const result = MetadataSchema.parse(metadata);
      expect(result.setupCommands).toEqual(['npm install', 'npm run build', 'npm test']);
    });

    it('should accept exactly 20 setup commands', () => {
      const setupCommands: string[] = [];
      for (let i = 1; i <= 20; i++) {
        setupCommands.push(`command ${i}`);
      }

      const metadata = {
        version: 1,
        sessionId: 'session123',
        orgId: 'org456',
        userId: 'user789',
        timestamp: Date.now(),
        setupCommands,
      };

      const result = MetadataSchema.parse(metadata);
      expect(result.setupCommands!.length).toBe(20);
    });

    it('should accept commands at maximum length', () => {
      const longCommand = 'A'.repeat(16_000);

      const metadata = {
        version: 1,
        sessionId: 'session123',
        orgId: 'org456',
        userId: 'user789',
        timestamp: Date.now(),
        setupCommands: [longCommand],
      };

      const result = MetadataSchema.parse(metadata);
      expect(result.setupCommands![0]).toBe(longCommand);
    });
  });

  describe('too many commands', () => {
    it('should reject more than 20 setup commands', () => {
      const setupCommands: string[] = [];
      for (let i = 1; i <= 21; i++) {
        setupCommands.push(`command ${i}`);
      }

      const metadata = {
        version: 1,
        sessionId: 'session123',
        orgId: 'org456',
        userId: 'user789',
        timestamp: Date.now(),
        setupCommands,
      };

      const result = MetadataSchema.safeParse(metadata);
      expect(result.success).toBe(false);
    });
  });

  describe('command too long', () => {
    it('should reject commands exceeding 16,000 characters', () => {
      const longCommand = 'A'.repeat(16_001);

      const metadata = {
        version: 1,
        sessionId: 'session123',
        orgId: 'org456',
        userId: 'user789',
        timestamp: Date.now(),
        setupCommands: [longCommand],
      };

      const result = MetadataSchema.safeParse(metadata);
      expect(result.success).toBe(false);
    });
  });

  describe('valid mcpServers', () => {
    it('should accept valid record of MCP server configs', () => {
      const mcpServers: Record<string, MCPServerConfig> = {
        puppeteer: {
          type: 'local',
          command: ['npx', '-y', '@modelcontextprotocol/server-puppeteer'],
        },
        remote: {
          type: 'remote',
          url: 'https://example.com/mcp',
        },
      };

      const metadata = {
        version: 1,
        sessionId: 'session123',
        orgId: 'org456',
        userId: 'user789',
        timestamp: Date.now(),
        mcpServers,
      };

      const result = MetadataSchema.parse(metadata);
      expect(result.mcpServers).toBeDefined();
      expect(result.mcpServers!['puppeteer'].type).toBe('local');
      expect(result.mcpServers!['remote'].type).toBe('remote');
    });

    it('should accept server names at maximum length', () => {
      const longServerName = 'A'.repeat(100);
      const mcpServers: Record<string, MCPServerConfig> = {
        [longServerName]: {
          type: 'local',
          command: ['node'],
        },
      };

      const metadata = {
        version: 1,
        sessionId: 'session123',
        orgId: 'org456',
        userId: 'user789',
        timestamp: Date.now(),
        mcpServers,
      };

      const result = MetadataSchema.parse(metadata);
      expect(result.mcpServers![longServerName]).toBeDefined();
    });
  });

  describe('server name too long', () => {
    it('should reject server names exceeding 100 characters', () => {
      const longServerName = 'A'.repeat(101);
      const mcpServers: Record<string, MCPServerConfig> = {
        [longServerName]: {
          type: 'local',
          command: ['node'],
        },
      };

      const metadata = {
        version: 1,
        sessionId: 'session123',
        orgId: 'org456',
        userId: 'user789',
        timestamp: Date.now(),
        mcpServers,
      };

      const result = MetadataSchema.safeParse(metadata);
      expect(result.success).toBe(false);
    });
  });

  describe('required fields', () => {
    it('should accept metadata with all required fields', () => {
      const metadata = {
        version: 1,
        sessionId: 'session123',
        orgId: 'org456',
        userId: 'user789',
        timestamp: Date.now(),
      };

      const result = MetadataSchema.parse(metadata);
      expect(result).toMatchObject({
        version: 1,
        sessionId: 'session123',
        orgId: 'org456',
        userId: 'user789',
      });
    });

    it('should reject metadata missing required fields', () => {
      const metadata = {
        version: 1,
        sessionId: 'session123',
        // Missing orgId, userId, timestamp
      };

      expect(() => MetadataSchema.parse(metadata)).toThrow();
    });
  });

  describe('optional fields', () => {
    it('should accept optional githubRepo and githubToken', () => {
      const metadata = {
        version: 1,
        sessionId: 'session123',
        orgId: 'org456',
        userId: 'user789',
        timestamp: Date.now(),
        githubRepo: 'facebook/react',
        githubToken: 'ghp_token123',
      };

      const result = MetadataSchema.parse(metadata);
      expect(result.githubRepo).toBe('facebook/react');
      expect(result.githubToken).toBe('ghp_token123');
    });

    it('should work without optional fields', () => {
      const metadata = {
        version: 1,
        sessionId: 'session123',
        orgId: 'org456',
        userId: 'user789',
        timestamp: Date.now(),
      };

      const result = MetadataSchema.parse(metadata);
      expect(result.envVars).toBeUndefined();
      expect(result.setupCommands).toBeUndefined();
      expect(result.mcpServers).toBeUndefined();
      expect(result.githubRepo).toBeUndefined();
      expect(result.githubToken).toBeUndefined();
    });
  });

  describe('variant', () => {
    it('should accept valid variant string', () => {
      const metadata = {
        version: 1,
        sessionId: 'session123',
        orgId: 'org456',
        userId: 'user789',
        timestamp: Date.now(),
        variant: 'high',
      };

      const result = MetadataSchema.parse(metadata);
      expect(result.variant).toBe('high');
    });
  });

  describe('appendSystemPrompt', () => {
    it('should accept valid appendSystemPrompt', () => {
      const metadata = {
        version: 1,
        sessionId: 'session123',
        orgId: 'org456',
        userId: 'user789',
        timestamp: Date.now(),
        appendSystemPrompt: 'Always respond in JSON format.',
      };

      const result = MetadataSchema.parse(metadata);
      expect(result.appendSystemPrompt).toBe('Always respond in JSON format.');
    });

    it('should accept appendSystemPrompt at maximum length (10000 chars)', () => {
      const longPrompt = 'A'.repeat(10000);

      const metadata = {
        version: 1,
        sessionId: 'session123',
        orgId: 'org456',
        userId: 'user789',
        timestamp: Date.now(),
        appendSystemPrompt: longPrompt,
      };

      const result = MetadataSchema.parse(metadata);
      expect(result.appendSystemPrompt).toBe(longPrompt);
    });

    it('should reject appendSystemPrompt exceeding 10000 characters', () => {
      const tooLongPrompt = 'A'.repeat(10001);

      const metadata = {
        version: 1,
        sessionId: 'session123',
        orgId: 'org456',
        userId: 'user789',
        timestamp: Date.now(),
        appendSystemPrompt: tooLongPrompt,
      };

      const result = MetadataSchema.safeParse(metadata);
      expect(result.success).toBe(false);
    });

    it('should work without appendSystemPrompt', () => {
      const metadata = {
        version: 1,
        sessionId: 'session123',
        orgId: 'org456',
        userId: 'user789',
        timestamp: Date.now(),
      };

      const result = MetadataSchema.parse(metadata);
      expect(result.appendSystemPrompt).toBeUndefined();
    });
  });
});

describe('MCPServerConfigSchema with mixed plain-string and envelope values', () => {
  const envelope = {
    encryptedData: 'ciphertext',
    encryptedDEK: 'dek',
    algorithm: 'rsa-aes-256-gcm' as const,
    version: 1 as const,
  };

  it('accepts local config with envelope-valued environment record', () => {
    const config = {
      type: 'local' as const,
      command: ['node', 'server.js'],
      environment: { API_KEY: envelope, OTHER: envelope },
    };

    const result = MCPServerConfigSchema.parse(config);
    expect(result.type).toBe('local');
    if (result.type === 'local') {
      const v = result.environment?.API_KEY;
      expect(typeof v).toBe('object');
      if (v && typeof v !== 'string') expect(v.algorithm).toBe('rsa-aes-256-gcm');
    }
  });

  it('accepts remote config with envelope-valued headers record', () => {
    const config = {
      type: 'remote' as const,
      url: 'https://example.com/mcp',
      headers: { Authorization: envelope },
    };

    const result = MCPServerConfigSchema.parse(config);
    expect(result.type).toBe('remote');
    if (result.type === 'remote') {
      const v = result.headers?.Authorization;
      expect(typeof v).toBe('object');
      if (v && typeof v !== 'string') expect(v.algorithm).toBe('rsa-aes-256-gcm');
    }
  });

  it('accepts plain-string environment values', () => {
    const config = {
      type: 'local' as const,
      command: ['node'],
      environment: { LOCALE: 'en-US', PORT: '4000' },
    };
    const result = MCPServerConfigSchema.parse(config);
    expect(result.type).toBe('local');
    if (result.type === 'local') {
      expect(result.environment?.LOCALE).toBe('en-US');
      expect(result.environment?.PORT).toBe('4000');
    }
  });

  it('accepts plain-string header values', () => {
    const config = {
      type: 'remote' as const,
      url: 'https://example.com/mcp',
      headers: { 'X-Region': 'eu-west-1' },
    };
    const result = MCPServerConfigSchema.parse(config);
    expect(result.type).toBe('remote');
    if (result.type === 'remote') {
      expect(result.headers?.['X-Region']).toBe('eu-west-1');
    }
  });

  it('accepts mixed plain-string and envelope environment values per key', () => {
    const config = {
      type: 'local' as const,
      command: ['node'],
      environment: { LOCALE: 'en-US', API_KEY: envelope },
    };
    const result = MCPServerConfigSchema.parse(config);
    if (result.type === 'local') {
      expect(result.environment?.LOCALE).toBe('en-US');
      const apiKey = result.environment?.API_KEY;
      expect(typeof apiKey).toBe('object');
    }
  });

  it('rejects environment values that are neither strings nor envelopes', () => {
    const bad = {
      type: 'local' as const,
      command: ['node'],
      environment: { API_KEY: { not: 'an envelope' } },
    };
    const result = MCPServerConfigSchema.safeParse(bad);
    expect(result.success).toBe(false);
  });

  it('rejects header values that are neither strings nor envelopes', () => {
    const bad = {
      type: 'remote' as const,
      url: 'https://example.com/mcp',
      headers: { Authorization: 12345 },
    };
    const result = MCPServerConfigSchema.safeParse(bad);
    expect(result.success).toBe(false);
  });
});

describe('RuntimeSkillSchema', () => {
  it('accepts a well-formed runtime skill', () => {
    const skill = {
      name: 'my-skill',
      rawMarkdown: '---\nname: my-skill\n---\nBody',
    };
    expect(RuntimeSkillSchema.parse(skill)).toEqual(skill);
  });

  it('rejects uppercase or symbols in skill names', () => {
    const badCases = ['My-Skill', 'my skill', 'my.skill', '-leading-dash'];
    for (const name of badCases) {
      expect(RuntimeSkillSchema.safeParse({ name, rawMarkdown: 'body' }).success).toBe(false);
    }
  });

  it('rejects markdown exceeding the size limit', () => {
    const huge = 'x'.repeat(100_001);
    expect(RuntimeSkillSchema.safeParse({ name: 'big', rawMarkdown: huge }).success).toBe(false);
  });

  it('caps the runtime skills array at 50 entries', () => {
    const many = Array.from({ length: 51 }, (_, i) => ({
      name: `skill-${i}`,
      rawMarkdown: 'body',
    }));
    expect(RuntimeSkillsSchema.safeParse(many).success).toBe(false);
  });
});

describe('RuntimeInstructionSchema', () => {
  it('accepts a well-formed instruction', () => {
    const instruction = { name: 'repo-rules', content: '# Rules\nFollow the repo policy.' };
    expect(RuntimeInstructionSchema.parse(instruction)).toEqual(instruction);
  });

  it('rejects the reserved cloud-agent rules filename', () => {
    const result = RuntimeInstructionSchema.safeParse({
      name: 'cloud-agent',
      content: 'overwrite the reserved rules file',
    });
    expect(result.success).toBe(false);
  });

  it('rejects unsafe or uppercase instruction names', () => {
    for (const name of ['Repo-Rules', 'repo rules', '../escape', 'repo.rules', '-leading']) {
      expect(RuntimeInstructionSchema.safeParse({ name, content: 'body' }).success).toBe(false);
    }
  });

  it('rejects empty content and content over the size limit', () => {
    expect(RuntimeInstructionSchema.safeParse({ name: 'rules', content: '' }).success).toBe(false);
    expect(
      RuntimeInstructionSchema.safeParse({ name: 'rules', content: 'x'.repeat(100_001) }).success
    ).toBe(false);
  });

  it('caps the runtime instructions array at 50 entries', () => {
    const many = Array.from({ length: 51 }, (_, i) => ({
      name: `rules-${i}`,
      content: 'body',
    }));
    expect(RuntimeInstructionsSchema.safeParse(many).success).toBe(false);
  });

  it('carries instructions on a session profile bundle', () => {
    const bundle = {
      runtimeInstructions: [{ name: 'repo-rules', content: 'body' }],
    };
    expect(SessionProfileBundleSchema.parse(bundle).runtimeInstructions).toEqual(
      bundle.runtimeInstructions
    );
  });
});

describe('MetadataSchema with runtimeSkills', () => {
  it('accepts runtimeSkills on persisted metadata', () => {
    const metadata = {
      version: 1,
      sessionId: 'session123',
      userId: 'user789',
      timestamp: Date.now(),
      runtimeSkills: [{ name: 'demo', rawMarkdown: 'body' }],
    };
    const result = MetadataSchema.parse(metadata);
    expect(result.runtimeSkills).toEqual([{ name: 'demo', rawMarkdown: 'body' }]);
  });
});

describe('modelIdSchema', () => {
  it('accepts standard provider/model IDs', () => {
    expect(modelIdSchema.parse('anthropic/claude-sonnet-4-20250514')).toBe(
      'anthropic/claude-sonnet-4-20250514'
    );
    expect(modelIdSchema.parse('inclusionai/ling-3.0-flash:free')).toBe(
      'inclusionai/ling-3.0-flash:free'
    );
  });

  it('accepts tilde-prefixed latest aliases', () => {
    expect(modelIdSchema.parse('~x-ai/grok-latest')).toBe('~x-ai/grok-latest');
    expect(modelIdSchema.parse('~anthropic/claude-sonnet-latest')).toBe(
      '~anthropic/claude-sonnet-latest'
    );
  });

  it('rejects whitespace and other unsafe characters', () => {
    expect(modelIdSchema.safeParse('x ai/grok').success).toBe(false);
    expect(modelIdSchema.safeParse('x;ai/grok').success).toBe(false);
    expect(modelIdSchema.safeParse('').success).toBe(false);
  });
});

describe('RuntimeAgentSchema', () => {
  it('accepts a well-formed custom slug', () => {
    const agent = { slug: 'reviewer', name: 'Reviewer', config: {} };
    expect(RuntimeAgentSchema.parse(agent)).toEqual(agent);
  });

  it('rejects built-in slugs so they cannot override the bundled agents', () => {
    for (const slug of [
      'code',
      'plan',
      'architect',
      'custom',
      'orchestrator',
      'ask',
      'build',
      'general',
      'explore',
      'compaction',
      'title',
      'summary',
    ]) {
      const result = RuntimeAgentSchema.safeParse({ slug, name: slug, config: {} });
      expect(result.success).toBe(false);
    }
  });

  it('rejects a variant without a model — variants are model-specific', () => {
    const result = RuntimeAgentSchema.safeParse({
      slug: 'reviewer',
      name: 'Reviewer',
      config: { variant: 'high' },
    });
    expect(result.success).toBe(false);
  });

  it('accepts a variant when paired with a model', () => {
    const agent = {
      slug: 'reviewer',
      name: 'Reviewer',
      config: { model: 'anthropic/claude-opus', variant: 'high' },
    };
    expect(RuntimeAgentSchema.parse(agent)).toEqual(agent);
  });
});

describe('prepareSession config caps', () => {
  const entries = (count: number, keyLength = 3) =>
    Object.fromEntries(
      Array.from({ length: count }, (_, index) => [`K${index}`.padEnd(keyLength, 'x'), 'value'])
    );

  it('caps encrypted envelope strings', () => {
    const envelope = (encryptedData: string, encryptedDEK: string) => ({
      encryptedData,
      encryptedDEK,
      algorithm: 'rsa-aes-256-gcm',
      version: 1,
    });
    expect(
      EncryptedSecretEnvelopeSchema.safeParse(
        envelope('x'.repeat(MAX_ENCRYPTED_DATA_LENGTH), 'x'.repeat(MAX_ENCRYPTED_DEK_LENGTH))
      ).success
    ).toBe(true);
    expect(
      EncryptedSecretEnvelopeSchema.safeParse(
        envelope('x'.repeat(MAX_ENCRYPTED_DATA_LENGTH + 1), 'x'.repeat(MAX_ENCRYPTED_DEK_LENGTH))
      ).success
    ).toBe(false);
    expect(
      EncryptedSecretEnvelopeSchema.safeParse(
        envelope('x'.repeat(MAX_ENCRYPTED_DATA_LENGTH), 'x'.repeat(MAX_ENCRYPTED_DEK_LENGTH + 1))
      ).success
    ).toBe(false);
  });

  it('caps a local server environment at 50 entries and keys at 256 characters', () => {
    const withEnvironment = (environment: Record<string, string>) => ({
      type: 'local' as const,
      command: ['node'],
      environment,
    });
    expect(MCPServerConfigSchema.safeParse(withEnvironment(entries(50))).success).toBe(true);
    expect(MCPServerConfigSchema.safeParse(withEnvironment(entries(51))).success).toBe(false);
    expect(MCPServerConfigSchema.safeParse(withEnvironment(entries(1, 256))).success).toBe(true);
    expect(MCPServerConfigSchema.safeParse(withEnvironment(entries(1, 257))).success).toBe(false);
  });

  it('caps remote server headers at 50 entries and keys at 256 characters', () => {
    const withHeaders = (headers: Record<string, string>) => ({
      type: 'remote' as const,
      url: 'https://example.com/mcp',
      headers,
    });
    expect(MCPServerConfigSchema.safeParse(withHeaders(entries(50))).success).toBe(true);
    expect(MCPServerConfigSchema.safeParse(withHeaders(entries(51))).success).toBe(false);
    expect(MCPServerConfigSchema.safeParse(withHeaders(entries(1, 256))).success).toBe(true);
    expect(MCPServerConfigSchema.safeParse(withHeaders(entries(1, 257))).success).toBe(false);
  });

  it('caps local server commands at 50 arguments of 8192 characters', () => {
    const withCommand = (command: string[]) => ({ type: 'local' as const, command });
    expect(
      MCPServerConfigSchema.safeParse(withCommand(Array.from({ length: 50 }, () => 'arg'))).success
    ).toBe(true);
    expect(
      MCPServerConfigSchema.safeParse(withCommand(Array.from({ length: 51 }, () => 'arg'))).success
    ).toBe(false);
    expect(MCPServerConfigSchema.safeParse(withCommand(['x'.repeat(8192)])).success).toBe(true);
    expect(MCPServerConfigSchema.safeParse(withCommand(['x'.repeat(8193)])).success).toBe(false);
  });

  it('caps a remote server URL at 4096 characters', () => {
    const urlOf = (length: number) => `https://example.com/${'a'.repeat(length - 20)}`;
    const withUrl = (url: string) => ({ type: 'remote' as const, url });
    expect(urlOf(4096)).toHaveLength(4096);
    expect(MCPServerConfigSchema.safeParse(withUrl(urlOf(4096))).success).toBe(true);
    expect(MCPServerConfigSchema.safeParse(withUrl(urlOf(4097))).success).toBe(false);
  });

  it('rejects fractional and non-positive MCP server timeouts', () => {
    for (const timeout of [0, -1, 1.5]) {
      expect(
        MCPServerConfigSchema.safeParse({ type: 'local', command: ['node'], timeout }).success
      ).toBe(false);
      expect(
        MCPServerConfigSchema.safeParse({
          type: 'remote',
          url: 'https://example.com/mcp',
          timeout,
        }).success
      ).toBe(false);
    }
    expect(
      MCPServerConfigSchema.safeParse({ type: 'local', command: ['node'], timeout: 3_600_000 })
        .success
    ).toBe(true);
  });

  it('still reads a stored MCP server with a legacy fractional timeout', () => {
    const fractional = { type: 'remote' as const, url: 'https://example.test/mcp', timeout: 1.5 };
    expect(StoredMCPServerConfigSchema.safeParse(fractional).success).toBe(true);
    expect(MCPServerConfigSchema.safeParse(fractional).success).toBe(false);
    expect(StoredMCPServerConfigSchema.safeParse({ ...fractional, timeout: 0 }).success).toBe(
      false
    );
    expect(
      StoredMCPServerConfigSchema.safeParse({ ...fractional, timeout: 3_600_001 }).success
    ).toBe(false);
  });

  it('caps plain MCP secret values at 8192 characters like the attach schema', () => {
    const environment = (value: string) => ({
      type: 'local' as const,
      command: ['node'],
      environment: { KEY: value },
    });
    expect(MCPServerConfigSchema.safeParse(environment('x'.repeat(8192))).success).toBe(true);
    expect(MCPServerConfigSchema.safeParse(environment('x'.repeat(8193))).success).toBe(false);
    expect(StoredMCPServerConfigSchema.safeParse(environment('x'.repeat(8192))).success).toBe(true);
    expect(StoredMCPServerConfigSchema.safeParse(environment('x'.repeat(8193))).success).toBe(
      false
    );
  });

  it('rejects an empty server name and an empty environment or header key', () => {
    const metadataWith = (mcpServers: Record<string, MCPServerConfig>) => ({
      version: 1,
      sessionId: 'session123',
      orgId: 'org456',
      userId: 'user789',
      timestamp: Date.now(),
      mcpServers,
    });
    expect(
      MetadataSchema.safeParse(metadataWith({ '': { type: 'local', command: ['node'] } })).success
    ).toBe(false);
    expect(
      MCPServerConfigSchema.safeParse({
        type: 'local',
        command: ['node'],
        environment: { '': 'value' },
      }).success
    ).toBe(false);
    expect(
      MCPServerConfigSchema.safeParse({
        type: 'remote',
        url: 'https://example.com/mcp',
        headers: { '': 'value' },
      }).success
    ).toBe(false);
  });

  it('caps the MCP secret plaintext at the attach-schema budget', () => {
    const metadataWith = (mcpServers: Record<string, MCPServerConfig>) => ({
      version: 1,
      sessionId: 'session123',
      orgId: 'org456',
      userId: 'user789',
      timestamp: Date.now(),
      mcpServers,
    });
    // Values stay within their per-item cap, so only the materialized budget decides.
    const perValue = 'x'.repeat(4096);
    const recordWith = (count: number): Record<string, MCPServerConfig> => ({
      local: {
        type: 'local',
        command: ['node'],
        environment: Object.fromEntries(
          Array.from({ length: count }, (_, index) => [`KEY_${index}`, perValue])
        ),
      },
    });
    expect(perValue.length * 21).toBeGreaterThan(MAX_MCP_PLAINTEXT_BYTES);
    expect(MetadataSchema.safeParse(metadataWith(recordWith(19))).success).toBe(true);
    expect(MetadataSchema.safeParse(metadataWith(recordWith(21))).success).toBe(false);

    // Escaped bytes count, because the attach schema measures the serialized JSON.
    const control = String.fromCharCode(1).repeat(perValue.length);
    const escaped = Array.from({ length: 19 }, (_, index) => [`KEY_${index}`, control]);
    expect(
      MetadataSchema.safeParse(
        metadataWith({
          local: { type: 'local', command: ['node'], environment: Object.fromEntries(escaped) },
        })
      ).success
    ).toBe(false);
  });

  it('keeps a __proto__ environment or header entry in the materialized budget frame', () => {
    const schema = mcpServersRecordSchema(z.any());
    const perValue = 'x'.repeat(4096);
    for (const field of ['environment', 'headers'] as const) {
      const serverType =
        field === 'environment'
          ? { type: 'local', command: ['node'] }
          : { type: 'remote', url: 'https://example.com/mcp' };
      const keys = ['__proto__', ...Array.from({ length: 18 }, (_, index) => `KEY_${index}`)];
      const frameBytes = new TextEncoder().encode(
        JSON.stringify({
          local: {
            ...serverType,
            [field]: Object.fromEntries(keys.map(key => [key, ''])),
          },
        })
      ).byteLength;
      const boundary = MAX_MCP_PLAINTEXT_BYTES - frameBytes - 18 * perValue.length;
      expect(boundary).toBeLessThanOrEqual(8192);
      const recordWith = (protoValueLength: number) =>
        Object.fromEntries(
          keys.map(key => [key, key === '__proto__' ? 'x'.repeat(protoValueLength) : perValue])
        );

      expect(
        schema.safeParse({
          local: { ...serverType, [field]: recordWith(boundary) },
        }).success
      ).toBe(true);
      expect(
        schema.safeParse({
          local: { ...serverType, [field]: recordWith(boundary + 1) },
        }).success
      ).toBe(false);
    }
  });

  it('enumerates each environment and header record once while measuring the budget', () => {
    const environment = { KEY_A: 'a', KEY_B: 'b' };
    const headers = { Authorization: 'secret' };
    let environmentEnumerations = 0;
    let headerEnumerations = 0;
    const countingOwnKeys = (onEnumerate: () => void): ProxyHandler<object> => ({
      ownKeys: target => {
        onEnumerate();
        return Reflect.ownKeys(target);
      },
    });
    const schema = mcpServersRecordSchema(z.any());

    expect(
      schema.safeParse({
        local: {
          type: 'local',
          command: ['node'],
          environment: new Proxy(
            environment,
            countingOwnKeys(() => (environmentEnumerations += 1))
          ),
        },
        remote: {
          type: 'remote',
          url: 'https://example.com/mcp',
          headers: new Proxy(
            headers,
            countingOwnKeys(() => (headerEnumerations += 1))
          ),
        },
      }).success
    ).toBe(true);
    expect(environmentEnumerations).toBe(1);
    expect(headerEnumerations).toBe(1);
  });

  it('budgets secrets under servers named environment or headers like any other server', () => {
    const metadataWith = (mcpServers: Record<string, MCPServerConfig>) => ({
      version: 1,
      sessionId: 'session123',
      orgId: 'org456',
      userId: 'user789',
      timestamp: Date.now(),
      mcpServers,
    });
    const perValue = 'x'.repeat(4096);
    const entries = (count: number) =>
      Object.fromEntries(Array.from({ length: count }, (_, index) => [`KEY_${index}`, perValue]));
    const localUnder = (name: string, count: number) =>
      metadataWith({
        [name]: { type: 'local', command: ['node'], environment: entries(count) },
      });
    const remoteUnder = (name: string, count: number) =>
      metadataWith({
        [name]: { type: 'remote', url: 'https://example.com/mcp', headers: entries(count) },
      });

    expect(MetadataSchema.safeParse(localUnder('environment', 19)).success).toBe(true);
    expect(MetadataSchema.safeParse(localUnder('environment', 21)).success).toBe(false);
    expect(MetadataSchema.safeParse(remoteUnder('headers', 19)).success).toBe(true);
    expect(MetadataSchema.safeParse(remoteUnder('headers', 21)).success).toBe(false);
  });
});
