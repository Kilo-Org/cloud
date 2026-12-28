import { afterEach, describe, expect, it, vi } from 'vitest';
import catalogJson from '../catalog.json';
import {
  cloudAgentAuthorityInputSchema,
  cloudAgentAuthorityProcedure,
  cloudAgentAuthorityProcedureKind,
  cloudAgentAuthorityProcedures,
  type CloudAgentAuthority,
} from '../../../packages/worker-utils/src/cloud-agent-authority';
import * as cloudAgentAuthorityModule from '../../../packages/worker-utils/src/cloud-agent-authority';
import { clearKiloSessionTokenCache, forwardedAuthFromProps, verifyKiloSessionToken } from './auth';
import {
  callCatalogEndpoint,
  clearScopedSchemaCache,
  executeProtectedCall,
  requestProtectedCall,
} from './call';
import {
  apiHandler,
  canUseProtectedActions,
  createMcpHandler,
  resolveExternalToken,
} from './index';
import { CHILD_SESSION_TOOL_NAMES } from './child-session-tools';
import { JsonRpcFailure, type Catalog, type ForwardedAuth, type GrantProps } from './types';

const scope: CloudAgentAuthority = {
  version: 1,
  ownerId: 'oauth/fixture-user',
  parentSessionId: 'workspace_11111111-1111-4111-8111-111111111111',
  organizationId: null,
  authorizationId: '22222222-2222-4222-8222-222222222222',
  expiresAt: Math.floor(Date.now() / 1000) + 24 * 60 * 60,
};
const launch = {
  githubRepo: 'acme/widgets',
  model: 'kilo/test-model',
  mode: 'code',
  prompt: 'Perform a bounded child task',
  autoInitiate: true,
  operationKey: '33333333-3333-4333-8333-333333333333',
};
const childSessionId = 'workspace_33333333-3333-4333-8333-333333333333';
const messageId = 'msg_0123456789abABCDEFGHIJKLMN';
const promptPayload = {
  type: 'prompt' as const,
  prompt: 'Continue the bounded child task',
  mode: 'code' as const,
  model: 'kilo/test-model',
};
const personalLifecycle = [
  {
    path: 'cloudAgentNext.prepareSession',
    kind: 'mutation',
    method: 'POST',
    input: launch,
  },
  {
    path: 'cloudAgentNext.listChildSessions',
    kind: 'query',
    method: 'GET',
    input: { limit: 5 },
  },
  {
    path: 'cloudAgentNext.getSession',
    kind: 'query',
    method: 'GET',
    input: { cloudAgentSessionId: childSessionId },
  },
  {
    path: 'cloudAgentNext.getMessageResult',
    kind: 'query',
    method: 'GET',
    input: { cloudAgentSessionId: childSessionId, messageId },
  },
  {
    path: 'cloudAgentNext.interruptSession',
    kind: 'mutation',
    method: 'POST',
    input: { sessionId: childSessionId },
  },
  {
    path: 'cloudAgentNext.sendMessage',
    kind: 'mutation',
    method: 'POST',
    input: { cloudAgentSessionId: childSessionId, messageId, payload: promptPayload },
  },
] as const;
const token = `header.${btoa(JSON.stringify({ cloudAgentAuthority: scope }))}.fixture`;
const props: GrantProps = {
  kiloUserId: scope.ownerId,
  organizationId: null,
  kiloToken: token,
  clientId: 'fixture-client',
  cloudAgentAuthority: scope,
  adminEnabled: true,
  adminEligible: true,
  sessionId: 'fixture-connection',
};
const auth: ForwardedAuth = forwardedAuthFromProps(props);
const organizationId = '11111111-1111-4111-8111-111111111111';
const organizationScope: CloudAgentAuthority = { ...scope, organizationId };
const organizationAuth: ForwardedAuth = forwardedAuthFromProps({
  ...props,
  organizationId,
  cloudAgentAuthority: organizationScope,
});
const organizationLifecycle = personalLifecycle.map(({ path, kind, method, input }) => ({
  path: `organizations.${path}`,
  kind,
  method,
  input: { ...input, organizationId },
}));
const catalog: Catalog = catalogJson as Catalog;
const upstream = () =>
  vi
    .fn<typeof fetch>()
    .mockResolvedValue(
      Response.json({ result: { data: { cloudAgentSessionId: 'fixture-child' } } })
    );

afterEach(() => {
  clearScopedSchemaCache();
  clearKiloSessionTokenCache();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('Cloud Agent MCP authority', () => {
  it('forwards an allowed launch through the existing catalog and token', async () => {
    const fetchImpl = upstream();
    await callCatalogEndpoint({
      catalog,
      path: 'cloudAgentNext.prepareSession',
      input: launch,
      auth,
      webBaseUrl: 'https://fixture.invalid',
      fetchImpl,
    });
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(fetchImpl.mock.calls[0][1]).toMatchObject({
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify(launch),
    });
  });

  it.each([
    { githubRepo: 'Other-Owner/Another_Repo', model: 'other-provider/another-model' },
    { callbackTarget: { url: 'workspace:new-chat' } },
    {
      stackOnWorktreeId: 'worktree_11111111-1111-4111-8111-111111111111',
      operationKey: '33333333-3333-4333-8333-333333333333',
    },
    {
      variant: 'high',
      upstreamBranch: 'feature/child-task',
      autoCommit: true,
      operationKey: '33333333-3333-4333-8333-333333333333',
    },
    {
      requestedEnvironment: {
        id: '55555555-5555-4555-8555-555555555555',
        repositories: [
          { repoFullName: 'acme/other', branch: 'feature/child' },
          { repoFullName: 'acme/third' },
        ],
      },
    },
  ])('forwards normally-valid child options without additional restrictions: %j', async options => {
    const fetchImpl = upstream();
    const { githubRepo: _repo, ...task } = launch;
    const input = { ...(options.stackOnWorktreeId ? task : launch), ...options };
    await callCatalogEndpoint({
      catalog,
      path: 'cloudAgentNext.prepareSession',
      input,
      auth,
      webBaseUrl: 'https://fixture.invalid',
      fetchImpl,
    });
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(fetchImpl.mock.calls[0][1]?.body).toBe(JSON.stringify(input));
  });

  it('forwards an organization stacked launch without changing its organization', async () => {
    const fetchImpl = upstream();
    const { githubRepo: _repo, ...task } = launch;
    const input = {
      ...task,
      organizationId,
      stackOnWorktreeId: 'worktree_11111111-1111-4111-8111-111111111111',
      operationKey: '33333333-3333-4333-8333-333333333333',
    };
    await callCatalogEndpoint({
      catalog,
      path: cloudAgentAuthorityProcedure(organizationScope),
      input,
      auth: organizationAuth,
      webBaseUrl: 'https://fixture.invalid',
      fetchImpl,
    });
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(fetchImpl.mock.calls[0][1]?.body).toBe(JSON.stringify(input));
    expect(fetchImpl.mock.calls[0][1]?.headers).toMatchObject({
      'x-kilocode-organizationid': organizationId,
    });
  });

  it.each([null, organizationId])(
    'forwards scoped environment listing for %s authority',
    async scopeOrganizationId => {
      const fetchImpl = upstream();
      const repository = { platform: 'github', fullName: 'acme/widgets' };
      const input = scopeOrganizationId === null ? { repository } : { repository, organizationId };
      await callCatalogEndpoint({
        catalog,
        path: 'cloudEnvironments.list',
        input,
        auth: scopeOrganizationId === null ? auth : organizationAuth,
        webBaseUrl: 'https://fixture.invalid',
        fetchImpl,
      });
      expect(fetchImpl).toHaveBeenCalledOnce();
      const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
      expect(init.method).toBe('GET');
      expect(url).toBe(
        `https://fixture.invalid/api/trpc/cloudEnvironments.list?input=${encodeURIComponent(JSON.stringify(input))}`
      );
      expect(init.headers).toMatchObject({
        Authorization: `Bearer ${token}`,
        ...(scopeOrganizationId === null
          ? {}
          : { 'x-kilocode-organizationid': scopeOrganizationId }),
      });
    }
  );

  it('decodes a JSON-encoded scoped input before the authority and schema checks', async () => {
    // A scoped call reaches the generic `call` tool too, and a client may send
    // its object as a JSON string. The authority must judge the decoded value,
    // not the encoding.
    const fetchImpl = upstream();
    await callCatalogEndpoint({
      catalog,
      path: 'cloudAgentNext.prepareSession',
      input: JSON.stringify(launch),
      auth,
      webBaseUrl: 'https://fixture.invalid',
      fetchImpl,
    });
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(fetchImpl.mock.calls[0][1]).toMatchObject({
      method: 'POST',
      body: JSON.stringify(launch),
    });
  });

  it('decodes a JSON-encoded scoped query input and sends the object', async () => {
    const fetchImpl = upstream();
    const input = { cloudAgentSessionId: childSessionId };
    await callCatalogEndpoint({
      catalog,
      path: 'cloudAgentNext.getSession',
      input: JSON.stringify(input),
      auth,
      webBaseUrl: 'https://fixture.invalid',
      fetchImpl,
    });
    expect(fetchImpl).toHaveBeenCalledOnce();
    const [url] = fetchImpl.mock.calls[0] as unknown as [string];
    expect(new URL(url).searchParams.get('input')).toBe(JSON.stringify(input));
  });

  it('decodes against the scoped authority schema, not the base catalog row', async () => {
    // The models.list catalog row takes no input, while a scoped grant accepts
    // an empty object; decoding against the base row would keep the string and
    // the authority would refuse it.
    const fetchImpl = upstream();
    await callCatalogEndpoint({
      catalog,
      path: 'models.list',
      input: '{}',
      auth,
      webBaseUrl: 'https://fixture.invalid',
      fetchImpl,
    });
    expect(fetchImpl).toHaveBeenCalledOnce();
    const [url] = fetchImpl.mock.calls[0] as unknown as [string];
    expect(new URL(url).searchParams.get('input')).toBe('{}');
  });

  it('decodes a JSON-encoded environment listing for each authority scope', async () => {
    for (const scopeOrganizationId of [null, organizationId]) {
      const fetchImpl = upstream();
      const repository = { platform: 'github', fullName: 'acme/widgets' };
      const input = scopeOrganizationId === null ? { repository } : { repository, organizationId };
      await callCatalogEndpoint({
        catalog,
        path: 'cloudEnvironments.list',
        input: JSON.stringify(input),
        auth: scopeOrganizationId === null ? auth : organizationAuth,
        webBaseUrl: 'https://fixture.invalid',
        fetchImpl,
      });
      expect(fetchImpl).toHaveBeenCalledOnce();
      const [url] = fetchImpl.mock.calls[0] as unknown as [string];
      expect(new URL(url).searchParams.get('input')).toBe(JSON.stringify(input));
    }
  });

  it('decodes a JSON-encoded organization procedure input and pins its organization', async () => {
    const fetchImpl = upstream();
    const input = { ...launch, organizationId };
    await callCatalogEndpoint({
      catalog,
      path: 'organizations.cloudAgentNext.prepareSession',
      input: JSON.stringify(input),
      auth: organizationAuth,
      webBaseUrl: 'https://fixture.invalid',
      fetchImpl,
    });
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(fetchImpl.mock.calls[0][1]).toMatchObject({ body: JSON.stringify(input) });
  });

  it.each([
    // Outside the grant: the canned authority answer, never the schema
    // builder's own error, for an unknown and a guarded path alike.
    { path: 'user.getMe', input: '{}', auth },
    { path: 'debug.getState', input: '{"verbose":true}', auth },
    // The decoded payload widens the organization scope.
    {
      path: 'cloudAgentNext.prepareSession',
      input: JSON.stringify({ ...launch, organizationId }),
      auth,
    },
    {
      path: 'organizations.cloudAgentNext.prepareSession',
      input: JSON.stringify({
        ...launch,
        organizationId: '22222222-2222-4222-8222-222222222222',
      }),
      auth: organizationAuth,
    },
    // The decoded payload misses the pinned organization.
    {
      path: 'organizations.cloudAgentNext.prepareSession',
      input: JSON.stringify(launch),
      auth: organizationAuth,
    },
    // The decoded payload fails the scoped operation schema.
    {
      path: 'cloudAgentNext.prepareSession',
      input: JSON.stringify({ ...launch, model: '' }),
      auth,
    },
    // The scoped schema is strict: a decoded value it does not describe is
    // refused, so decoding never widens the grant.
    {
      path: 'models.list',
      input: JSON.stringify({ limit: 5 }),
      auth,
    },
  ])(
    'denies a JSON-encoded scoped input outside its grant: $path',
    async ({ path: deniedPath, input: deniedInput, auth: deniedAuth }) => {
      const fetchImpl = upstream();
      const error = await callCatalogEndpoint({
        catalog,
        path: deniedPath,
        input: deniedInput,
        auth: deniedAuth,
        webBaseUrl: 'https://fixture.invalid',
        fetchImpl,
      }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(JsonRpcFailure);
      expect((error as Error).message).toBe('Cloud Agent authority does not permit this request');
      expect(fetchImpl).not.toHaveBeenCalled();
    }
  );

  it('denies an expired grant even when the encoded input decodes to an allowed value', async () => {
    const fetchImpl = upstream();
    const error = await callCatalogEndpoint({
      catalog,
      path: 'cloudAgentNext.prepareSession',
      input: JSON.stringify(launch),
      auth: { ...auth, cloudAgentAuthority: { ...scope, expiresAt: 1 } },
      webBaseUrl: 'https://fixture.invalid',
      fetchImpl,
    }).catch((e: unknown) => e);
    expect((error as Error).message).toBe('Cloud Agent authority does not permit this request');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each(personalLifecycle)(
    'forwards the personal lifecycle procedure $path with $method',
    async ({ path, method, input }) => {
      const fetchImpl = upstream();
      await callCatalogEndpoint({
        catalog,
        path,
        input,
        auth,
        webBaseUrl: 'https://fixture.invalid',
        fetchImpl,
      });
      expect(fetchImpl).toHaveBeenCalledOnce();
      const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
      expect(init.method).toBe(method);
      expect(init.headers).toMatchObject({ Authorization: `Bearer ${token}` });
      expect(init.headers).not.toHaveProperty('x-kilocode-organizationid');
      if (method === 'GET') {
        expect(url).toBe(
          `https://fixture.invalid/api/trpc/${path}?input=${encodeURIComponent(JSON.stringify(input))}`
        );
        expect(init.body).toBeUndefined();
      } else {
        expect(url).toBe(`https://fixture.invalid/api/trpc/${path}`);
        expect(init.headers).toMatchObject({ 'Content-Type': 'application/json' });
        expect(init.body).toBe(JSON.stringify(input));
      }
    }
  );

  it.each(organizationLifecycle)(
    'forwards the organization lifecycle procedure $path with $method',
    async ({ path, method, input }) => {
      const fetchImpl = upstream();
      await callCatalogEndpoint({
        catalog,
        path,
        input,
        auth: organizationAuth,
        webBaseUrl: 'https://fixture.invalid',
        fetchImpl,
      });
      expect(fetchImpl).toHaveBeenCalledOnce();
      const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
      expect(init.method).toBe(method);
      expect(init.headers).toMatchObject({
        Authorization: `Bearer ${token}`,
        'x-kilocode-organizationid': organizationId,
      });
      if (method === 'GET') {
        expect(url).toBe(
          `https://fixture.invalid/api/trpc/${path}?input=${encodeURIComponent(JSON.stringify(input))}`
        );
        expect(init.body).toBeUndefined();
      } else {
        expect(url).toBe(`https://fixture.invalid/api/trpc/${path}`);
        expect(init.headers).toMatchObject({ 'Content-Type': 'application/json' });
        expect(init.body).toBe(JSON.stringify(input));
      }
    }
  );

  it('forwards a scoped follow-up prompt with only the permitted nested fields', async () => {
    const fetchImpl = upstream();
    const input = {
      cloudAgentSessionId: childSessionId,
      messageId,
      payload: { ...promptPayload, variant: 'high' },
      autoCommit: true,
    };
    await callCatalogEndpoint({
      catalog,
      path: 'cloudAgentNext.sendMessage',
      input,
      auth,
      webBaseUrl: 'https://fixture.invalid',
      fetchImpl,
    });
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(fetchImpl.mock.calls[0][1]?.body).toBe(JSON.stringify(input));
  });

  it.each([
    { path: 'user.getMe', input: {} },
    { path: 'cloudAgentNext.getSession', input: launch },
    {
      path: 'cloudAgentNext.getSession',
      input: { cloudAgentSessionId: 'parent-session' },
    },
    {
      path: 'cloudAgentNext.getSession',
      input: { cloudAgentSessionId: childSessionId, prompt: 'not a session field' },
    },
    {
      path: 'cloudAgentNext.initiateSession',
      input: { cloudAgentSessionId: childSessionId },
    },
    { path: 'cloudAgentNext.prepareSession', input: { ...launch, githubRepo: 'not-a-repository' } },
    { path: 'cloudAgentNext.prepareSession', input: { ...launch, model: '' } },
    {
      path: 'cloudAgentNext.prepareSession',
      input: { ...launch, parentCloudAgentSessionId: scope.parentSessionId },
    },
    {
      path: 'cloudAgentNext.prepareSession',
      input: { ...launch, parentCloudAgentSessionId: 'other-parent' },
    },
    {
      path: 'cloudAgentNext.prepareSession',
      input: { ...launch, callbackTarget: { url: 'workspace:not-a-session' } },
    },
    {
      path: 'cloudAgentNext.prepareSession',
      input: { ...launch, callbackTarget: { url: 'workspace:new-chat', extra: true } },
    },
    {
      path: 'organizations.cloudAgentNext.prepareSession',
      input: { ...launch, organizationId: 'other-org' },
    },
    { path: 'cloudAgentNext.prepareSession', input: { ...launch, autoInitiate: false } },
    { path: 'cloudAgentNext.prepareSession', input: { ...launch, organizationId: 'other-org' } },
    { path: 'cloudAgentNext.prepareSession', input: { ...launch, allowSubagentSessions: true } },
    { path: 'cloudAgentNext.prepareSession', input: { ...launch, allowSubagentSessions: false } },
    { path: 'cloudAgentNext.prepareSession', input: { ...launch, profileId: 'profile' } },
    { path: 'cloudAgentNext.prepareSession', input: { ...launch, mcpServers: {} } },
    { path: 'cloudAgentNext.prepareSession', input: { ...launch, cloudAgentSpawn: scope } },
    {
      path: 'cloudAgentNext.prepareSession',
      input: {
        ...launch,
        requestedEnvironment: { id: 'not-a-uuid' },
      },
    },
    {
      path: 'cloudAgentNext.prepareSession',
      input: {
        ...launch,
        requestedEnvironment: { id: '55555555-5555-4555-8555-555555555555', extra: true },
      },
    },
    {
      path: 'cloudAgentNext.prepareSession',
      input: {
        ...launch,
        requestedEnvironment: {
          id: '55555555-5555-4555-8555-555555555555',
          repositories: [{ repoFullName: 'acme/other', branch: '' }],
        },
      },
    },
    {
      path: 'cloudAgentNext.prepareSession',
      input: { ...launch, requireEnvironmentChoice: true },
    },
    {
      path: 'cloudAgentNext.prepareSession',
      input: { ...launch, requireEnvironmentChoice: false },
    },
    {
      path: 'cloudEnvironments.list',
      input: {},
    },
    {
      path: 'cloudEnvironments.list',
      input: { repository: { platform: 'github', fullName: 'acme/widgets' }, extra: true },
    },
    {
      path: 'cloudEnvironments.list',
      input: {
        repository: { platform: 'github', fullName: 'acme/widgets' },
        organizationId,
      },
    },
    {
      path: 'cloudEnvironments.list',
      input: {
        repository: { platform: 'github', fullName: 'acme/widgets', workspaceUuid: organizationId },
      },
    },
    {
      path: 'cloudEnvironments.listAll',
      input: { repository: { platform: 'github', fullName: 'acme/widgets' } },
    },
    {
      path: 'cloudEnvironments.get',
      input: {
        repository: { platform: 'github', fullName: 'acme/widgets' },
        environmentId: '55555555-5555-4555-8555-555555555555',
      },
    },
    {
      path: 'cloudEnvironments.create',
      input: { repository: { platform: 'github', fullName: 'acme/widgets' } },
    },
    {
      path: 'organizations.cloudEnvironments.list',
      input: {
        repository: { platform: 'github', fullName: 'acme/widgets' },
        organizationId,
      },
    },
    {
      path: 'cloudAgentNext.listChildSessions',
      input: { limit: 51 },
    },
    {
      path: 'cloudAgentNext.listChildSessions',
      input: { limit: 5, cursor: 'not-a-uuid' },
    },
    {
      path: 'cloudAgentNext.listChildSessions',
      input: { limit: 5, unknown: true },
    },
    {
      path: 'cloudAgentNext.getMessageResult',
      input: { cloudAgentSessionId: childSessionId, messageId, expectedWorktreeId: 42 },
    },
    {
      path: 'cloudAgentNext.getMessageResult',
      input: { cloudAgentSessionId: childSessionId, messageId, extra: true },
    },
    {
      path: 'cloudAgentNext.interruptSession',
      input: { sessionId: childSessionId, force: true },
    },
    {
      path: 'cloudAgentNext.interruptSession',
      input: { sessionId: scope.parentSessionId, extra: true },
    },
    {
      path: 'cloudAgentNext.sendMessage',
      input: {
        cloudAgentSessionId: childSessionId,
        messageId,
        payload: { ...promptPayload, extra: 'nested' },
      },
    },
    {
      path: 'cloudAgentNext.sendMessage',
      input: {
        cloudAgentSessionId: childSessionId,
        messageId,
        payload: { type: 'command', command: 'review', arguments: '' },
      },
    },
    {
      path: 'cloudAgentNext.sendMessage',
      input: {
        cloudAgentSessionId: childSessionId,
        messageId,
        payload: { ...promptPayload, prompt: '   ' },
      },
    },
    {
      path: 'cloudAgentNext.sendMessage',
      input: {
        cloudAgentSessionId: childSessionId,
        messageId,
        payload: promptPayload,
        attachments: [],
      },
    },
    {
      path: 'cloudAgentNext.prepareSession',
      input: {
        ...launch,
        stackOnWorktreeId: 'worktree_11111111-1111-4111-8111-111111111111',
        upstreamBranch: 'main',
        operationKey: '33333333-3333-4333-8333-333333333333',
      },
    },
    { path: 'cloudAgentNext.prepareSession', input: { ...launch, baseSha: 'a'.repeat(40) } },
  ])(
    'denies procedure or request escalation without forwarding: $path',
    async ({ path, input }) => {
      const fetchImpl = upstream();
      await expect(
        callCatalogEndpoint({
          catalog,
          path,
          input,
          auth,
          webBaseUrl: 'https://fixture.invalid',
          fetchImpl,
        })
      ).rejects.toThrow('does not permit');
      expect(fetchImpl).not.toHaveBeenCalled();
    }
  );

  it.each(organizationLifecycle)(
    'pins organization lifecycle procedure $path to its verified organization',
    async ({ path, input }) => {
      const otherOrganizationId = '22222222-2222-4222-8222-222222222222';
      const otherOrganizationAuth = forwardedAuthFromProps({
        ...props,
        organizationId: otherOrganizationId,
        cloudAgentAuthority: { ...scope, organizationId: otherOrganizationId },
      });
      const denials: Array<{ path: string; input: unknown; auth: ForwardedAuth }> = [
        // A personal authority never reaches an organization procedure.
        { path, input, auth },
        // An organization authority pinned elsewhere never reaches this one.
        { path, input, auth: otherOrganizationAuth },
        // The personal mirror is not reachable from an organization authority.
        {
          path: path.replace(/^organizations\./, ''),
          input,
          auth: organizationAuth,
        },
        // An organization procedure without its pinned organization is denied.
        {
          path,
          input: Object.fromEntries(
            Object.entries(input as Record<string, unknown>).filter(
              ([key]) => key !== 'organizationId'
            )
          ),
          auth: organizationAuth,
        },
      ];
      for (const denied of denials) {
        const fetchImpl = upstream();
        await expect(
          callCatalogEndpoint({
            catalog,
            path: denied.path,
            input: denied.input,
            auth: denied.auth,
            webBaseUrl: 'https://fixture.invalid',
            fetchImpl,
          })
        ).rejects.toThrow('does not permit');
        expect(fetchImpl).not.toHaveBeenCalled();
      }
    }
  );

  it('pins organization environment listing to its verified organization', async () => {
    const repository = { platform: 'github', fullName: 'acme/widgets' };
    const otherOrganizationId = '22222222-2222-4222-8222-222222222222';
    for (const input of [
      { repository },
      { repository, organizationId: otherOrganizationId },
      { repository, organizationId, extra: true },
      { repository: { platform: 'github', fullName: '' }, organizationId },
    ]) {
      const fetchImpl = upstream();
      await expect(
        callCatalogEndpoint({
          catalog,
          path: 'cloudEnvironments.list',
          input,
          auth: organizationAuth,
          webBaseUrl: 'https://fixture.invalid',
          fetchImpl,
        })
      ).rejects.toThrow('does not permit');
      expect(fetchImpl).not.toHaveBeenCalled();
    }
  });

  it('denies expired environment listing without fetching', async () => {
    const fetchImpl = upstream();
    await expect(
      callCatalogEndpoint({
        catalog,
        path: 'cloudEnvironments.list',
        input: { repository: { platform: 'github', fullName: 'acme/widgets' } },
        auth: { ...auth, cloudAgentAuthority: { ...scope, expiresAt: 1 } },
        webBaseUrl: 'https://fixture.invalid',
        fetchImpl,
      })
    ).rejects.toThrow('does not permit');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('denies expired authority and mismatched authenticated identity', async () => {
    for (const denied of [
      { ...auth, cloudAgentAuthority: { ...scope, expiresAt: 1 } },
      { ...auth, kiloUserId: 'other-owner' },
      { ...auth, organizationId: 'other-org' },
    ]) {
      const fetchImpl = upstream();
      await expect(
        callCatalogEndpoint({
          catalog,
          path: 'cloudAgentNext.prepareSession',
          input: launch,
          auth: denied,
          webBaseUrl: 'https://fixture.invalid',
          fetchImpl,
        })
      ).rejects.toThrow();
      expect(fetchImpl).not.toHaveBeenCalled();
    }
  });

  it('permits calls until the credential expiry without an additional MCP deadline', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date((scope.expiresAt - 1) * 1000));
    const fetchImpl = upstream();
    await callCatalogEndpoint({
      catalog,
      path: 'cloudAgentNext.prepareSession',
      input: launch,
      auth,
      webBaseUrl: 'https://fixture.invalid',
      fetchImpl,
    });
    expect(fetchImpl).toHaveBeenCalledOnce();
    vi.setSystemTime(new Date(scope.expiresAt * 1000));
    await expect(
      callCatalogEndpoint({
        catalog,
        path: 'cloudAgentNext.prepareSession',
        input: launch,
        auth,
        webBaseUrl: 'https://fixture.invalid',
        fetchImpl,
      })
    ).rejects.toThrow('does not permit');
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it.each(personalLifecycle)(
    'denies every lifecycle procedure once the authority expires: $path',
    async ({ path, input }) => {
      const expiredAuth: ForwardedAuth = {
        ...auth,
        cloudAgentAuthority: { ...scope, expiresAt: 1 },
      };
      const fetchImpl = upstream();
      await expect(
        callCatalogEndpoint({
          catalog,
          path,
          input,
          auth: expiredAuth,
          webBaseUrl: 'https://fixture.invalid',
          fetchImpl,
        })
      ).rejects.toThrow('does not permit');
      expect(fetchImpl).not.toHaveBeenCalled();
    }
  );

  it.each(personalLifecycle)(
    'requires the catalog row kind to match the authority procedure: $path',
    async ({ path, input, kind }) => {
      const wrongKind = kind === 'query' ? ('mutation' as const) : ('query' as const);
      const mismatchedCatalog: Catalog = {
        ...catalog,
        [path]: { ...catalog[path]!, kind: wrongKind },
      };
      const fetchImpl = upstream();
      await expect(
        callCatalogEndpoint({
          catalog: mismatchedCatalog,
          path,
          input,
          auth,
          webBaseUrl: 'https://fixture.invalid',
          fetchImpl,
        })
      ).rejects.toThrow('does not permit');
      expect(fetchImpl).not.toHaveBeenCalled();
    }
  );

  it('keeps the public catalog as the allowlist for scoped authority', async () => {
    const limitedCatalog: Catalog = {
      'cloudAgentNext.prepareSession': catalog['cloudAgentNext.prepareSession']!,
    };
    const fetchImpl = upstream();
    await expect(
      callCatalogEndpoint({
        catalog: limitedCatalog,
        path: 'cloudAgentNext.getSession',
        input: { cloudAgentSessionId: childSessionId },
        auth,
        webBaseUrl: 'https://fixture.invalid',
        fetchImpl,
      })
    ).rejects.toThrow('Unknown path');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([null, organizationId])(
    'defines scoped procedure schemas independently of general catalog search: %s',
    async organizationIdValue => {
      const authority = organizationIdValue === null ? scope : organizationScope;
      const allowedPaths = cloudAgentAuthorityProcedures(authority);
      expect(allowedPaths).not.toContain('user.getMe');
      expect(allowedPaths).not.toContain('cloudAgentNext.listBitbucketRepositories');
      for (const path of allowedPaths) {
        expect(catalog[path]?.kind).toBe(cloudAgentAuthorityProcedureKind(path));
      }

      const prefix =
        organizationIdValue === null ? 'cloudAgentNext' : 'organizations.cloudAgentNext';
      const schemaFor = (name: string) =>
        cloudAgentAuthorityInputSchema(authority, `${prefix}.${name}`);
      expect(schemaFor('listChildSessions')).toMatchObject({
        properties: { limit: { type: 'integer' }, cursor: { type: 'string' } },
        additionalProperties: false,
      });
      expect(schemaFor('listChildSessions')).not.toHaveProperty('properties.githubRepo');
      expect(schemaFor('getSession')).toMatchObject({
        properties: { cloudAgentSessionId: { type: 'string' } },
      });
      expect(schemaFor('getSession')).not.toHaveProperty('properties.limit');
      expect(schemaFor('interruptSession')).toMatchObject({
        properties: { sessionId: { type: 'string' } },
      });
      expect(schemaFor('sendMessage')).not.toHaveProperty('properties.payload.properties.command');
      expect(schemaFor('sendMessage')).not.toHaveProperty(
        'properties.payload.properties.attachments'
      );
      expect(schemaFor('sendMessage')).toHaveProperty('properties.attachments');
      expect(schemaFor('prepareSession')).toMatchObject({
        properties: {
          githubRepo: { type: 'string' },
          model: { type: 'string' },
          stackOnWorktreeId: { type: 'string' },
        },
        required: expect.arrayContaining(['model', 'autoInitiate']),
      });
      expect(schemaFor('prepareSession')).not.toHaveProperty(
        'properties.parentCloudAgentSessionId'
      );
      expect(schemaFor('prepareSession')).not.toHaveProperty('properties.allowSubagentSessions');
      expect(schemaFor('prepareSession')).not.toHaveProperty('properties.githubRepo.enum');
      expect(schemaFor('prepareSession')).not.toHaveProperty('properties.model.enum');

      if (organizationIdValue !== null) {
        for (const path of allowedPaths) {
          const schema = cloudAgentAuthorityInputSchema(authority, path);
          if (path === 'models.list') {
            expect(schema).not.toHaveProperty('properties.organizationId');
            continue;
          }
          expect(schema).toMatchObject({
            properties: { organizationId: { const: organizationIdValue } },
            required: expect.arrayContaining(['organizationId']),
          });
        }
      }
    }
  );

  it.each([null, organizationId])(
    'binds scoped instructions to the workspace, not the invoking chat: %s',
    async organizationIdValue => {
      const authority = organizationIdValue === null ? scope : organizationScope;
      const scopedAuth = forwardedAuthFromProps({
        ...props,
        organizationId: organizationIdValue,
        cloudAgentAuthority: authority,
      });
      const handler = createMcpHandler({ catalog, webBaseUrl: 'https://fixture.invalid' });
      const response = await handler(
        new Request('https://fixture.invalid/mcp', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: { protocolVersion: '2025-06-18', capabilities: {} },
          }),
        }),
        scopedAuth
      );
      const body = (await response.json()) as { result: { instructions: string } };
      expect(body.result.instructions).toContain('belongs to the workspace');
      expect(body.result.instructions).toContain('Prefer callbacks over polling');
      expect(body.result.instructions).toContain('manages only its direct children');
      expect(body.result.instructions).toContain('Each child can manage its own children');
      expect(body.result.instructions).toContain('original operationKey and messageId');
    }
  );

  it.each([null, organizationId])(
    'publishes dedicated tools without caller-selected organization scope: %s',
    async organizationIdValue => {
      const authority = organizationIdValue === null ? scope : organizationScope;
      const scopedAuth = forwardedAuthFromProps({
        ...props,
        organizationId: organizationIdValue,
        cloudAgentAuthority: authority,
      });
      const handler = createMcpHandler({
        catalog,
        webBaseUrl: 'https://fixture.invalid',
        fetchImpl: vi.fn<typeof fetch>().mockImplementation(async input => {
          const url = new URL(input instanceof Request ? input.url : input.toString());
          return Response.json({
            result: {
              data: url.pathname.endsWith('/workspaceFolders.grantStatus')
                ? { allowed: true }
                : { allowed: false },
            },
          });
        }),
      });
      const response = await handler(
        new Request('https://fixture.invalid/mcp', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/list',
          }),
        }),
        scopedAuth
      );
      const body = (await response.json()) as {
        result: { tools: Array<{ name: string; inputSchema: Record<string, unknown> }> };
      };
      expect(new Set(body.result.tools.map(tool => tool.name))).toEqual(
        new Set(CHILD_SESSION_TOOL_NAMES)
      );
      for (const tool of body.result.tools) {
        expect(tool.inputSchema).not.toHaveProperty('properties.parentCloudAgentSessionId');
        expect(tool.inputSchema).not.toHaveProperty('properties.organizationId');
        expect(tool.inputSchema).not.toHaveProperty('properties.autoInitiate');
      }
    }
  );

  it('disables protected actions regardless of account admin props', async () => {
    expect(canUseProtectedActions(auth)).toBe(false);
    const fetchImpl = upstream();
    await expect(
      requestProtectedCall({
        catalog,
        path: 'debug.getState',
        input: {},
        auth,
        webBaseUrl: 'https://fixture.invalid',
        fetchImpl,
      })
    ).rejects.toThrow();
    await expect(
      executeProtectedCall({
        catalog,
        path: 'debug.getState',
        inputJson: '{}',
        auth,
        webBaseUrl: 'https://fixture.invalid',
        fetchImpl,
      })
    ).rejects.toThrow();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('retains scope only from the trusted identity endpoint', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json({ id: scope.ownerId, cloudAgentAuthority: scope }));
    clearKiloSessionTokenCache();
    expect(
      await verifyKiloSessionToken({ token, webBaseUrl: 'https://fixture.invalid', fetchImpl })
    ).toEqual({ kiloUserId: scope.ownerId, cloudAgentAuthority: scope });
    fetchImpl.mockResolvedValue(Response.json({ id: scope.ownerId }));
    clearKiloSessionTokenCache();
    expect(
      await verifyKiloSessionToken({ token, webBaseUrl: 'https://fixture.invalid', fetchImpl })
    ).toBeNull();
    fetchImpl.mockResolvedValue(Response.json({ id: 'other-owner', cloudAgentAuthority: scope }));
    clearKiloSessionTokenCache();
    expect(
      await verifyKiloSessionToken({ token, webBaseUrl: 'https://fixture.invalid', fetchImpl })
    ).toBeNull();
    for (const cloudAgentAuthority of [
      { ...scope, expiresAt: 1 },
      { ...scope, authorizationId: 'not-a-uuid' },
    ]) {
      fetchImpl.mockResolvedValue(Response.json({ id: scope.ownerId, cloudAgentAuthority }));
      clearKiloSessionTokenCache();
      expect(
        await verifyKiloSessionToken({ token, webBaseUrl: 'https://fixture.invalid', fetchImpl })
      ).toBeNull();
    }
  });

  it.each([
    { kiloUserId: 'other-owner' },
    { organizationId: 'other-org' },
    { cloudAgentAuthority: { ...scope, expiresAt: 1 } },
    { cloudAgentAuthority: { ...scope, authorizationId: 'not-a-uuid' } },
  ])('rejects invalid authority grant bindings: %j', override => {
    expect(() => forwardedAuthFromProps({ ...props, ...override })).toThrow();
  });

  it('verifies an external Cloud Agent token only once across resolveExternalToken and apiHandler', async () => {
    clearKiloSessionTokenCache();
    const requestUrl = (input: RequestInfo | URL) =>
      input instanceof Request ? input.url : String(input);
    const fetchImpl = vi.fn<typeof fetch>(async input => {
      if (requestUrl(input).includes('/api/user')) {
        return Response.json({ id: scope.ownerId, cloudAgentAuthority: scope });
      }
      return Response.json({ jsonrpc: '2.0', id: 1, result: { tools: [] } });
    });
    vi.stubGlobal('fetch', fetchImpl);
    const resolved = await resolveExternalToken({
      token,
      env: { WEB_BASE_URL: 'https://fixture.invalid' } as unknown as Env,
      request: new Request('https://fixture.invalid/mcp', { method: 'POST' }),
    } as Parameters<typeof resolveExternalToken>[0]);
    expect(resolved?.props).toBeDefined();
    const ctx = {
      props: resolved!.props,
      waitUntil: vi.fn(),
      passThroughOnException: vi.fn(),
    } as unknown as ExecutionContext;
    const response = await apiHandler.fetch(
      new Request('https://fixture.invalid/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      }),
      { WEB_BASE_URL: 'https://fixture.invalid' } as unknown as Env,
      ctx
    );
    expect(response.status).toBe(200);
    const verifications = fetchImpl.mock.calls.filter(call =>
      requestUrl(call[0]).includes('/api/user')
    );
    expect(verifications).toHaveLength(1);
  });

  it('revalidates scope when an OAuth-wrapped grant omitted the restriction', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn<typeof fetch>()
        .mockResolvedValue(Response.json({ id: scope.ownerId, cloudAgentAuthority: scope }))
    );
    const { cloudAgentAuthority: omitted, ...wrappedProps } = props;
    expect(omitted).toEqual(scope);
    const ctx = {
      props: wrappedProps,
      waitUntil: vi.fn(),
      passThroughOnException: vi.fn(),
    } as unknown as ExecutionContext;
    const response = await apiHandler.fetch(
      new Request('https://fixture.invalid/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'search', arguments: { query: 'user', limit: 50 } },
        }),
      }),
      { WEB_BASE_URL: 'https://fixture.invalid' } as unknown as Env,
      ctx
    );
    const body = await response.text();
    expect(body).not.toContain('user.getMe');
    expect(body).toContain('Unknown tool');
  });

  it('caches scoped input schemas while warm and validates authority once per call', async () => {
    clearScopedSchemaCache();
    const resolver = vi.spyOn(cloudAgentAuthorityModule, 'cloudAgentAuthorityInputSchema');
    const validator = vi.spyOn(cloudAgentAuthorityModule, 'validateCloudAgentAuthorityRequest');
    try {
      const fetchImpl = vi
        .fn<typeof fetch>()
        .mockImplementation(async () =>
          Response.json({ result: { data: { cloudAgentSessionId: 'fixture-child' } } })
        );
      for (let index = 0; index < 2; index += 1) {
        await callCatalogEndpoint({
          catalog,
          path: 'cloudAgentNext.prepareSession',
          input: launch,
          auth,
          webBaseUrl: 'https://fixture.invalid',
          fetchImpl,
        });
      }
      expect(resolver).toHaveBeenCalledTimes(1);
      expect(validator).toHaveBeenCalledTimes(2);
      expect(fetchImpl).toHaveBeenCalledTimes(2);
    } finally {
      resolver.mockRestore();
      validator.mockRestore();
    }
  });

  it('isolates cached scoped schemas by organizationId and environmentSetup', async () => {
    clearScopedSchemaCache();
    const environmentSetupScope: CloudAgentAuthority = {
      ...scope,
      environmentSetup: {
        runId: '33333333-3333-4333-8333-333333333333',
        environmentId: '44444444-4444-4444-8444-444444444444',
      },
    };
    const environmentSetupAuth = forwardedAuthFromProps({
      ...props,
      cloudAgentAuthority: environmentSetupScope,
    });
    const resolver = vi.spyOn(cloudAgentAuthorityModule, 'cloudAgentAuthorityInputSchema');
    try {
      const fetchImpl = vi
        .fn<typeof fetch>()
        .mockImplementation(async () =>
          Response.json({ result: { data: { cloudAgentSessionId: 'fixture-child' } } })
        );
      const call = (callAuth: ForwardedAuth, path: string, input: unknown) =>
        callCatalogEndpoint({
          catalog,
          path,
          input,
          auth: callAuth,
          webBaseUrl: 'https://fixture.invalid',
          fetchImpl,
        });
      await call(auth, 'cloudAgentNext.prepareSession', launch);
      await call(auth, 'cloudAgentNext.prepareSession', launch);
      await call(organizationAuth, 'organizations.cloudAgentNext.prepareSession', {
        ...launch,
        organizationId,
      });
      await call(environmentSetupAuth, 'cloudAgentNext.prepareSession', launch);
      expect(resolver).toHaveBeenCalledTimes(3);
      const schemas = resolver.mock.results.map(result => result.value);
      expect(schemas[0]).not.toBe(schemas[1]);
      expect(schemas[0]).not.toBe(schemas[2]);
      await call(auth, 'cloudAgentNext.prepareSession', launch);
      await call(organizationAuth, 'organizations.cloudAgentNext.prepareSession', {
        ...launch,
        organizationId,
      });
      await call(environmentSetupAuth, 'cloudAgentNext.prepareSession', launch);
      expect(resolver).toHaveBeenCalledTimes(3);
    } finally {
      resolver.mockRestore();
    }
  });

  it('expires cached scoped schemas after the TTL', async () => {
    clearScopedSchemaCache();
    const start = Date.now();
    vi.useFakeTimers();
    vi.setSystemTime(start);
    const resolver = vi.spyOn(cloudAgentAuthorityModule, 'cloudAgentAuthorityInputSchema');
    try {
      const fetchImpl = vi
        .fn<typeof fetch>()
        .mockImplementation(async () =>
          Response.json({ result: { data: { cloudAgentSessionId: 'fixture-child' } } })
        );
      const call = () =>
        callCatalogEndpoint({
          catalog,
          path: 'cloudAgentNext.prepareSession',
          input: launch,
          auth,
          webBaseUrl: 'https://fixture.invalid',
          fetchImpl,
        });
      await call();
      await call();
      expect(resolver).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(5 * 60 * 1000 + 1);
      await call();
      expect(resolver).toHaveBeenCalledTimes(2);
    } finally {
      resolver.mockRestore();
    }
  });

  it('skips the authority schema builder for environment setup paths while preserving refusals', async () => {
    clearScopedSchemaCache();
    const environmentSetupScope: CloudAgentAuthority = {
      ...scope,
      environmentSetup: {
        runId: '33333333-3333-4333-8333-333333333333',
        environmentId: '44444444-4444-4444-8444-444444444444',
      },
    };
    const environmentSetupAuth = forwardedAuthFromProps({
      ...props,
      cloudAgentAuthority: environmentSetupScope,
    });
    const resolver = vi.spyOn(cloudAgentAuthorityModule, 'cloudAgentAuthorityInputSchema');
    try {
      const fetchImpl = vi
        .fn<typeof fetch>()
        .mockImplementation(async () => Response.json({ result: { data: { status: 'running' } } }));
      await callCatalogEndpoint({
        catalog,
        path: 'cloudEnvironments.setupRuns.agent.getDraft',
        input: { runId: environmentSetupScope.environmentSetup!.runId },
        auth: environmentSetupAuth,
        webBaseUrl: 'https://fixture.invalid',
        fetchImpl,
      });
      expect(resolver).not.toHaveBeenCalled();
      expect(fetchImpl).toHaveBeenCalledOnce();

      await expect(
        callCatalogEndpoint({
          catalog,
          path: 'cloudEnvironments.setupRuns.agent.unknownOperation',
          input: {},
          auth: environmentSetupAuth,
          webBaseUrl: 'https://fixture.invalid',
          fetchImpl,
        })
      ).rejects.toMatchObject({
        code: -32602,
        message: 'Cloud Agent authority does not permit this request',
      });
      await expect(
        callCatalogEndpoint({
          catalog,
          path: 'cloudEnvironments.setupRuns.agent.getDraft',
          input: { runId: environmentSetupScope.environmentSetup!.runId },
          auth,
          webBaseUrl: 'https://fixture.invalid',
          fetchImpl,
        })
      ).rejects.toMatchObject({
        code: -32602,
        message: 'Cloud Agent authority does not permit this request',
      });
      expect(resolver).not.toHaveBeenCalled();
      expect(fetchImpl).toHaveBeenCalledOnce();
    } finally {
      resolver.mockRestore();
    }
  });

  it('rebuilds cached scoped schemas after explicit invalidation', async () => {
    clearScopedSchemaCache();
    const resolver = vi.spyOn(cloudAgentAuthorityModule, 'cloudAgentAuthorityInputSchema');
    try {
      const fetchImpl = vi
        .fn<typeof fetch>()
        .mockImplementation(async () =>
          Response.json({ result: { data: { cloudAgentSessionId: 'fixture-child' } } })
        );
      const call = () =>
        callCatalogEndpoint({
          catalog,
          path: 'cloudAgentNext.prepareSession',
          input: launch,
          auth,
          webBaseUrl: 'https://fixture.invalid',
          fetchImpl,
        });
      await call();
      await call();
      expect(resolver).toHaveBeenCalledTimes(1);
      clearScopedSchemaCache();
      await call();
      expect(resolver).toHaveBeenCalledTimes(2);
    } finally {
      resolver.mockRestore();
    }
  });

  it('bounds cached scoped schemas with LRU eviction', async () => {
    clearScopedSchemaCache();
    const maxEntries = 128;
    const organizationConnection = (index: number) => {
      const organizationIdForIndex = `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
      return {
        auth: forwardedAuthFromProps({
          ...props,
          organizationId: organizationIdForIndex,
          cloudAgentAuthority: { ...scope, organizationId: organizationIdForIndex },
        }),
        input: { organizationId: organizationIdForIndex, cloudAgentSessionId: childSessionId },
      };
    };
    const connections = Array.from({ length: maxEntries + 2 }, (_, index) =>
      organizationConnection(index)
    );
    const resolver = vi.spyOn(cloudAgentAuthorityModule, 'cloudAgentAuthorityInputSchema');
    try {
      const fetchImpl = vi
        .fn<typeof fetch>()
        .mockImplementation(async () => Response.json({ result: { data: null } }));
      const call = (index: number) =>
        callCatalogEndpoint({
          catalog,
          path: 'organizations.cloudAgentNext.getSession',
          input: connections[index].input,
          auth: connections[index].auth,
          webBaseUrl: 'https://fixture.invalid',
          fetchImpl,
        });
      for (let index = 0; index <= maxEntries; index += 1) await call(index);
      expect(resolver).toHaveBeenCalledTimes(maxEntries + 1);
      // Touch entry 1 so entry 2, not entry 1, becomes the oldest.
      await call(1);
      expect(resolver).toHaveBeenCalledTimes(maxEntries + 1);
      await call(maxEntries + 1);
      expect(resolver).toHaveBeenCalledTimes(maxEntries + 2);
      await call(1);
      expect(resolver).toHaveBeenCalledTimes(maxEntries + 2);
      await call(2);
      expect(resolver).toHaveBeenCalledTimes(maxEntries + 3);
    } finally {
      resolver.mockRestore();
    }
  });
});
