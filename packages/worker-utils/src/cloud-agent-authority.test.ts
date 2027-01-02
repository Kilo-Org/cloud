import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Validator, type Schema } from '@cfworker/json-schema';
import {
  DIRECT_CLOUD_AGENT_MODES,
  LEGACY_AGENT_MODE_ALIASES,
  normalizeLegacyAgentMode,
} from '@kilocode/app-shared/agent-profile';
import { SignJWT } from 'jose';
import type * as ZodModule from 'zod';

const zodCounters = vi.hoisted(() => ({ toJSONSchema: 0 }));

vi.mock('zod', async importOriginal => {
  const actual = await importOriginal<typeof ZodModule>();
  const original = actual.z;
  const z = new Proxy(original, {
    get(target, property) {
      if (property === 'toJSONSchema') {
        return (...args: Parameters<typeof original.toJSONSchema>) => {
          zodCounters.toJSONSchema += 1;
          return original.toJSONSchema(...args);
        };
      }
      return Reflect.get(target, property, target);
    },
  });
  return { ...actual, z };
});
import {
  CloudAgentAuthoritySchema,
  cloudAgentAuthorityInputSchema,
  cloudAgentAuthorityProcedure,
  cloudAgentAuthorityProcedures,
  cloudAgentAuthorityProcedureKind,
  cloudAgentManagementProcedures,
  isCloudAgentAuthorityHttpPathAllowed,
  cloudAgentRepositoryListInputSchema,
  cloudAgentScopedProcedure,
  cloudAgentScopedProcedureNames,
  isCloudAgentFolderProcedure,
  isRepositoryListProcedureAllowed,
  githubRepoPathSchema,
  gitlabProjectPathSchema,
  isWorkspaceAnchorSessionId,
  validateCloudAgentAuthorityRequest,
  workspaceAnchorSessionId,
  type CloudAgentAuthority,
} from './cloud-agent-authority';
import {
  environmentSetupAgentOperations,
  environmentSetupProcedure,
} from './environment-setup-authority';
import {
  buildModernKiloTokenPayload,
  isKiloCredentialExchangeEligible,
  verifyKiloTokenForPolicy,
  verifyKiloTokenForResource,
} from './kilo-token-policy';
import { verifyKiloToken } from './kilo-token';
import {
  AttachmentsSchema,
  CLOUD_AGENT_ATTACHMENT_DENIED_EXTENSIONS,
  CLOUD_AGENT_ATTACHMENT_EXTENSION_TO_MIME,
  CLOUD_AGENT_ATTACHMENT_FALLBACK_MIME,
  CLOUD_AGENT_ATTACHMENT_MAX_COUNT,
  getPromptMimeForExtension,
  getPromptMimeForFilename,
} from './cloud-agent-attachments';
import {
  CLOUD_AGENT_ATTACHMENT_DENIED_EXTENSIONS as SHARED_DENIED_EXTENSIONS,
  CLOUD_AGENT_ATTACHMENT_EXTENSION_TO_MIME as SHARED_MIME_BY_EXTENSION,
  CLOUD_AGENT_ATTACHMENT_MAX_COUNT as SHARED_MAX_COUNT,
  CLOUD_AGENT_ATTACHMENT_MAX_SIZE_BYTES as SHARED_MAX_SIZE_BYTES,
} from '@kilocode/app-shared/cloud-agent';

const now = 1_900_000_000;
const secret = 'fixture-only-cloud-agent-authority-secret';
const organizationId = '11111111-1111-4111-8111-111111111111';
const scope: CloudAgentAuthority = {
  version: 1,
  ownerId: 'oauth/fixture-user',
  parentSessionId: 'workspace_parent',
  organizationId: null,
  authorizationId: '22222222-2222-4222-8222-222222222222',
  expiresAt: now + 24 * 60 * 60,
};
const launch = {
  githubRepo: 'acme/repo',
  model: 'provider/model',
  mode: 'code',
  prompt: 'Implement the child task',
  autoInitiate: true,
  operationKey: '33333333-3333-4333-8333-333333333333',
};

function claims(overrides: Record<string, unknown> = {}) {
  return {
    version: 3,
    kiloUserId: scope.ownerId,
    apiTokenPepper: null,
    env: 'test',
    aud: 'kilo-api',
    iat: now,
    exp: scope.expiresAt,
    tokenPurpose: 'delegated-workload',
    credentialExchange: false,
    cloudAgentAuthority: scope,
    ...overrides,
  };
}
function sign(payload: Record<string, unknown>, signingSecret = secret) {
  return new SignJWT(payload)
    .setProtectedHeader({ alg: 'HS256' })
    .sign(new TextEncoder().encode(signingSecret));
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(now * 1000));
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('scoped folder authority', () => {
  const worktreeId = 'worktree_33333333-3333-4333-8333-333333333333';
  const cloudAgentSessionId = 'workspace_44444444-4444-4444-8444-444444444444';
  const folderId = '55555555-5555-4555-8555-555555555555';

  it.each([null, organizationId])(
    'permits only scoped folder discovery and child workspace moves for %s',
    org => {
      const authority = { ...scope, organizationId: org };
      const listing = { organizationId: org };
      const assignment = { ...listing, cloudAgentSessionId, worktreeId, folderId };
      expect(
        validateCloudAgentAuthorityRequest(authority, 'workspaceFolders.list', listing)
      ).toEqual(listing);
      expect(
        validateCloudAgentAuthorityRequest(authority, 'workspaceFolders.moveWorktree', assignment)
      ).toEqual(assignment);
      expect(
        validateCloudAgentAuthorityRequest(authority, 'workspaceFolders.moveWorktree', {
          ...assignment,
          folderId: null,
        })
      ).toEqual({ ...assignment, folderId: null });
      expect(cloudAgentAuthorityProcedureKind('workspaceFolders.list')).toBe('query');
      expect(cloudAgentAuthorityProcedureKind('workspaceFolders.moveWorktree')).toBe('mutation');
      expect(
        isCloudAgentAuthorityHttpPathAllowed(
          authority,
          '/api/trpc/workspaceFolders.list,workspaceFolders.moveWorktree'
        )
      ).toBe(true);
      expect(
        cloudAgentAuthorityInputSchema(authority, 'workspaceFolders.moveWorktree')
      ).toMatchObject({
        properties: { organizationId: { const: org } },
        required: expect.arrayContaining([
          'organizationId',
          'cloudAgentSessionId',
          'worktreeId',
          'folderId',
        ]),
      });
    }
  );

  it.each([
    undefined,
    { organizationId },
    { organizationId: null, worktreeId },
    { organizationId: null, parentSessionId: scope.parentSessionId },
  ])('refuses missing or widened personal listing scope: %j', input => {
    expect(() =>
      validateCloudAgentAuthorityRequest(scope, 'workspaceFolders.list', input)
    ).toThrow();
  });

  it.each([
    { organizationId: null, worktreeId, folderId },
    { organizationId: null, cloudAgentSessionId, folderId },
    { organizationId: null, cloudAgentSessionId, worktreeId },
    { organizationId, cloudAgentSessionId, worktreeId, folderId },
    { organizationId: null, cloudAgentSessionId, worktreeId: 'not-a-worktree', folderId },
    { organizationId: null, cloudAgentSessionId, worktreeId, folderId: 'not-a-folder' },
    {
      organizationId: null,
      cloudAgentSessionId,
      worktreeId,
      folderId,
      allowSubagentSessions: true,
    },
  ])('refuses incomplete or widened folder moves: %j', input => {
    expect(() =>
      validateCloudAgentAuthorityRequest(scope, 'workspaceFolders.moveWorktree', input)
    ).toThrow();
  });

  it.each([
    'workspaceFolders.create',
    'workspaceFolders.update',
    'workspaceFolders.delete',
    'workspaceFolders.reorder',
    'organizations.workspaceFolders.list',
  ])('does not grant %s', procedure => {
    expect(() =>
      validateCloudAgentAuthorityRequest(scope, procedure, { organizationId: null })
    ).toThrow();
    expect(
      isCloudAgentAuthorityHttpPathAllowed(scope, `/api/trpc/workspaceFolders.list,${procedure}`)
    ).toBe(false);
  });

  it('refuses expired folder authority', () => {
    expect(() =>
      validateCloudAgentAuthorityRequest(
        { ...scope, expiresAt: now - 1 },
        'workspaceFolders.list',
        { organizationId: null }
      )
    ).toThrow();
  });
});

describe('Cloud Agent authority contract', () => {
  it('accepts session-bound authority without repository, model, or depth policy', () => {
    expect(CloudAgentAuthoritySchema.parse(scope)).toEqual(scope);
    expect(cloudAgentAuthorityProcedure(scope)).toBe('cloudAgentNext.prepareSession');
  });
  it.each(['https://github.com/acme/repo', 'acme/repo/sub', 'acme', 'acme/'])(
    'rejects invalid repository %s',
    githubRepo => {
      expect(() =>
        validateCloudAgentAuthorityRequest(scope, 'cloudAgentNext.prepareSession', {
          ...launch,
          githubRepo,
        })
      ).toThrow();
    }
  );
  it.each([
    { remainingDepth: 2 },
    { extra: true },
    { procedures: [] },
    { procedures: ['other.procedure'] },
    { repositories: Array(101).fill('acme/repo') },
    { models: [] },
    { authorizationId: 'not-an-authorization-id' },
    { expiresAt: now + 0.5 },
  ])('rejects malformed or widened scope %j', overrides => {
    expect(CloudAgentAuthoritySchema.safeParse({ ...scope, ...overrides }).success).toBe(false);
  });
  it('allows only an explicit matching auto-initiated launch', () => {
    expect(
      validateCloudAgentAuthorityRequest(scope, 'cloudAgentNext.prepareSession', launch)
    ).toEqual(launch);
    const orgScope = {
      ...scope,
      organizationId,
    };
    expect(
      validateCloudAgentAuthorityRequest(orgScope, 'organizations.cloudAgentNext.prepareSession', {
        ...launch,
        organizationId,
      })
    ).toMatchObject({ organizationId });
  });
  it('allows normal repositories and models', () => {
    const request = {
      ...launch,
      githubRepo: 'Other-Org/AnotherRepo',
      model: 'another-provider/another-model',
    };
    expect(
      validateCloudAgentAuthorityRequest(scope, 'cloudAgentNext.prepareSession', request)
    ).toEqual(request);
    expect(cloudAgentAuthorityInputSchema(scope)).not.toHaveProperty(
      'properties.parentCloudAgentSessionId'
    );
    expect(cloudAgentAuthorityInputSchema(scope)).not.toHaveProperty(
      'properties.allowSubagentSessions'
    );
  });
  it('permits launches beyond fifteen minutes until session authorization expires', () => {
    expect(
      validateCloudAgentAuthorityRequest(scope, 'cloudAgentNext.prepareSession', launch, now + 3600)
    ).toEqual(launch);
  });
  it.each(['   ', '\n\t '])(
    'rejects a blank launch prompt %j while sendMessage shares the same rule',
    prompt => {
      expect(() =>
        validateCloudAgentAuthorityRequest(scope, 'cloudAgentNext.prepareSession', {
          ...launch,
          prompt,
        })
      ).toThrow();
      // Both procedures accept a first-user-instruction prompt through one schema.
      expect(() =>
        validateCloudAgentAuthorityRequest(scope, 'cloudAgentNext.sendMessage', {
          cloudAgentSessionId: 'workspace_33333333-3333-4333-8333-333333333333',
          messageId: 'msg_018f1e2d3c4bAbCdEfGhIjKlMn',
          payload: { type: 'prompt', prompt, mode: 'code', model: 'provider/model' },
        })
      ).toThrow();
    }
  );
  it('passes a real launch prompt through unchanged', () => {
    const request = { ...launch, prompt: 'Implement the child task' };
    expect(
      validateCloudAgentAuthorityRequest(scope, 'cloudAgentNext.prepareSession', request)
    ).toEqual(request);
  });
  it('accepts exactly the direct Cloud Agent modes and rejects custom and unknown slugs', () => {
    expect(DIRECT_CLOUD_AGENT_MODES).toEqual([
      'code',
      'plan',
      'debug',
      'orchestrator',
      'ask',
      'build',
      'architect',
    ]);
    for (const mode of DIRECT_CLOUD_AGENT_MODES) {
      const request = { ...launch, mode };
      expect(
        validateCloudAgentAuthorityRequest(scope, 'cloudAgentNext.prepareSession', request)
      ).toEqual(request);
    }
    for (const mode of ['custom', 'unknown']) {
      expect(() =>
        validateCloudAgentAuthorityRequest(scope, 'cloudAgentNext.prepareSession', {
          ...launch,
          mode,
        })
      ).toThrow();
    }
    expect(LEGACY_AGENT_MODE_ALIASES).toEqual({ build: 'code', architect: 'plan' });
    expect(normalizeLegacyAgentMode('build')).toBe('code');
    expect(normalizeLegacyAgentMode('architect')).toBe('plan');
  });
  it('accepts only the workspace callback destinations without widening spawn authority', () => {
    for (const target of [
      { url: 'workspace:new-chat' },
      { url: 'workspace:workspace_12345678-1234-4234-8234-123456789abc' },
    ]) {
      const request = { ...launch, callbackTarget: target };
      expect(
        validateCloudAgentAuthorityRequest(scope, 'cloudAgentNext.prepareSession', request)
      ).toEqual(request);
    }
    const schema = cloudAgentAuthorityInputSchema(scope);
    expect(schema).toHaveProperty('properties.callbackTarget.anyOf');
    expect(JSON.stringify(schema)).toContain('workspace:new-chat');
    expect(JSON.stringify(schema)).toContain('workspace:workspace_');
    expect(JSON.stringify(schema)).not.toContain('session:parent');
  });
  it.each([null, organizationId])('allows a stacked launch in its pinned scope: %s', orgId => {
    const authority = { ...scope, organizationId: orgId };
    const { githubRepo: _repo, ...task } = launch;
    const input = {
      ...task,
      stackOnWorktreeId: 'worktree_11111111-1111-4111-8111-111111111111',
      operationKey: '33333333-3333-4333-8333-333333333333',
      ...(orgId === null ? {} : { organizationId: orgId }),
    };
    expect(
      validateCloudAgentAuthorityRequest(authority, cloudAgentAuthorityProcedure(authority), input)
    ).toEqual(input);
    expect(cloudAgentAuthorityInputSchema(authority)).toHaveProperty(
      'properties.stackOnWorktreeId.type',
      'string'
    );
  });
  it.each([
    { stackOnWorktreeId: 'worktree_invalid' },
    { stackOnWorktreeId: 'workspace_11111111-1111-4111-8111-111111111111' },
    {
      stackOnWorktreeId: 'worktree_11111111-1111-4111-8111-111111111111',
      upstreamBranch: 'main',
      operationKey: '33333333-3333-4333-8333-333333333333',
    },
    { stackOnWorktreeId: 'worktree_11111111-1111-4111-8111-111111111111', baseBranch: 'main' },
    { baseSha: 'a'.repeat(40) },
    { parentWorktreeId: 'worktree_11111111-1111-4111-8111-111111111111' },
  ])('rejects malformed or caller-resolved stack input %j', options => {
    expect(() =>
      validateCloudAgentAuthorityRequest(scope, cloudAgentAuthorityProcedure(scope), {
        ...launch,
        ...options,
      })
    ).toThrow();
  });
  it('lets an orchestrator stack on another worker while receiving the callback itself', () => {
    const authority = {
      ...scope,
      parentSessionId: 'workspace_11111111-1111-4111-8111-111111111111',
    };
    const { githubRepo: _repo, ...task } = launch;
    const input = {
      ...task,
      stackOnWorktreeId: 'worktree_44444444-4444-4444-8444-444444444444',
      callbackTarget: { url: 'workspace:new-chat' },
    };
    expect(
      validateCloudAgentAuthorityRequest(authority, cloudAgentAuthorityProcedure(authority), input)
    ).toEqual(input);
  });
  it.each([
    { parentCloudAgentSessionId: 'workspace_sibling' },
    { parentCloudAgentSessionId: scope.parentSessionId },
    { allowSubagentSessions: true },
    { autoInitiate: false },
    { autoInitiate: undefined },
    { organizationId },
    { mode: 'custom' },
    { gitlabProject: 'acme/repo' },
    { gitUrl: 'https://example.com' },
    { githubToken: 'fixture' },
    { githubIntegrationId: organizationId },
    { profileId: organizationId },
    { envVars: {} },
    { mcpServers: {} },
    { setupCommands: [] },
    { cloudAgentSpawn: {} },
    { attachments: {} },
    { initialPayload: {} },
    { cloneFromKiloSessionId: 'fixture' },
    { runtimeAgents: [] },
    { runtimeSkills: [] },
    { callbackTarget: {} },
    { callbackTarget: { url: 'https://example.com/callback' } },
    { callbackTarget: { url: 'session:parent' } },
    { callbackTarget: { url: 'session:workspace_sibling' } },
    { callbackTarget: { url: 'workspace:not-a-session' } },
    {
      callbackTarget: {
        url: 'workspace:workspace_12345678-1234-4234-8234-123456789abc',
        token: 'a'.repeat(64),
      },
    },
    { callbackTarget: { url: 'workspace:new-chat', headers: { Authorization: 'private' } } },
    { sandboxAllocation: {} },
    { egressMode: 'allowlist' },
    { egressMode: 'unrestricted' },
    { egressAllowlist: [] },
    { runtime: {} },
    { futureEscapeField: true },
  ])('rejects widened raw launch %j', overrides => {
    expect(() =>
      validateCloudAgentAuthorityRequest(scope, 'cloudAgentNext.prepareSession', {
        ...launch,
        ...overrides,
      })
    ).toThrow();
  });
  it('rejects wrong procedures, ownership surfaces and expired authority', () => {
    expect(() =>
      validateCloudAgentAuthorityRequest(scope, 'cloudAgentNext.sendMessage', launch)
    ).toThrow();
    expect(() =>
      validateCloudAgentAuthorityRequest(scope, 'organizations.cloudAgentNext.prepareSession', {
        ...launch,
        organizationId,
      })
    ).toThrow();
    expect(() =>
      validateCloudAgentAuthorityRequest(
        scope,
        'cloudAgentNext.prepareSession',
        launch,
        scope.expiresAt
      )
    ).toThrow();
  });
  it.each([
    undefined,
    '/api/profile',
    '/api/trpc/cloudAgentNext.deleteSession',
    '/api/trpc/cloudAgentNext.prepareSession,user.getMe',
    '/api/trpc/',
    '/api/user/',
  ])('confines direct HTTP path %s', path => {
    expect(isCloudAgentAuthorityHttpPathAllowed(scope, path)).toBe(false);
  });
  it('allows identity verification and allowed procedure batches only until expiry', () => {
    expect(isCloudAgentAuthorityHttpPathAllowed(scope, '/api/user')).toBe(true);
    expect(
      isCloudAgentAuthorityHttpPathAllowed(scope, '/api/trpc/cloudAgentNext.prepareSession')
    ).toBe(true);
    vi.setSystemTime(new Date(scope.expiresAt * 1000));
    expect(isCloudAgentAuthorityHttpPathAllowed(scope, '/api/user')).toBe(false);
  });

  const childSessionId = 'workspace_33333333-3333-4333-8333-333333333333';
  const messageId = 'msg_018f1e2d3c4bAbCdEfGhIjKlMn';
  const managementRequests = [
    ['listChildSessions', 'query', { limit: 5 }],
    ['getSession', 'query', { cloudAgentSessionId: childSessionId }],
    ['getMessageResult', 'query', { cloudAgentSessionId: childSessionId, messageId }],
    ['interruptSession', 'mutation', { sessionId: childSessionId }],
    [
      'sendMessage',
      'mutation',
      {
        cloudAgentSessionId: childSessionId,
        messageId,
        payload: {
          type: 'prompt',
          prompt: 'Continue the child task',
          mode: 'code',
          model: 'provider/model',
        },
      },
    ],
  ] as const;

  it.each(managementRequests)('permits only the pinned scope for %s', (name, kind, input) => {
    const procedure = `cloudAgentNext.${name}`;
    expect(cloudAgentAuthorityProcedures(scope)).toContain(procedure);
    expect(cloudAgentAuthorityProcedureKind(procedure)).toBe(kind);
    expect(validateCloudAgentAuthorityRequest(scope, procedure, input)).toEqual(input);
    expect(isCloudAgentAuthorityHttpPathAllowed(scope, `/api/trpc/${procedure}`)).toBe(true);
    const orgScope = { ...scope, organizationId };
    const orgProcedure = `organizations.${procedure}`;
    expect(
      validateCloudAgentAuthorityRequest(orgScope, orgProcedure, { ...input, organizationId })
    ).toMatchObject(input);
    expect(() =>
      validateCloudAgentAuthorityRequest(scope, orgProcedure, { ...input, organizationId })
    ).toThrow();
    expect(() => validateCloudAgentAuthorityRequest(orgScope, procedure, input)).toThrow();
    expect(() => validateCloudAgentAuthorityRequest(orgScope, orgProcedure, input)).toThrow();
    expect(() =>
      validateCloudAgentAuthorityRequest(orgScope, orgProcedure, {
        ...input,
        organizationId: 'other-org',
      })
    ).toThrow();
    expect(() =>
      validateCloudAgentAuthorityRequest(scope, procedure, {
        ...input,
        parentCloudAgentSessionId: scope.parentSessionId,
      })
    ).toThrow();
    expect(() =>
      validateCloudAgentAuthorityRequest(scope, procedure, input, scope.expiresAt)
    ).toThrow();
    expect(cloudAgentAuthorityInputSchema(scope, procedure)).toHaveProperty(
      'additionalProperties',
      false
    );
  });

  it('validates tool-part detail lookups with the shared contract bounds', () => {
    const procedure = 'cloudAgentNext.getSessionToolPartDetail';
    const request = {
      sessionId: childSessionId,
      kiloSessionId: 'ses_0123456789abAbCdEfGhIjKlMn',
      messageId: 'message-1',
      partId: 'part-1',
      callId: 'call-1',
    };
    expect(validateCloudAgentAuthorityRequest(scope, procedure, request)).toEqual(request);
    const storedRequest = { ...request, kiloSessionId: 'legacy-session-id' };
    expect(validateCloudAgentAuthorityRequest(scope, procedure, storedRequest)).toEqual(
      storedRequest
    );
    for (const kiloSessionId of ['', 'x'.repeat(256), 'legacy/session', 'legacy session', '..']) {
      expect(() =>
        validateCloudAgentAuthorityRequest(scope, procedure, { ...request, kiloSessionId })
      ).toThrow();
    }
    expect(
      validateCloudAgentAuthorityRequest(scope, procedure, {
        sessionId: childSessionId,
        messageId: 'message-1',
        partId: 'part-1',
      })
    ).toEqual({ sessionId: childSessionId, messageId: 'message-1', partId: 'part-1' });
    expect(
      validateCloudAgentAuthorityRequest(
        { ...scope, organizationId },
        `organizations.${procedure}`,
        { ...request, organizationId }
      )
    ).toMatchObject(request);

    for (const field of ['messageId', 'partId', 'callId'] as const) {
      expect(() =>
        validateCloudAgentAuthorityRequest(scope, procedure, {
          sessionId: childSessionId,
          messageId: 'message-1',
          partId: 'part-1',
          [field]: '',
        })
      ).toThrow();
      expect(() =>
        validateCloudAgentAuthorityRequest(scope, procedure, {
          sessionId: childSessionId,
          messageId: 'message-1',
          partId: 'part-1',
          [field]: 'x'.repeat(257),
        })
      ).toThrow();
    }
    expect(() =>
      validateCloudAgentAuthorityRequest(scope, procedure, {
        sessionId: childSessionId,
        messageId: 'message-1',
        partId: 'part-1',
        expectedRootKiloSessionId: request.kiloSessionId,
      })
    ).toThrow();
    const schema = cloudAgentAuthorityInputSchema(scope, procedure);
    expect(schema).toHaveProperty('additionalProperties', false);
    expect(schema.required).toEqual(expect.arrayContaining(['sessionId', 'messageId', 'partId']));
  });

  it('accepts stored Kilo session ids only on history reads', () => {
    const procedure = 'cloudAgentNext.getSessionMessagesPage';
    const request = { sessionId: childSessionId, kiloSessionId: 'legacy-session-id' };
    expect(validateCloudAgentAuthorityRequest(scope, procedure, request)).toEqual(request);
    for (const kiloSessionId of ['', 'x'.repeat(256), 'legacy/session', 'legacy session', '..']) {
      expect(() =>
        validateCloudAgentAuthorityRequest(scope, procedure, {
          sessionId: childSessionId,
          kiloSessionId,
        })
      ).toThrow();
    }

    const createProcedure = 'cloudAgentNext.createWorktreeChat';
    const createRequest = {
      cloudAgentSessionId: childSessionId,
      operationKey: '33333333-3333-4333-8333-333333333333',
      kiloSessionId: 'legacy-session-id',
    };
    expect(() =>
      validateCloudAgentAuthorityRequest(scope, createProcedure, createRequest)
    ).toThrow();
    const canonicalCreateRequest = {
      ...createRequest,
      kiloSessionId: 'ses_12345678901234567890123456',
    };
    expect(
      validateCloudAgentAuthorityRequest(scope, createProcedure, canonicalCreateRequest)
    ).toEqual(canonicalCreateRequest);
  });

  it('rejects follow-up configuration, commands, whitespace prompts, and malformed identities', () => {
    const request = {
      cloudAgentSessionId: childSessionId,
      messageId,
      payload: { type: 'prompt', prompt: 'Continue', mode: 'code', model: 'provider/model' },
    };
    for (const payload of [
      { ...request.payload, prompt: '   ' },
      { ...request.payload, mcpServers: {} },
      { type: 'command', command: 'run', arguments: '' },
    ]) {
      expect(() =>
        validateCloudAgentAuthorityRequest(scope, 'cloudAgentNext.sendMessage', {
          ...request,
          payload,
        })
      ).toThrow();
    }
    for (const extra of [
      { cloudAgentSessionId: 'ses_not_a_cloud_session' },
      { messageId: 'invalid-message-id' },
      { attachments: {} },
      { callbackTarget: { url: 'session:parent' } },
      { envVars: { TOKEN: 'not-allowed' } },
    ]) {
      expect(() =>
        validateCloudAgentAuthorityRequest(scope, 'cloudAgentNext.sendMessage', {
          ...request,
          ...extra,
        })
      ).toThrow();
    }
  });

  it('rejects unknown procedure kinds and mixed-scope batches', () => {
    expect(() => cloudAgentAuthorityProcedureKind('cloudAgentNext.deleteSession')).toThrow();
    expect(() => cloudAgentAuthorityProcedureKind('user.getMe')).toThrow();
    expect(
      isCloudAgentAuthorityHttpPathAllowed(
        scope,
        '/api/trpc/cloudAgentNext.getSession,cloudAgentNext.getMessageResult'
      )
    ).toBe(true);
    expect(
      isCloudAgentAuthorityHttpPathAllowed(
        scope,
        '/api/trpc/cloudAgentNext.getSession,organizations.cloudAgentNext.getSession'
      )
    ).toBe(false);
  });

  it('allows repository discovery and limits Bitbucket repository listing to organizations', () => {
    expect(cloudAgentAuthorityProcedures(scope)).toEqual(
      expect.arrayContaining([
        'cloudAgentNext.listGitHubRepositories',
        'cloudAgentNext.listGitLabRepositories',
        'cloudAgentNext.listRepositoryBranches',
      ])
    );
    expect(cloudAgentAuthorityProcedures(scope)).not.toContain(
      'cloudAgentNext.listBitbucketRepositories'
    );
    expect(cloudAgentAuthorityProcedures({ ...scope, organizationId })).toContain(
      'organizations.cloudAgentNext.listBitbucketRepositories'
    );
    expect(cloudAgentAuthorityProcedureKind('models.list')).toBe('query');
    expect(cloudAgentAuthorityProcedureKind('cloudEnvironments.list')).toBe('query');
  });

  it.each([
    ['personal', scope],
    ['organization', { ...scope, organizationId }],
  ] as const)('accepts strict models.list discovery for %s authority', (_label, authority) => {
    expect(validateCloudAgentAuthorityRequest(authority, 'models.list', undefined)).toBeUndefined();
    expect(validateCloudAgentAuthorityRequest(authority, 'models.list', {})).toEqual({});
    expect(cloudAgentAuthorityInputSchema(authority, 'models.list')).toMatchObject({
      type: 'object',
      additionalProperties: false,
    });
    expect(cloudAgentAuthorityInputSchema(authority, 'models.list')).not.toHaveProperty(
      'properties.organizationId'
    );
    expect(isCloudAgentAuthorityHttpPathAllowed(authority, '/api/trpc/models.list')).toBe(true);
  });

  it.each([
    ['null', null],
    ['array', []],
    ['extra field', { extra: true }],
    ['organizationId', { organizationId }],
    ['limit', { limit: 1 }],
  ] as const)('rejects widened models.list input: %s', (_label, input) => {
    expect(() => validateCloudAgentAuthorityRequest(scope, 'models.list', input)).toThrow();
    expect(() =>
      validateCloudAgentAuthorityRequest({ ...scope, organizationId }, 'models.list', input)
    ).toThrow();
  });

  it.each([
    'models.preferred',
    'models.customPricing',
    'models.get',
    'organizations.models.list',
    'organizations.cloudAgentNext.models.list',
  ])('does not permit adjacent models path %s', procedure => {
    expect(cloudAgentAuthorityProcedures(scope)).not.toContain(procedure);
    expect(() => cloudAgentAuthorityProcedureKind(procedure)).toThrow();
    expect(() => cloudAgentAuthorityInputSchema(scope, procedure)).toThrow();
    expect(() => validateCloudAgentAuthorityRequest(scope, procedure, {})).toThrow();
    expect(isCloudAgentAuthorityHttpPathAllowed(scope, `/api/trpc/${procedure}`)).toBe(false);
  });

  it('expires models.list discovery with the authority', () => {
    expect(() =>
      validateCloudAgentAuthorityRequest(scope, 'models.list', {}, scope.expiresAt)
    ).toThrow();
    expect(
      isCloudAgentAuthorityHttpPathAllowed(
        { ...scope, expiresAt: now - 1 },
        '/api/trpc/models.list'
      )
    ).toBe(false);
  });

  it('rejects HTTP batches mixing models.list with a forbidden or cross-scope path', () => {
    expect(
      isCloudAgentAuthorityHttpPathAllowed(scope, '/api/trpc/models.list,models.preferred')
    ).toBe(false);
    expect(isCloudAgentAuthorityHttpPathAllowed(scope, '/api/trpc/models.list,user.getMe')).toBe(
      false
    );
    expect(
      isCloudAgentAuthorityHttpPathAllowed(
        scope,
        '/api/trpc/models.list,organizations.cloudAgentNext.getSession'
      )
    ).toBe(false);
    expect(
      isCloudAgentAuthorityHttpPathAllowed(
        { ...scope, organizationId },
        '/api/trpc/models.list,cloudAgentNext.getSession'
      )
    ).toBe(false);
    expect(
      isCloudAgentAuthorityHttpPathAllowed(scope, '/api/trpc/models.list,cloudAgentNext.getSession')
    ).toBe(true);
    expect(
      isCloudAgentAuthorityHttpPathAllowed(
        { ...scope, organizationId },
        '/api/trpc/models.list,organizations.cloudAgentNext.getSession'
      )
    ).toBe(true);
  });

  it.each([
    ['personal', scope],
    ['organization', { ...scope, organizationId }],
  ] as const)('permits scoped environment listing for %s authority', (_label, authority) => {
    const repository = { platform: 'github', fullName: 'acme/repo' };
    const input =
      authority.organizationId === null ? { repository } : { repository, organizationId };
    expect(validateCloudAgentAuthorityRequest(authority, 'cloudEnvironments.list', input)).toEqual(
      input
    );
    expect(cloudAgentAuthorityProcedureKind('cloudEnvironments.list')).toBe('query');
    expect(cloudAgentAuthorityInputSchema(authority, 'cloudEnvironments.list')).toMatchObject({
      type: 'object',
      additionalProperties: false,
      properties: {
        repository: { oneOf: expect.any(Array) },
        ...(authority.organizationId === null
          ? {}
          : { organizationId: { const: authority.organizationId } }),
      },
      required: expect.arrayContaining(['repository']),
    });
    expect(
      isCloudAgentAuthorityHttpPathAllowed(authority, '/api/trpc/cloudEnvironments.list')
    ).toBe(true);
  });

  it.each([
    ['null', null],
    ['array', []],
    ['missing repository', {}],
    ['extra field', { repository: { platform: 'github', fullName: 'acme/repo' }, extra: true }],
    ['unknown platform', { repository: { platform: 'local', fullName: 'acme/repo' } }],
    ['gitlab repository without a project path', { repository: { platform: 'gitlab' } }],
    [
      'bitbucket repository without a repository UUID',
      {
        repository: {
          platform: 'bitbucket',
          workspaceUuid: organizationId,
        },
      },
    ],
    ['empty repository', { repository: { platform: 'github', fullName: '' } }],
    [
      'widened repository',
      {
        repository: { platform: 'github', fullName: 'acme/repo', workspaceUuid: organizationId },
      },
    ],
    [
      'organizationId on personal authority',
      { repository: { platform: 'github', fullName: 'acme/repo' }, organizationId },
    ],
  ] as const)('rejects widened cloudEnvironments.list input: %s', (_label, input) => {
    expect(() =>
      validateCloudAgentAuthorityRequest(scope, 'cloudEnvironments.list', input)
    ).toThrow();
  });

  it.each([
    ['missing organizationId', { repository: { platform: 'github', fullName: 'acme/repo' } }],
    [
      'other organizationId',
      {
        repository: { platform: 'github', fullName: 'acme/repo' },
        organizationId: '33333333-3333-4333-8333-333333333333',
      },
    ],
  ] as const)('binds organization environment listing: %s', (_label, input) => {
    expect(() =>
      validateCloudAgentAuthorityRequest(
        { ...scope, organizationId },
        'cloudEnvironments.list',
        input
      )
    ).toThrow();
  });

  it.each([
    'cloudEnvironments.listAll',
    'cloudEnvironments.get',
    'cloudEnvironments.create',
    'cloudEnvironments.update',
    'cloudEnvironments.delete',
    'organizations.cloudEnvironments.list',
  ])('does not permit adjacent environment path %s', procedure => {
    expect(cloudAgentAuthorityProcedures(scope)).not.toContain(procedure);
    expect(() => cloudAgentAuthorityProcedureKind(procedure)).toThrow();
    expect(() => cloudAgentAuthorityInputSchema(scope, procedure)).toThrow();
    expect(() =>
      validateCloudAgentAuthorityRequest(scope, procedure, {
        repository: { platform: 'github', fullName: 'acme/repo' },
      })
    ).toThrow();
    expect(isCloudAgentAuthorityHttpPathAllowed(scope, `/api/trpc/${procedure}`)).toBe(false);
  });

  it('expires environment listing with the authority', () => {
    expect(() =>
      validateCloudAgentAuthorityRequest(
        scope,
        'cloudEnvironments.list',
        { repository: { platform: 'github', fullName: 'acme/repo' } },
        scope.expiresAt
      )
    ).toThrow();
    expect(
      isCloudAgentAuthorityHttpPathAllowed(
        { ...scope, expiresAt: now - 1 },
        '/api/trpc/cloudEnvironments.list'
      )
    ).toBe(false);
  });

  it('accepts the requested environment on a launch', () => {
    const requestedEnvironment = {
      id: organizationId,
      repositories: [
        { repoFullName: 'acme/other', branch: 'feature/child' },
        { repoFullName: 'acme/third' },
      ],
    };
    const request = { ...launch, requestedEnvironment };
    expect(
      validateCloudAgentAuthorityRequest(scope, 'cloudAgentNext.prepareSession', request)
    ).toEqual(request);
    expect(cloudAgentAuthorityInputSchema(scope)).toMatchObject({
      properties: {
        requestedEnvironment: { type: 'object' },
      },
    });
    expect(
      validateCloudAgentAuthorityRequest(scope, 'cloudAgentNext.prepareSession', {
        ...launch,
        requestedEnvironment: { id: organizationId },
      })
    ).toMatchObject({ requestedEnvironment: { id: organizationId } });
  });

  it.each([
    { requestedEnvironment: { id: 'not-a-uuid' } },
    { requestedEnvironment: { id: organizationId, extra: true } },
    { requestedEnvironment: { id: organizationId, repositories: [{ repoFullName: '' }] } },
    {
      requestedEnvironment: {
        id: organizationId,
        repositories: [{ repoFullName: 'acme/other', branch: '' }],
      },
    },
    {
      requestedEnvironment: {
        id: organizationId,
        repositories: [{ repoFullName: 'acme/other', branch: 'b'.repeat(256) }],
      },
    },
    {
      requestedEnvironment: {
        id: organizationId,
        repositories: Array.from({ length: 101 }, () => ({ repoFullName: 'acme/other' })),
      },
    },
    {
      requestedEnvironment: {
        id: organizationId,
        repositories: [{ repoFullName: 'acme/other', extra: true }],
      },
    },
    { requireEnvironmentChoice: true },
    { requireEnvironmentChoice: false },
    { requireEnvironmentChoice: 'true' },
  ])('rejects widened or invalid launch environment input: %j', override => {
    expect(() =>
      validateCloudAgentAuthorityRequest(scope, 'cloudAgentNext.prepareSession', {
        ...launch,
        ...override,
      })
    ).toThrow();
  });
});

describe('environment setup authority', () => {
  const setupRunId = '66666666-6666-4666-8666-666666666666';
  const otherRunId = '88888888-8888-4888-8888-888888888888';
  const draftEnvironmentId = '77777777-7777-4777-8777-777777777777';
  const otherEnvironmentId = '99999999-9999-4999-8999-999999999999';
  const setupChildSessionId = 'workspace_33333333-3333-4333-8333-333333333333';
  const setupScope: CloudAgentAuthority = {
    ...scope,
    environmentSetup: { runId: setupRunId, environmentId: draftEnvironmentId },
  };
  const updateDraft = {
    runId: setupRunId,
    expectedRevision: 3,
  };
  const verificationLaunch = {
    ...launch,
    requestedEnvironment: { id: draftEnvironmentId },
    verificationOf: { runId: setupRunId },
  };

  it('binds the claim to one run and draft without extra keys', () => {
    expect(CloudAgentAuthoritySchema.parse(setupScope)).toEqual(setupScope);
    expect(
      CloudAgentAuthoritySchema.safeParse({
        ...scope,
        environmentSetup: {
          runId: setupRunId,
          environmentId: draftEnvironmentId,
          role: 'setup',
        },
      }).success
    ).toBe(false);
  });

  it.each([null, organizationId])(
    'exposes the egress audit and agent procedures to a claimed %s authority',
    org => {
      const prefix = org === null ? 'cloudAgentNext' : 'organizations.cloudAgentNext';
      const authority = { ...setupScope, organizationId: org };
      const procedures = cloudAgentAuthorityProcedures(authority);
      expect(procedures).toEqual(
        expect.arrayContaining([
          `${prefix}.getEgressAudit`,
          ...Object.keys(environmentSetupAgentOperations).map(name =>
            environmentSetupProcedure(name as keyof typeof environmentSetupAgentOperations)
          ),
        ])
      );
      expect(cloudAgentAuthorityProcedureKind(`${prefix}.getEgressAudit`)).toBe('query');
      const auditInput = {
        cloudAgentSessionId: setupChildSessionId,
        ...(org === null ? {} : { organizationId: org }),
      };
      expect(
        validateCloudAgentAuthorityRequest(authority, `${prefix}.getEgressAudit`, auditInput)
      ).toEqual(auditInput);
    }
  );

  it('withholds setup procedures and the egress audit without the claim', () => {
    for (const procedure of [
      'cloudEnvironments.setupRuns.agent.getDraft',
      'cloudEnvironments.setupRuns.agent.updateDraft',
      'cloudAgentNext.getEgressAudit',
    ]) {
      expect(cloudAgentAuthorityProcedures(scope)).not.toContain(procedure);
      expect(() => validateCloudAgentAuthorityRequest(scope, procedure, {})).toThrow();
      expect(() => cloudAgentAuthorityInputSchema(scope, procedure)).toThrow();
      expect(isCloudAgentAuthorityHttpPathAllowed(scope, `/api/trpc/${procedure}`)).toBe(false);
    }
  });

  it('pins agent operations to the claimed run and advertises no runId', () => {
    const procedure = 'cloudEnvironments.setupRuns.agent.updateDraft';
    expect(cloudAgentAuthorityProcedureKind(procedure)).toBe('mutation');
    expect(validateCloudAgentAuthorityRequest(setupScope, procedure, updateDraft)).toEqual(
      updateDraft
    );
    for (const runId of [otherRunId, undefined]) {
      expect(() =>
        validateCloudAgentAuthorityRequest(setupScope, procedure, { ...updateDraft, runId })
      ).toThrow();
    }
    const schema = cloudAgentAuthorityInputSchema(setupScope, procedure);
    expect(schema).toMatchObject({ additionalProperties: false });
    expect(schema).not.toHaveProperty('properties.runId');
    expect(schema).toHaveProperty('required', expect.arrayContaining(['expectedRevision']));
  });

  it('rejects agent network host requests and required host updates', () => {
    const requestNetworkHosts = 'cloudEnvironments.setupRuns.agent.requestNetworkHosts';
    const updateDraftProcedure = 'cloudEnvironments.setupRuns.agent.updateDraft';
    expect(cloudAgentAuthorityProcedures(setupScope)).not.toContain(requestNetworkHosts);
    expect(() => cloudAgentAuthorityInputSchema(setupScope, requestNetworkHosts)).toThrow();
    expect(() =>
      validateCloudAgentAuthorityRequest(setupScope, requestNetworkHosts, {
        runId: setupRunId,
        hosts: [{ host: 'registry.npmjs.org', reason: 'Install dependencies' }],
      })
    ).toThrow();
    expect(() =>
      validateCloudAgentAuthorityRequest(setupScope, updateDraftProcedure, {
        ...updateDraft,
        requiredHosts: ['registry.npmjs.org'],
      })
    ).toThrow();
  });

  it('allows only a matching draft and verification launch pair', () => {
    const procedure = 'cloudAgentNext.prepareSession';
    expect(validateCloudAgentAuthorityRequest(setupScope, procedure, verificationLaunch)).toEqual(
      verificationLaunch
    );
    for (const request of [
      { ...launch, requestedEnvironment: { id: draftEnvironmentId } },
      { ...launch, verificationOf: { runId: setupRunId } },
      { ...verificationLaunch, requestedEnvironment: { id: otherEnvironmentId } },
      { ...verificationLaunch, verificationOf: { runId: otherRunId } },
      { ...verificationLaunch, requestedEnvironment: { id: draftEnvironmentId, extra: true } },
    ]) {
      expect(() => validateCloudAgentAuthorityRequest(setupScope, procedure, request)).toThrow();
    }
    expect(() =>
      validateCloudAgentAuthorityRequest(scope, procedure, verificationLaunch)
    ).toThrow();
  });

  it('never advertises draft or verification launch fields', () => {
    for (const authority of [scope, setupScope]) {
      const schema = cloudAgentAuthorityInputSchema(authority, 'cloudAgentNext.prepareSession');
      if (authority.environmentSetup)
        expect(schema).not.toHaveProperty('properties.requestedEnvironment');
      else expect(schema).toHaveProperty('properties.requestedEnvironment');
      expect(schema).not.toHaveProperty('properties.verificationOf');
      expect(schema).toHaveProperty('additionalProperties', false);
    }
  });
});

describe('scoped JWT policy', () => {
  it('retains verified scope and cannot exchange for a human credential', async () => {
    const auth = await verifyKiloTokenForPolicy(await sign(claims()), secret, {
      audience: 'kilo-api',
      mode: 'required',
    });
    expect(auth.claims.cloudAgentAuthority).toEqual(scope);
    expect(Object.isFrozen(auth.claims.cloudAgentAuthority)).toBe(true);
    expect(isKiloCredentialExchangeEligible(auth, { legacy: 'five-year-api' })).toBe(false);
  });
  it.each([
    { aud: ['kilo-api', 'cloud-agent-next'] },
    { aud: 'kilo-gateway' },
    { aud: undefined },
    { tokenPurpose: 'human-api' },
    { credentialExchange: true },
    { exp: scope.expiresAt + 1 },
    { iat: scope.expiresAt },
    { iat: now + 1 },
    { kiloUserId: 'other-user' },
    { organizationId },
    { apiTokenPepper: undefined },
    {
      runtimeAdmission: {
        source: 'user',
        authorizationUserId: scope.ownerId,
        authorizationPepper: null,
      },
    },
    {
      runtimeAuthorization: {
        id: organizationId,
        resourceKind: 'cloud-agent-next',
        resourceId: scope.parentSessionId,
      },
    },
    { isAdmin: true },
    { unknownRestriction: false },
    { cloudAgentAuthority: { ...scope, extra: true } },
  ])('all verification paths reject widened claims %j', async overrides => {
    const token = await sign(claims(overrides));
    await expect(
      verifyKiloTokenForPolicy(token, secret, { audience: 'kilo-api', mode: 'allow-legacy' })
    ).rejects.toThrow();
    await expect(
      verifyKiloTokenForResource(token, secret, { audience: 'kilo-api', mode: 'allow-legacy' })
    ).rejects.toThrow();
    await expect(verifyKiloToken(token, secret, { audience: 'kilo-api' })).rejects.toThrow();
  });
  it('keeps a session-length credential valid after fifteen minutes', async () => {
    const token = await sign(claims({ iat: now - 1 }));
    vi.setSystemTime(new Date((now + 3600) * 1000));
    await expect(
      verifyKiloTokenForPolicy(token, secret, { audience: 'kilo-api', mode: 'required' })
    ).resolves.toMatchObject({ claims: { cloudAgentAuthority: scope } });
  });
  it('rejects forged and expired credentials without downgrade', async () => {
    await expect(
      verifyKiloTokenForPolicy(await sign(claims(), 'forged-fixture-secret'), secret, {
        audience: 'kilo-api',
        mode: 'allow-legacy',
      })
    ).rejects.toThrow();
    vi.setSystemTime(new Date(scope.expiresAt * 1000));
    await expect(
      verifyKiloTokenForPolicy(await sign(claims()), secret, {
        audience: 'kilo-api',
        mode: 'allow-legacy',
      })
    ).rejects.toThrow();
  });
  it('binds signed organization and preserves session expiration', () => {
    expect(() =>
      buildModernKiloTokenPayload({
        userId: scope.ownerId,
        pepper: null,
        audience: 'cloud-agent-next',
        issuedAt: now,
        expiresAt: scope.expiresAt,
        tokenPurpose: 'delegated-workload',
        credentialExchange: false,
        extra: { cloudAgentAuthority: { ...scope, organizationId } },
      })
    ).toThrow();
    expect(
      buildModernKiloTokenPayload({
        userId: scope.ownerId,
        pepper: null,
        audience: 'cloud-agent-next',
        issuedAt: now,
        expiresAt: scope.expiresAt,
        tokenPurpose: 'delegated-workload',
        credentialExchange: false,
        extra: { organizationId, cloudAgentAuthority: { ...scope, organizationId } },
      }).cloudAgentAuthority
    ).toMatchObject({ organizationId });
  });
});

describe('organization binding parity', () => {
  type Verdict = 'accepted' | 'refused';
  type OrganizationVariant = 'omitted' | 'own' | 'other' | 'null' | 'empty string' | 'non-string';
  type OrganizationBindingRow = {
    authority: 'personal' | 'organization';
    authorityValue: CloudAgentAuthority;
    procedure: string;
    body: Record<string, unknown>;
    expected: Record<OrganizationVariant, Verdict>;
  };

  const otherOrganizationId = '33333333-3333-4333-8333-333333333333';
  const organizationAuthority: CloudAgentAuthority = { ...scope, organizationId };
  const environmentRequest = { repository: { platform: 'github', fullName: 'acme/repo' } };
  const variants: OrganizationVariant[] = [
    'omitted',
    'own',
    'other',
    'null',
    'empty string',
    'non-string',
  ];

  function organizationValue(variant: OrganizationVariant, authority: CloudAgentAuthority) {
    switch (variant) {
      case 'omitted':
      case 'null':
        return null;
      case 'own':
        return authority.organizationId ?? organizationId;
      case 'other':
        return otherOrganizationId;
      case 'empty string':
        return '';
      case 'non-string':
        return 123;
    }
  }

  function requestBody(
    body: Record<string, unknown>,
    variant: OrganizationVariant,
    authority: CloudAgentAuthority
  ): Record<string, unknown> {
    if (variant === 'omitted') {
      return { ...body };
    }
    return { ...body, organizationId: organizationValue(variant, authority) };
  }

  function schemaVerdict(
    authority: CloudAgentAuthority,
    procedure: string,
    input: unknown
  ): Verdict {
    const schema: Schema = cloudAgentAuthorityInputSchema(authority, procedure) as Schema;
    return new Validator(schema, '2020-12').validate(input).valid ? 'accepted' : 'refused';
  }

  function validatorVerdict(
    authority: CloudAgentAuthority,
    procedure: string,
    input: unknown
  ): { verdict: Verdict; refusal: unknown } {
    try {
      validateCloudAgentAuthorityRequest(authority, procedure, input, now);
      return { verdict: 'accepted', refusal: undefined };
    } catch (error) {
      return { verdict: 'refused', refusal: error };
    }
  }

  const rows: OrganizationBindingRow[] = [
    {
      authority: 'personal',
      authorityValue: scope,
      procedure: 'cloudAgentNext.prepareSession',
      body: launch,
      expected: {
        omitted: 'accepted',
        own: 'refused',
        other: 'refused',
        null: 'refused',
        'empty string': 'refused',
        'non-string': 'refused',
      },
    },
    {
      authority: 'organization',
      authorityValue: organizationAuthority,
      procedure: 'organizations.cloudAgentNext.prepareSession',
      body: launch,
      expected: {
        omitted: 'refused',
        own: 'accepted',
        other: 'refused',
        null: 'refused',
        'empty string': 'refused',
        'non-string': 'refused',
      },
    },
    {
      authority: 'personal',
      authorityValue: scope,
      procedure: 'cloudEnvironments.list',
      body: environmentRequest,
      expected: {
        omitted: 'accepted',
        own: 'refused',
        other: 'refused',
        null: 'refused',
        'empty string': 'refused',
        'non-string': 'refused',
      },
    },
    {
      authority: 'organization',
      authorityValue: organizationAuthority,
      procedure: 'cloudEnvironments.list',
      body: environmentRequest,
      expected: {
        omitted: 'refused',
        own: 'accepted',
        other: 'refused',
        null: 'refused',
        'empty string': 'refused',
        'non-string': 'refused',
      },
    },
    {
      authority: 'personal',
      authorityValue: scope,
      procedure: 'workspaceFolders.list',
      body: {},
      expected: {
        omitted: 'refused',
        own: 'refused',
        other: 'refused',
        null: 'accepted',
        'empty string': 'refused',
        'non-string': 'refused',
      },
    },
    {
      authority: 'organization',
      authorityValue: organizationAuthority,
      procedure: 'workspaceFolders.list',
      body: {},
      expected: {
        omitted: 'refused',
        own: 'accepted',
        other: 'refused',
        null: 'refused',
        'empty string': 'refused',
        'non-string': 'refused',
      },
    },
  ];

  const matrix = rows.flatMap(row =>
    variants.map(variant => ({
      ...row,
      variant,
      input: requestBody(row.body, variant, row.authorityValue),
      expected: row.expected[variant],
    }))
  );

  it.each(matrix)(
    'advertised schema and validator agree on $authority $procedure with $variant organizationId',
    ({ authorityValue, procedure, input, expected }) => {
      const validated = validatorVerdict(authorityValue, procedure, input);
      expect(schemaVerdict(authorityValue, procedure, input)).toBe(expected);
      expect(validated.verdict).toBe(expected);
      const stringOrganizationId =
        typeof input.organizationId === 'string' ? input.organizationId : '';
      if (
        expected === 'refused' &&
        stringOrganizationId !== '' &&
        !procedure.startsWith('workspaceFolders.')
      ) {
        expect(validated.refusal instanceof Error ? validated.refusal.message : null).toBe(
          'Cloud Agent launch exceeds its authority'
        );
      }
    }
  );
});

describe('precomputed cloud agent authority contracts', () => {
  const setupScope: CloudAgentAuthority = {
    ...scope,
    environmentSetup: {
      runId: '66666666-6666-4666-8666-666666666666',
      environmentId: '77777777-7777-4777-8777-777777777777',
    },
  };

  it('reuses precomputed schemas instead of rebuilding them on hot paths', () => {
    const schemaBuilds = zodCounters.toJSONSchema;
    expect(cloudAgentAuthorityProcedures(scope)).toContain('cloudAgentNext.prepareSession');
    validateCloudAgentAuthorityRequest(scope, 'cloudAgentNext.prepareSession', launch);
    validateCloudAgentAuthorityRequest(scope, 'models.list', {});
    validateCloudAgentAuthorityRequest(scope, 'cloudEnvironments.list', {
      repository: { platform: 'github', fullName: 'acme/repo' },
    });
    cloudAgentAuthorityInputSchema(scope, 'models.list');
    cloudAgentAuthorityInputSchema(scope, 'cloudEnvironments.list');
    cloudAgentAuthorityInputSchema(scope, 'cloudAgentNext.prepareSession');
    cloudAgentAuthorityInputSchema(scope, 'cloudAgentNext.getSession');
    cloudAgentAuthorityInputSchema(scope, 'workspaceFolders.moveWorktree');
    cloudAgentAuthorityInputSchema(setupScope, 'cloudEnvironments.setupRuns.agent.updateDraft');
    expect(zodCounters.toJSONSchema).toBe(schemaBuilds);
  });

  it('returns isolated procedure lists and advertised schemas', () => {
    const procedures = cloudAgentAuthorityProcedures(scope);
    procedures.push('cloudAgentNext.injected');
    expect(cloudAgentAuthorityProcedures(scope)).not.toContain('cloudAgentNext.injected');

    const organizationAuthority = { ...scope, organizationId };
    const schema = cloudAgentAuthorityInputSchema(
      organizationAuthority,
      'workspaceFolders.moveWorktree'
    );
    const properties = schema.properties as Record<string, Record<string, unknown>>;
    properties.organizationId.const = 'tampered';
    expect(
      cloudAgentAuthorityInputSchema(organizationAuthority, 'workspaceFolders.moveWorktree')
    ).toMatchObject({ properties: { organizationId: { const: organizationId } } });
  });

  it('typechecks cleanly under strict downstream compiler flags', () => {
    const packageRoot = fileURLToPath(new URL('..', import.meta.url));
    const filePath = fileURLToPath(new URL('./cloud-agent-authority.ts', import.meta.url));
    const tscBin = path.resolve(
      path.dirname(createRequire(import.meta.url).resolve('typescript/package.json')),
      'bin/tsc'
    );
    const result = spawnSync(
      process.execPath,
      [
        tscBin,
        '--ignoreConfig',
        '--noEmit',
        '--strict',
        '--skipLibCheck',
        '--isolatedModules',
        '--noImplicitReturns',
        '--noFallthroughCasesInSwitch',
        '--noUncheckedIndexedAccess',
        '--noPropertyAccessFromIndexSignature',
        '--exactOptionalPropertyTypes',
        '--module',
        'ESNext',
        '--moduleResolution',
        'bundler',
        '--target',
        'es2022',
        '--lib',
        'esnext,webworker',
        '--types',
        'node',
        filePath,
      ],
      { cwd: packageRoot, encoding: 'utf8' }
    );
    expect({
      status: result.status,
      output: `${result.stdout}${result.stderr}`.trim(),
    }).toEqual({ status: 0, output: '' });
  }, 15_000);

  it('rejects mismatched organization and environment setup run bindings', () => {
    expect(() =>
      validateCloudAgentAuthorityRequest(
        { ...scope, organizationId },
        'organizations.cloudAgentNext.prepareSession',
        { ...launch, organizationId: '33333333-3333-4333-8333-333333333333' }
      )
    ).toThrow('Cloud Agent launch exceeds its authority');
    expect(() =>
      validateCloudAgentAuthorityRequest(
        setupScope,
        'cloudEnvironments.setupRuns.agent.updateDraft',
        { runId: '88888888-8888-4888-8888-888888888888', expectedRevision: 1 }
      )
    ).toThrow();
  });
});

describe('environment setup advertised input', () => {
  it('does not require the hidden run id for getDraft', () => {
    const authority: CloudAgentAuthority = {
      version: 1,
      ownerId: 'user',
      parentSessionId: 'workspace_11111111-1111-4111-8111-111111111111',
      organizationId: null,
      authorizationId: '22222222-2222-4222-8222-222222222222',
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
      environmentSetup: {
        runId: '33333333-3333-4333-8333-333333333333',
        environmentId: '44444444-4444-4444-8444-444444444444',
      },
    };
    const schema = cloudAgentAuthorityInputSchema(authority, environmentSetupProcedure('getDraft'));
    expect(schema.required).toEqual([]);
    expect(schema.properties).not.toHaveProperty('runId');
  });
});

describe('worker management procedure metadata', () => {
  const authority: CloudAgentAuthority = {
    ...scope,
    environmentSetup: {
      runId: '33333333-3333-4333-8333-333333333333',
      environmentId: '44444444-4444-4444-8444-444444444444',
    },
  };

  it('derives every management procedure from the canonical child registries', () => {
    for (const [path, spec] of Object.entries(cloudAgentManagementProcedures)) {
      const procedure = `cloudAgentNext.${spec.base}`;
      expect(cloudAgentAuthorityProcedures(authority)).toContain(procedure);
      expect(cloudAgentAuthorityProcedureKind(procedure)).toBe(spec.kind);
      expect(typeof path).toBe('string');
    }
  });

  it('keeps the sendMessageV2 alias while leaving raw sendMessage outside management', () => {
    expect(cloudAgentManagementProcedures.sendMessageV2).toEqual({
      base: 'sendMessage',
      kind: 'mutation',
    });
    expect(Object.hasOwn(cloudAgentManagementProcedures, 'sendMessage')).toBe(false);
    expect(cloudAgentManagementProcedures.getEgressAudit).toEqual({
      base: 'getEgressAudit',
      kind: 'query',
    });
  });

  it('does not classify non-management child operations as management paths', () => {
    for (const path of [
      'prepareSession',
      'listGitHubRepositories',
      'listGitLabRepositories',
      'listBitbucketRepositories',
      'listRepositoryBranches',
      'getAttachmentUploadUrl',
      'releasePendingUploads',
      'sendMessage',
    ]) {
      expect(Object.hasOwn(cloudAgentManagementProcedures, path)).toBe(false);
    }
  });
});

describe('workspace anchor session id', () => {
  const worktreeId = 'worktree_12345678-1234-4234-8234-123456789abc';
  const anchorSessionId = 'workspace_12345678-1234-4234-8234-123456789abc';

  it('reserves the workspace id from the worktree uuid', () => {
    expect(workspaceAnchorSessionId(worktreeId)).toBe(anchorSessionId);
    expect(isWorkspaceAnchorSessionId(worktreeId, anchorSessionId)).toBe(true);
    expect(isWorkspaceAnchorSessionId(worktreeId, `${anchorSessionId}0`)).toBe(false);
  });

  it.each([
    'workspace_12345678-1234-4234-8234-123456789abc',
    'worktree_invalid',
    'worktree_12345678-1234-1234-1234-123456789abc',
    'worktree_12345678-1234-4234-8234-123456789ab',
  ])('refuses a worktree id that has no anchor: %s', worktreeId => {
    expect(workspaceAnchorSessionId(worktreeId)).toBeUndefined();
  });
});

describe('cloud agent attachment policy', () => {
  const messageUuid = '123e4567-e89b-12d3-a456-426614174000';
  const filename = (extension: string) => `123e4567-e89b-12d3-a456-426614174001.${extension}`;

  it.each(['exe', 'dll', 'msi', 'com', 'scr', 'apk', 'ipa', 'dmg', 'pkg'])(
    'rejects deny-listed extension %s',
    extension => {
      expect(
        AttachmentsSchema.safeParse({ path: messageUuid, files: [filename(extension)] }).success
      ).toBe(false);
    }
  );

  it('resolves prompt and download MIME from the single canonical extension table', () => {
    expect(CLOUD_AGENT_ATTACHMENT_EXTENSION_TO_MIME.html).toBe('text/plain');
    expect(CLOUD_AGENT_ATTACHMENT_EXTENSION_TO_MIME.xml).toBe('text/plain');
    expect(getPromptMimeForExtension('HTML')).toBe('text/plain');
    expect(getPromptMimeForFilename(filename('html'))).toBe('text/plain');
    expect(getPromptMimeForFilename(filename('svg'))).toBe(CLOUD_AGENT_ATTACHMENT_FALLBACK_MIME);
    expect(getPromptMimeForFilename(filename('bin'))).toBe(CLOUD_AGENT_ATTACHMENT_FALLBACK_MIME);
    expect(getPromptMimeForFilename(filename('zip'))).toBe(CLOUD_AGENT_ATTACHMENT_FALLBACK_MIME);
  });

  it('reuses the shared attachment contract instead of maintaining a local copy', () => {
    expect(CLOUD_AGENT_ATTACHMENT_DENIED_EXTENSIONS).toBe(SHARED_DENIED_EXTENSIONS);
    expect(CLOUD_AGENT_ATTACHMENT_EXTENSION_TO_MIME).toBe(SHARED_MIME_BY_EXTENSION);
    expect(CLOUD_AGENT_ATTACHMENT_MAX_COUNT).toBe(SHARED_MAX_COUNT);
    expect(SHARED_MAX_SIZE_BYTES).toBe(20 * 1024 * 1024);
  });

  it('enforces the per-message count limit', () => {
    const files = Array.from(
      { length: CLOUD_AGENT_ATTACHMENT_MAX_COUNT },
      (_, index) => `123e4567-e89b-12d3-a456-42661417400${index + 1}.pdf`
    );
    expect(AttachmentsSchema.safeParse({ path: messageUuid, files }).success).toBe(true);
    expect(
      AttachmentsSchema.safeParse({
        path: messageUuid,
        files: [...files, '123e4567-e89b-12d3-a456-426614174009.pdf'],
      }).success
    ).toBe(false);
  });
});

describe('canonical scoped procedure names', () => {
  const organizationScope: CloudAgentAuthority = { ...scope, organizationId };

  it('derives repository list input from the canonical repository procedures', () => {
    const repositoryProcedures = Object.values(cloudAgentScopedProcedureNames.repositoryList);
    for (const [label, authority] of [
      ['personal', scope],
      ['organization', organizationScope],
    ] as const) {
      const organization = authority.organizationId !== null;
      const schema = cloudAgentRepositoryListInputSchema(authority);
      for (const procedure of repositoryProcedures) {
        const platform = Object.entries(cloudAgentScopedProcedureNames.repositoryList).find(
          ([, value]) => value === procedure
        )![0];
        const allowed = isRepositoryListProcedureAllowed(procedure, organization);
        expect(schema.safeParse({ platform }).success, `${label} ${platform}`).toBe(allowed);
        expect(
          cloudAgentAuthorityProcedures(authority).includes(
            cloudAgentScopedProcedure(authority, procedure)
          ),
          `${label} procedure ${platform}`
        ).toBe(allowed);
      }
      expect(schema.safeParse({ platform: 'github', forceRefresh: true }).success).toBe(true);
      expect(schema.safeParse({ platform: 'bitbucket' }).success).toBe(organization);
      expect(schema.safeParse({ platform: 'github', organizationId }).success).toBe(false);
      expect(schema.safeParse({ platform: 'github', forceRefresh: 'yes' }).success).toBe(false);
    }
  });

  it('resolves personal and organization procedures while preserving scope-neutral paths', () => {
    expect(cloudAgentScopedProcedure(scope, 'getSession')).toBe('cloudAgentNext.getSession');
    expect(cloudAgentScopedProcedure(organizationScope, 'getSession')).toBe(
      'organizations.cloudAgentNext.getSession'
    );
    expect(
      cloudAgentScopedProcedure(scope, cloudAgentScopedProcedureNames.cloudEnvironmentsList)
    ).toBe('cloudEnvironments.list');
    expect(
      cloudAgentScopedProcedure(
        organizationScope,
        cloudAgentScopedProcedureNames.workspaceFolders.grantStatus
      )
    ).toBe('workspaceFolders.grantStatus');
    expect(
      cloudAgentScopedProcedure(organizationScope, cloudAgentScopedProcedureNames.modelsList)
    ).toBe('models.list');
  });

  it('derives child and folder procedure metadata that the authority permits in both scopes', () => {
    const folderNames = Object.values(cloudAgentScopedProcedureNames.workspaceFolders);
    for (const name of Object.values(cloudAgentScopedProcedureNames.childOperations)) {
      if (name !== cloudAgentScopedProcedureNames.repositoryList.bitbucket) {
        expect(cloudAgentAuthorityProcedures(scope)).toContain(
          cloudAgentScopedProcedure(scope, name)
        );
      }
      expect(cloudAgentAuthorityProcedures(organizationScope)).toContain(
        cloudAgentScopedProcedure(organizationScope, name)
      );
    }
    for (const name of folderNames) {
      expect(isCloudAgentFolderProcedure(name)).toBe(true);
      expect(cloudAgentAuthorityProcedures(scope)).toContain(name);
      expect(cloudAgentAuthorityProcedures(organizationScope)).toContain(name);
    }
    expect(isCloudAgentFolderProcedure('cloudAgentNext.getSession')).toBe(false);
  });
});

describe('repository path schemas', () => {
  it('accepts exactly two segments for GitHub and Bitbucket paths', () => {
    expect(githubRepoPathSchema.safeParse('acme/repo').success).toBe(true);
    expect(githubRepoPathSchema.safeParse('group/subgroup/repo').success).toBe(false);
    expect(githubRepoPathSchema.safeParse('repo').success).toBe(false);
  });

  it('bounds each GitHub repository path segment to 100 characters', () => {
    const segment = 'a'.repeat(100);
    expect(githubRepoPathSchema.safeParse(`${segment}/${segment}`).success).toBe(true);
    expect(githubRepoPathSchema.safeParse(`${segment}a/${segment}`).success).toBe(false);
    expect(githubRepoPathSchema.safeParse(`${segment}/${segment}a`).success).toBe(false);
  });

  it('accepts nested GitLab project paths', () => {
    expect(gitlabProjectPathSchema.safeParse('group/project').success).toBe(true);
    expect(gitlabProjectPathSchema.safeParse('group/subgroup/project').success).toBe(true);
    expect(gitlabProjectPathSchema.safeParse('project').success).toBe(false);
  });

  it.each(['owner/..', 'owner/.', '../repo', './repo', 'group/../repo', 'group/./repo'])(
    'rejects dot segments in %s for both platforms',
    path => {
      expect(githubRepoPathSchema.safeParse(path).success).toBe(false);
      expect(gitlabProjectPathSchema.safeParse(path).success).toBe(false);
    }
  );

  it('reports the forbidden dot-segment rule instead of a format mismatch', () => {
    const result = gitlabProjectPathSchema.safeParse('group/../project');
    expect(result.success).toBe(false);
    if (result.success) {
      return;
    }
    expect(result.error.issues.map(issue => issue.message)).toContain(
      'Repository path segments must not be . or ..'
    );
  });
});
