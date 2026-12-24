import { describe, expect, it, vi } from 'vitest';
import {
  CONTENT_SECRET,
  CONTROL_PLANE_PROTOCOL_VERSION,
  FakeWrapper,
  GITHUB_INTEGRATION_ID,
  NATIVE_GIT_TOKEN,
  NATIVE_KILO_TOKEN,
  OUTBOUND_CONTAINER_ID,
  REPO_SECRET,
  SANDBOX_ID,
  SECRET_REPO_URL,
  SESSION,
  SESSION_NEXT,
  SUPER_SECRET_TOKEN,
  TIMERS,
  USER_SECRET,
  captureRouteFailed,
  controlPlanePrepareInputSchema,
  createFakeCredentialBroker,
  createFakeProvider,
  createGrantBroker,
  credentialsSource,
  drizzle,
  failedAttemptId,
  installGrantBroker,
  kiloSessionIdFor,
  logger,
  pickGrantDiagnosticFields,
  prepareInput,
  prepareWarmRoute,
  promptPayload,
  readRouteRow,
  registerSandboxControlV2CredentialsCleanup,
  routeSpec,
  runInDurableObject,
  runtimeAuthorizedKiloToken,
  scopeHandleAdoption,
  setEnv,
  setGrantExpiry,
  setTimers,
  setup,
  startAttempt,
  waitFor,
} from './helpers/sandbox-control-v2-credentials-test-support.js';
import type {
  ControlPlanePrepareInput,
  ControlPlaneRouteSpec,
  ControlPlaneRouteView,
  FakeProvider,
  GrantBrokerCalls,
  GrantBrokerService,
  GrantDiagnosticSnapshot,
  RouteContext,
  SandboxControlV2,
} from './helpers/sandbox-control-v2-credentials-test-support.js';

registerSandboxControlV2CredentialsCleanup();

describe('SandboxControlV2 credentials (B3)', () => {
  it('offers a renewed workspace MCP credential before a prompt without re-issuing the route grant', async () => {
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    const stub = await setup(provider, broker);
    const nowSeconds = Math.floor(Date.now() / 1000);
    const expiring = {
      url: 'https://mcp.kiloapps.io/mcp',
      token: 'expiring-workspace-mcp-grant',
      expiresAt: nowSeconds + 60,
    };
    const renewed = {
      ...expiring,
      token: 'renewed-workspace-mcp-grant',
      expiresAt: nowSeconds + 24 * 3600,
    };
    let current: typeof expiring | undefined = expiring;
    const issueMcpGrant = vi.fn(async () => current);
    await runInDurableObject(stub, instance => {
      instance.cloudAgentMcpGrantFor = issueMcpGrant;
    });
    const { wrapper, prepareFrame } = await prepareWarmRoute(
      stub,
      provider,
      prepareInput(SESSION, { ...credentialsSource(SESSION), createdOnPlatform: 'cloud-agent-web' })
    );
    if (prepareFrame?.type !== 'session.prepare') throw new Error('expected session.prepare');
    expect(prepareFrame.credentials?.cloudAgentMcp).toEqual(expiring);
    const issuedBefore = broker.githubIssued();

    // The workspace authority is unavailable: the prompt is delivered without a credentials frame.
    current = undefined;
    expect(await stub.deliver({ sessionId: SESSION, messages: [promptPayload('m1')] })).toBe(
      'sent'
    );
    expect((await wrapper.next())?.type).toBe('session.prompt');

    // The owner renewed the workspace: the next prompt carries the new credential first.
    current = renewed;
    expect(await stub.deliver({ sessionId: SESSION, messages: [promptPayload('m2')] })).toBe(
      'sent'
    );
    expect(await wrapper.next()).toMatchObject({
      type: 'session.credentials',
      sessionId: SESSION,
      cloudAgentMcp: renewed,
    });
    expect((await wrapper.next())?.type).toBe('session.prompt');
    expect(broker.githubIssued()).toBe(issuedBefore);

    // A current credential is not offered again.
    expect(await stub.deliver({ sessionId: SESSION, messages: [promptPayload('m3')] })).toBe(
      'sent'
    );
    expect((await wrapper.next())?.type).toBe('session.prompt');
    expect(issueMcpGrant).toHaveBeenCalledTimes(3);
    expect(JSON.stringify(await readRouteRow(stub, SESSION))).not.toContain(renewed.token);
  });

  it.each(['rejection', 'timeout'] as const)(
    'renews expired ordinary credentials despite optional MCP issuance %s and retries on later renewal',
    async failure => {
      const provider = createFakeProvider();
      const broker = createFakeCredentialBroker();
      const stub = await setup(provider, broker);
      const { wrapper } = await prepareWarmRoute(stub, provider);
      const mcpGrant = {
        url: 'https://mcp.kiloapps.io/mcp',
        token: 'recovered-optional-renewal-mcp-grant',
        expiresAt: Math.floor(Date.now() / 1000) + 24 * 3600,
      };
      let failIssuance = true;
      const issueMcpGrant = vi.fn(async () => {
        if (!failIssuance) return mcpGrant;
        if (failure === 'rejection') throw new Error(`MCP failure containing ${mcpGrant.token}`);
        return new Promise<typeof mcpGrant>(() => {});
      });
      const fields = vi.spyOn(logger, 'withFields').mockReturnValue(logger);
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      try {
        await runInDurableObject(stub, instance => {
          instance.cloudAgentMcpGrantFor = issueMcpGrant;
          setTimers(instance, { mcpGrantIssueMs: 100 });
        });
        await setGrantExpiry(stub, SESSION, Date.now() - 1);
        expect(await stub.deliver({ sessionId: SESSION, messages: [promptPayload('m1')] })).toBe(
          'sent'
        );
        const frame = await wrapper.next();
        if (frame?.type !== 'session.credentials') throw new Error('expected session.credentials');
        expect(frame.cloudAgentMcp).toBeUndefined();
        expect((await wrapper.next())?.type).toBe('session.prompt');
        const renewed = JSON.parse((await readRouteRow(stub, SESSION))?.grant ?? '{}');
        expect(frame.kilo.token).toBe(renewed.kilo.alias);
        expect(renewed.expiresAt - Date.now()).toBeGreaterThan(
          TIMERS.credentialGrantReissueBelowMs
        );
        expect(broker.githubIssued()).toBe(2);
        expect(await stub.status({ sessionId: SESSION })).toMatchObject({
          view: { state: 'ready' },
        });
        expect(issueMcpGrant).toHaveBeenCalledTimes(1);
        expect(fields).toHaveBeenCalledWith({
          sandboxId: SANDBOX_ID,
          sessionId: SESSION,
          workspaceSessionId: SESSION,
        });
        expect(warn).toHaveBeenCalledWith(
          'Optional Cloud Agent MCP grant unavailable; continuing without it'
        );
        expect(JSON.stringify([fields.mock.calls, warn.mock.calls])).not.toContain(mcpGrant.token);

        failIssuance = false;
        await setGrantExpiry(stub, SESSION, Date.now() + TIMERS.credentialGrantReissueBelowMs / 2);
        expect(await stub.deliver({ sessionId: SESSION, messages: [promptPayload('m2')] })).toBe(
          'sent'
        );
        expect(await wrapper.next()).toMatchObject({
          type: 'session.credentials',
          cloudAgentMcp: mcpGrant,
        });
        expect((await wrapper.next())?.type).toBe('session.prompt');
        expect(issueMcpGrant).toHaveBeenCalledTimes(2);
        expect(JSON.stringify(await readRouteRow(stub, SESSION))).not.toContain(mcpGrant.token);
      } finally {
        fields.mockRestore();
        warn.mockRestore();
      }
    }
  );

  /** Starts a cold prepare and connects its wrapper. Returns the frame types the wrapper receives. */
  async function connectPreparingWrapper(
    stub: DurableObjectStub<SandboxControlV2>,
    provider: FakeProvider
  ): Promise<string[]> {
    expect(await stub.prepare(prepareInput(SESSION))).toMatchObject({ state: 'preparing' });
    await waitFor(() => expect(provider.launchEnvs).toHaveLength(1));
    const credential = provider.launchEnvs[0]?.SANDBOX_CONTROL_CREDENTIAL;
    const allocationId = provider.launchEnvs[0]?.CONTROL_PLANE_ALLOCATION_ID;
    if (!credential || !allocationId) throw new Error('launch environment is missing identity');
    const wrapper = await FakeWrapper.connect({ sandboxId: SANDBOX_ID, credential });
    const frameTypes: string[] = [];
    wrapper.onFrame(frame => frameTypes.push(frame.type));
    await wrapper.hello({ wrapperId: 'wr_1', allocationId });
    return frameTypes;
  }

  it('logs only the schema issue paths when a prepare frame fails to parse', async () => {
    const provider = createFakeProvider();
    const stub = await setup(provider);
    const mcpGrant = {
      url: 'https://mcp.example.com/mcp',
      token: 'unparseable-workspace-mcp-grant',
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    };
    await runInDurableObject(stub, instance => {
      instance.cloudAgentMcpGrantFor = async () => mcpGrant;
    });
    const logged: Record<string, unknown>[] = [];
    const fields = vi.spyOn(logger, 'withFields').mockImplementation(value => {
      logged.push(value as unknown as Record<string, unknown>);
      return logger;
    });
    try {
      const frameTypes = await connectPreparingWrapper(stub, provider);
      await waitFor(async () => {
        expect(await stub.status({ sessionId: SESSION })).toMatchObject({
          view: { state: 'failed', reason: 'workspace_setup_failed' },
        });
      });
      expect(frameTypes).not.toContain('session.prepare');
    } finally {
      fields.mockRestore();
    }
    expect(logged).toContainEqual({
      sandboxId: SANDBOX_ID,
      sessionId: SESSION,
      attemptId: expect.any(String),
      errorName: 'ZodError',
      issues: [{ path: 'cloudAgentMcp.url', code: 'invalid_union' }],
    });
    expect(JSON.stringify(logged)).not.toContain(mcpGrant.token);
    expect(JSON.stringify(logged)).not.toContain('mcp.example.com');
  });

  it('fails a prepare with invalid_configuration when the MCP URL override is not accepted', async () => {
    const provider = createFakeProvider();
    const override = 'https://mcp.example.com/mcp';
    const stub = await setup(provider);
    await runInDurableObject(stub, instance => {
      setEnv(instance, { CLOUD_AGENT_MCP_URL_OVERRIDE: override });
    });
    const issueMcpGrant = vi.fn(async () => undefined);
    const logged: Record<string, unknown>[] = [];
    const fields = vi.spyOn(logger, 'withFields').mockImplementation(value => {
      logged.push(value as unknown as Record<string, unknown>);
      return logger;
    });
    try {
      await runInDurableObject(stub, instance => {
        instance.cloudAgentMcpGrantFor = issueMcpGrant;
      });
      const frameTypes = await connectPreparingWrapper(stub, provider);
      await waitFor(async () => {
        expect(await stub.status({ sessionId: SESSION })).toMatchObject({
          view: { state: 'failed', reason: 'invalid_configuration' },
        });
      });
      expect(frameTypes).not.toContain('session.prepare');
    } finally {
      fields.mockRestore();
    }
    expect(issueMcpGrant).not.toHaveBeenCalled();
    expect(logged).toContainEqual(
      expect.objectContaining({ sessionId: SESSION, envKey: 'CLOUD_AGENT_MCP_URL_OVERRIDE' })
    );
    expect(logged).toContainEqual(
      expect.objectContaining({ stage: 'cloud_agent_mcp_url_invalid' })
    );
    expect(JSON.stringify(logged)).not.toContain('mcp.example.com');
  });

  it('keeps reviews usable when the selected app bot identity is not configured', async () => {
    const provider = createFakeProvider();
    const stub = await setup(provider, createFakeCredentialBroker('lite'), {
      GITHUB_LITE_APP_SLUG: '',
      GITHUB_LITE_APP_BOT_USER_ID: '',
    });
    const input = prepareInput(SESSION, {
      ...credentialsSource(SESSION, {
        repository: { type: 'github', repo: 'acme/widgets', pullRequestNumber: 42 },
      }),
      createdOnPlatform: 'code-review',
    });
    input.spec.runtimeIsolation = 'per-session';
    input.spec.permission = { question: 'deny', edit: 'deny' };
    const { prepareFrame } = await prepareWarmRoute(stub, provider, input);
    if (prepareFrame?.type !== 'session.prepare') throw new Error('missing prepare frame');
    expect(prepareFrame.spec.githubReviewTarget).toBeUndefined();
    expect(prepareFrame.spec.permission).toEqual({
      ...input.spec.permission,
      schedule_wakeup: 'deny',
      cancel_wakeup: 'deny',
    });
  });

  it('resolves Git credentials and rejects unknown, expired, and mutated aliases', async () => {
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    const stub = await setup(provider, broker);
    await prepareWarmRoute(stub, provider);
    const grant = JSON.parse((await readRouteRow(stub, SESSION))?.grant ?? '{}');
    const alias = grant.scm.alias;
    const resolve = (credential: string, outboundContainerId = OUTBOUND_CONTAINER_ID) =>
      stub.resolveCredential({
        credential,
        outboundContainerId,
        url: 'https://github.com/acme/widgets.git/info/refs',
        method: 'GET',
      });
    expect((await resolve(alias))?.credential).toMatch(/^kgh2\./);
    expect(await resolve('kcp1.unknown.scope.github.xyz')).toBeNull();
    expect(await resolve(alias + 'mutated')).toBeNull();
    expect(await resolve(alias, 'other-container')).toBeNull();
    await setGrantExpiry(stub, SESSION, Date.now() - 1000);
    expect(await resolve(alias)).toBeNull();
  });

  it('never redeems Kilo aliases through the credential broker', async () => {
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    const stub = await setup(provider, broker);
    const { prepareFrame } = await prepareWarmRoute(stub, provider);
    if (prepareFrame?.type !== 'session.prepare') throw new Error('Missing prepare frame');
    expect(prepareFrame.credentials.proxy?.handle).toBeDefined();
    for (const url of [
      'https://api.kilo.ai/api/user',
      'https://api.kilo.ai/api/openrouter/chat/completions',
      'https://ingest.kilosessions.ai/api/session/' + kiloSessionIdFor(SESSION) + '/ingest',
    ]) {
      expect(
        await stub.resolveCredential({
          credential: prepareFrame.credentials.kilo.token,
          outboundContainerId: OUTBOUND_CONTAINER_ID,
          url,
          method: 'POST',
        })
      ).toBeNull();
    }
  });

  it('revokes the grant on release and rejects the stale alias afterwards', async () => {
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    const stub = await setup(provider, broker);
    const { wrapper } = await prepareWarmRoute(stub, provider);

    const grant = JSON.parse((await readRouteRow(stub, SESSION))?.grant ?? '{}') as {
      scm: { alias: string };
    };
    const alias = grant.scm.alias;
    const url = 'https://github.com/acme/widgets.git/info/refs';
    expect(
      await stub.resolveCredential({
        credential: alias,
        outboundContainerId: OUTBOUND_CONTAINER_ID,
        url,
        method: 'GET',
      })
    ).not.toBeNull();

    await stub.release({ sessionId: SESSION });

    expect(await readRouteRow(stub, SESSION)).toBeNull();
    expect(await stub.status({ sessionId: SESSION })).toMatchObject({
      sessionId: SESSION,
      view: { state: 'unknown' },
    });
    expect(
      await stub.resolveCredential({
        credential: alias,
        outboundContainerId: OUTBOUND_CONTAINER_ID,
        url,
        method: 'GET',
      })
    ).toBeNull();
    expect(await wrapper.next()).toEqual({ type: 'session.release', sessionId: SESSION });
  });

  it('rejects prepare without a credential source and never emits raw material', async () => {
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    const stub = await setup(provider, broker);

    expect(controlPlanePrepareInputSchema.safeParse({ spec: routeSpec(SESSION) }).success).toBe(
      false
    );
    // N3: the input spec must not carry `git.token` or `kilo`. The shared schema
    // documents the contract, but the live `stub.prepare` path is authoritative:
    // this is what catches a DO that stops applying the shared schema.
    const specWithGitToken = {
      ...routeSpec(SESSION),
      git: { url: 'https://github.com/acme/widgets.git', token: NATIVE_GIT_TOKEN },
    };
    expect(
      controlPlanePrepareInputSchema.safeParse({
        spec: specWithGitToken,
        credentials: credentialsSource(SESSION),
      }).success
    ).toBe(false);
    const specWithKilo = {
      ...routeSpec(SESSION),
      kilo: {
        scopeId: SESSION,
        token: NATIVE_KILO_TOKEN,
        targets: {
          backendBaseUrl: 'https://api.kilo.ai',
          providerBaseUrl: 'https://api.kilo.ai',
          sessionIngestBaseUrl: 'https://ingest.kilosessions.ai',
        },
      },
    };
    expect(
      controlPlanePrepareInputSchema.safeParse({
        spec: specWithKilo,
        credentials: credentialsSource(SESSION),
      }).success
    ).toBe(false);

    // Call inside the DO so the expected rejection does not surface as an
    // unhandled RPC rejection in the Workers test runtime.
    const rejects = (spec: unknown, credentials?: unknown) =>
      runInDurableObject(stub, async instance => {
        try {
          await instance.prepare({
            spec,
            ...(credentials === undefined ? {} : { credentials }),
          } as unknown as ControlPlanePrepareInput);
          return false;
        } catch {
          return true;
        }
      });
    expect(await rejects(specWithGitToken, credentialsSource(SESSION))).toBe(true);
    expect(await rejects(specWithKilo, credentialsSource(SESSION))).toBe(true);
    // Missing credentials is rejected by the same live path.
    expect(await rejects(routeSpec(SESSION))).toBe(true);
    expect(await readRouteRow(stub, SESSION)).toBeNull();
    expect(provider.launchEnvs).toHaveLength(0);
  });

  it('rejects a different owner and fails a cross-scope directory collision', async () => {
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    const stub = await setup(provider, broker);
    await prepareWarmRoute(stub, provider);

    const rejected = await runInDurableObject(stub, async instance => {
      try {
        await instance.prepare(
          prepareInput(SESSION_NEXT, credentialsSource(SESSION_NEXT, { userId: 'user_other' }))
        );
        return false;
      } catch {
        return true;
      }
    });
    expect(rejected).toBe(true);
    expect(await readRouteRow(stub, SESSION_NEXT)).toBeNull();

    // Same working directory under a different credential scope must fail.
    const colliding = { ...routeSpec(SESSION_NEXT), directory: `/workspace/${SESSION}` };
    const view = await stub.prepare(
      prepareInput(SESSION_NEXT, credentialsSource(SESSION_NEXT), colliding)
    );
    expect(view).toEqual({
      state: 'failed',
      attemptId: expect.any(String),
      reason: 'workspace_setup_failed',
    });
    const row = await readRouteRow(stub, SESSION_NEXT);
    expect(row?.state).toBe('failed');
  });

  it('fails only the route whose issuance fails and still prepares a later route', async () => {
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    const original = broker.issueGitHubSessionCapability.bind(broker);
    // Fail issuance for the first route only; issuance is not retried.
    let failing = true;
    broker.issueGitHubSessionCapability = () => {
      if (failing) return Promise.reject(new Error('git-token-service unavailable'));
      return original();
    };
    const stub = await setup(provider, broker);

    const failed = await stub.prepare(prepareInput(SESSION));
    expect(failed).toEqual({
      state: 'failed',
      attemptId: expect.any(String),
      reason: 'workspace_setup_failed',
    });
    const failedRow = await readRouteRow(stub, SESSION);
    expect(failedRow?.state).toBe('failed');
    expect(failedRow?.grant).toBeNull();

    // The next route still gets an attempt and a grant.
    failing = false;
    const next = await stub.prepare(prepareInput(SESSION_NEXT));
    expect(next).toMatchObject({ state: 'preparing', attemptId: expect.any(String) });
    await waitFor(() => expect(provider.launchEnvs).toHaveLength(1));
    const nextRow = await readRouteRow(stub, SESSION_NEXT);
    expect(nextRow?.state).toBe('preparing');
    expect(nextRow?.grant).not.toBeNull();
  });

  it('fails the route at once when grant issuance throws, without retrying', async () => {
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    // A permanent/validation issuance error: retrying a hung issuer would hold
    // the serial queue, so issuance is attempted exactly once.
    let issueCalls = 0;
    broker.issueGitHubSessionCapability = () => {
      issueCalls += 1;
      return Promise.reject(new Error('git-token-service unavailable'));
    };
    const stub = await setup(provider, broker);

    const failed = await stub.prepare(prepareInput(SESSION));
    expect(failed).toEqual({
      state: 'failed',
      attemptId: expect.any(String),
      reason: 'workspace_setup_failed',
    });
    expect(issueCalls).toBe(1);
  });

  it('bounds a hung grant issuance and releases the queue when it times out', async () => {
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    const original = broker.issueGitHubSessionCapability.bind(broker);
    let hang = true;
    broker.issueGitHubSessionCapability = () => {
      if (hang) return new Promise<never>(() => {});
      return original();
    };
    const stub = await setup(provider, broker);
    // Production uses the 30 s provider-stop bound; shorten it for the test.
    await runInDurableObject(stub, instance => {
      setTimers(instance, { grantIssueMs: 200 });
    });

    const started = Date.now();
    const view = await stub.prepare(prepareInput(SESSION));
    const elapsed = Date.now() - started;
    expect(view).toMatchObject({ state: 'failed', reason: 'workspace_setup_failed' });
    expect(elapsed).toBeGreaterThanOrEqual(100);
    expect(elapsed).toBeLessThan(5_000);
    expect((await readRouteRow(stub, SESSION))?.state).toBe('failed');

    // The serial queue is free: deliver, a later prepare, and alarm are prompt.
    hang = false;
    const queueStarted = Date.now();
    expect(await stub.deliver({ sessionId: SESSION, messages: [promptPayload('m1')] })).toBe(
      'not_ready'
    );
    expect((await stub.prepare(prepareInput(SESSION_NEXT))).state).toBe('preparing');
    await runInDurableObject(stub, instance => instance.alarm());
    expect(Date.now() - queueStarted).toBeLessThan(5_000);
  });

  it('does not persist raw issuer material on a failed route', async () => {
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    broker.issueGitHubSessionCapability = () =>
      Promise.reject(new Error('git-token-service unavailable'));
    const stub = await setup(provider, broker);

    await stub.prepare(prepareInput(SESSION));
    const row = await readRouteRow(stub, SESSION);
    expect(row?.state).toBe('failed');
    expect(JSON.stringify(row?.spec)).not.toContain(NATIVE_KILO_TOKEN);
    expect(JSON.stringify(row?.spec)).not.toContain(NATIVE_GIT_TOKEN);
    expect(row?.credential_source).toBeNull();
  });

  it('continues the restart loop when refresh fails for one expiring route', async () => {
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    const stub = await setup(provider, broker);
    const { wrapper, credential, allocationId } = await prepareWarmRoute(stub, provider);

    // A sibling route is already preparing on the same sandbox.
    await stub.prepare(prepareInput(SESSION_NEXT));
    const siblingPrepare = await wrapper.next();
    expect(siblingPrepare?.type).toBe('session.prepare');
    await setGrantExpiry(stub, SESSION, Date.now() + TIMERS.credentialGrantReissueBelowMs / 2);

    // Fail the next issuance (the ready route's restart re-mint).
    broker.issueGitHubSessionCapability = () =>
      Promise.reject(new Error('git-token-service unavailable'));
    wrapper.close();
    await waitFor(async () => expect((await stub.getAllocationState()).kind).toBe('disconnected'));
    const wrapper2 = await FakeWrapper.connect({ sandboxId: SANDBOX_ID, credential });
    expect(await wrapper2.hello({ wrapperId: 'wr_2', allocationId })).toEqual({
      type: 'welcome',
      protocolVersion: CONTROL_PLANE_PROTOCOL_VERSION,
    });

    // The failing route is marked failed; the loop still serves the sibling.
    await waitFor(async () => expect((await readRouteRow(stub, SESSION))?.state).toBe('failed'));
    const next = await wrapper2.next();
    expect(next?.type).toBe('session.prepare');
    if (next?.type !== 'session.prepare') throw new Error('expected session.prepare');
    expect(next.spec.sessionId).toBe(SESSION_NEXT);
  });
});

const SUPER_SECRET_TOKEN = 'SUPER_SECRET_TOKEN';
const USER_SECRET = 'user_secret_991';
const SECRET_REPO_URL = 'https://secret.example/acme/widgets.git';
const REPO_SECRET = 'repo_secret_442';
const CONTENT_SECRET = 'content_secret_773';
const GITHUB_INTEGRATION_ID = '11111111-1111-4111-8111-111111111111';

type GrantBrokerCalls = { github: number; gitlab: number; authorize: number };

/**
 * The broker seam: the object bound to `GIT_TOKEN_SERVICE` carries only service
 * methods, so a method failure is never confused with a binding failure. Call
 * counters live on the sibling test object.
 */
type GrantBrokerService = {
  issueGitHubSessionCapability: () => Promise<unknown>;
  issueGitLabSessionCapability: () => Promise<unknown>;
  authorizeCloudAgentGitHubRepo: () => Promise<unknown>;
  /** Present only in the cold-grant GitHub resolution cases below. */
  getCloudAgentAuthForRepo?: (params: Record<string, unknown>) => Promise<unknown>;
};

function createGrantBroker(): { calls: GrantBrokerCalls; service: GrantBrokerService } {
  const calls: GrantBrokerCalls = { github: 0, gitlab: 0, authorize: 0 };
  const service: GrantBrokerService = {
    async issueGitHubSessionCapability() {
      calls.github += 1;
      return {
        success: true,
        capability: `kgh2.${calls.github}`,
        installationId: 1,
        accountLogin: 'acme',
        appType: 'standard',
        source: 'managed',
      };
    },
    async issueGitLabSessionCapability() {
      calls.gitlab += 1;
      return { success: false, reason: 'no_token' };
    },
    async authorizeCloudAgentGitHubRepo() {
      calls.authorize += 1;
      return { success: true };
    },
  };
  return { calls, service };
}

async function installGrantBroker(
  stub: DurableObjectStub<SandboxControlV2>,
  service: GrantBrokerService,
  mutate?: (env: Record<string, unknown>) => void
): Promise<void> {
  await runInDurableObject(stub, instance => {
    const mutableEnv = instance.env as Record<string, unknown>;
    mutableEnv.GIT_TOKEN_SERVICE = service;
    mutate?.(mutableEnv);
  });
}

function captureRouteFailed(): {
  events: Record<string, unknown>[];
  restore: () => void;
  forAttempt: (attemptId: string) => Record<string, unknown>[];
} {
  const events: Record<string, unknown>[] = [];
  const spy = vi.spyOn(logger, 'withFields').mockImplementation(fields => {
    const bounded = fields as unknown as Record<string, unknown>;
    if (bounded.diagnosticEvent === 'route_failed') events.push(bounded);
    return logger;
  });
  return {
    events,
    restore: () => spy.mockRestore(),
    forAttempt: (attemptId: string) => events.filter(event => event.attemptId === attemptId),
  };
}

function failedAttemptId(view: ControlPlaneRouteView): string {
  if (view.state !== 'failed') throw new Error(`expected a failed route, got ${view.state}`);
  return view.attemptId;
}

describe('SandboxControlV2 cold grant rejection diagnostics', () => {
  it('rechecks provenance at the final log picker and does not attach it to another decision', () => {
    for (const provenance of [
      'synthetic-private-value',
      { token: 'synthetic-secret' },
      null,
      404,
    ]) {
      expect(
        pickGrantDiagnosticFields({
          grantPhase: 'broker_issuance',
          grantFailureReason: 'no_installation_found',
          grantRejectionProvenance: provenance,
        } as GrantDiagnosticSnapshot)
      ).not.toHaveProperty('grantRejectionProvenance');
    }
    expect(
      pickGrantDiagnosticFields({
        grantPhase: 'broker_authorization',
        grantFailureReason: 'no_installation_found',
        grantRejectionProvenance: 'managed_lookup_miss',
      })
    ).not.toHaveProperty('grantRejectionProvenance');
  });

  it.each([
    ['managed_lookup_miss', 'github_repository_access_denied'],
    ['ambiguous_eligible_installations', 'workspace_setup_failed'],
    ['installation_token_http404', 'github_repository_access_denied'],
    [undefined, 'github_repository_access_denied'],
    ['secret-repository-name', 'github_repository_access_denied'],
    [{ token: 'secret-token' }, 'github_repository_access_denied'],
    [404, 'github_repository_access_denied'],
  ] as const)(
    'retains only closed final broker provenance: %j',
    async (rejectionProvenance, expectedReason) => {
      const broker = createGrantBroker();
      broker.service.issueGitHubSessionCapability = async () => {
        broker.calls.github += 1;
        return { success: false, reason: 'no_installation_found', rejectionProvenance } as never;
      };
      const stub = await setup(createFakeProvider());
      await installGrantBroker(stub, broker.service);
      const capture = captureRouteFailed();
      const view = await stub.prepare(prepareInput(SESSION));
      const events = capture.forAttempt(failedAttemptId(view));
      capture.restore();
      expect(view).toEqual({
        state: 'failed',
        attemptId: expect.any(String),
        reason: expectedReason,
      });
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        grantPhase: 'broker_issuance',
        grantFailureReason: 'no_installation_found',
      });
      if (typeof rejectionProvenance === 'string' && !rejectionProvenance.startsWith('secret')) {
        expect(events[0]?.grantRejectionProvenance).toBe(rejectionProvenance);
      } else {
        expect(events[0]).not.toHaveProperty('grantRejectionProvenance');
      }
      expect(broker.calls).toEqual({ github: 1, gitlab: 0, authorize: 0 });
      const serialized = JSON.stringify(events[0]);
      expect(serialized.length).toBeLessThanOrEqual(2048);
      expect(serialized).not.toContain('secret-');
      const row = await readRouteRow(stub, SESSION);
      expect(row?.state).toBe('failed');
      expect(row?.attempt_deadline_at).toBe(0);
    }
  );

  it('fails the route when the native containers namespace is unbound', async () => {
    const provider = createFakeProvider();
    const broker = createGrantBroker();
    const stub = await setup(provider);
    // The native containers namespace is missing, not redirected to a
    // stand-in that throws. The original idFromName call still raises.
    await installGrantBroker(stub, broker.service, env => {
      delete env.SANDBOX_CONTAINERS;
    });

    const capture = captureRouteFailed();
    const view = await stub.prepare(prepareInput(SESSION));
    const events = capture.forAttempt(failedAttemptId(view));
    capture.restore();

    expect(view).toEqual({
      state: 'failed',
      attemptId: expect.any(String),
      reason: 'workspace_setup_failed',
    });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      diagnosticEvent: 'route_failed',
      stage: 'credential_grant_failed',
      reason: 'workspace_setup_failed',
      provider: 'cloudflare-containers',
    });
    expect(broker.calls).toEqual({ github: 0, gitlab: 0, authorize: 0 });
    const row = await readRouteRow(stub, SESSION);
    expect(row?.state).toBe('failed');
    expect(row?.attempt_deadline_at).toBe(0);
  });

  it('labels a missing runtime proxy target as configuration with the token class', async () => {
    const provider = createFakeProvider();
    const broker = createGrantBroker();
    const stub = await setup(provider);
    // The local test config binds WORKER_URL; this case needs it absent so the
    // runtime proxy has no target.
    await installGrantBroker(stub, broker.service, env => {
      env.WORKER_URL = undefined;
    });

    const capture = captureRouteFailed();
    const view = await stub.prepare(
      prepareInput(SESSION, credentialsSource(SESSION, { kiloToken: runtimeAuthorizedKiloToken() }))
    );
    const events = capture.forAttempt(failedAttemptId(view));
    capture.restore();

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      grantPhase: 'configuration',
      grantFailureReason: 'runtime_proxy_targets_unavailable',
      provider: 'cloudflare-containers',
      containment: 'enabled',
      repositoryKind: 'github',
      tokenClass: 'runtime_authorized',
    });
    expect(broker.calls).toEqual({ github: 0, gitlab: 0, authorize: 0 });
  });

  it('labels an invalid Kilo token as validation and omits the token class', async () => {
    const provider = createFakeProvider();
    const broker = createGrantBroker();
    const stub = await setup(provider);
    await installGrantBroker(stub, broker.service);

    const capture = captureRouteFailed();
    const view = await stub.prepare(
      prepareInput(
        SESSION,
        credentialsSource(SESSION, { userId: USER_SECRET, kiloToken: `kka1.${SUPER_SECRET_TOKEN}` })
      )
    );
    const events = capture.forAttempt(failedAttemptId(view));
    capture.restore();

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      grantPhase: 'validation',
      grantFailureReason: 'invalid_token',
    });
    // The helper rejects before its repository and decode steps, so neither the
    // repository kind nor the token class is set on this attempt. The Sandbox DO
    // has already decoded the token for its own decision; the helper has not.
    expect(events[0]).not.toHaveProperty('repositoryKind');
    expect(events[0]).not.toHaveProperty('tokenClass');
    expect(broker.calls).toEqual({ github: 0, gitlab: 0, authorize: 0 });
    expect(JSON.stringify(events)).not.toContain(SUPER_SECRET_TOKEN);
    expect(JSON.stringify(events)).not.toContain(USER_SECRET);
  });

  it('labels declared GitHub issuance with the broker reason and bounds the payload', async () => {
    const provider = createFakeProvider();
    const broker = createGrantBroker();
    broker.service.issueGitHubSessionCapability = async () => {
      broker.calls.github += 1;
      return { success: false, reason: 'repository_not_installed' };
    };
    const stub = await setup(provider);
    await installGrantBroker(stub, broker.service);

    const capture = captureRouteFailed();
    // Markers in every input class that must never reach the payload: token,
    // user id, repository identity (which becomes the clone URL) and content
    // (the session directory).
    const source = credentialsSource(SESSION, {
      userId: USER_SECRET,
      kiloToken: runtimeAuthorizedKiloToken(SUPER_SECRET_TOKEN),
      repository: { type: 'github', repo: `acme/widgets_${REPO_SECRET}` },
    });
    const view = await stub.prepare(
      prepareInput(SESSION, source, {
        ...routeSpec(SESSION),
        directory: `/workspace/${CONTENT_SECRET}`,
      })
    );
    const events = capture.forAttempt(failedAttemptId(view));
    capture.restore();

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      diagnosticEvent: 'route_failed',
      stage: 'credential_grant_failed',
      reason: 'github_repository_access_denied',
      grantPhase: 'broker_issuance',
      grantFailureReason: 'repository_not_installed',
      provider: 'cloudflare-containers',
      containment: 'enabled',
      repositoryKind: 'github',
      tokenClass: 'runtime_authorized',
    });
    expect(broker.calls).toEqual({ github: 1, gitlab: 0, authorize: 0 });
    const serialized = JSON.stringify(events[0]);
    expect(serialized.length).toBeLessThanOrEqual(2048);
    for (const marker of [SUPER_SECRET_TOKEN, USER_SECRET, REPO_SECRET, CONTENT_SECRET]) {
      expect(serialized).not.toContain(marker);
    }
    const row = await readRouteRow(stub, SESSION);
    expect(row?.state).toBe('failed');
    expect(row?.attempt_deadline_at).toBe(0);
  });

  it('fails a route with the bounded installation-token denial and lets the session retry', async () => {
    const provider = createFakeProvider();
    const broker = createGrantBroker();
    broker.service.issueGitHubSessionCapability = async () => {
      broker.calls.github += 1;
      return { success: false, reason: 'github_installation_token_rejected' };
    };
    const stub = await setup(provider);
    await installGrantBroker(stub, broker.service);

    const capture = captureRouteFailed();
    const view = await stub.prepare(prepareInput(SESSION));
    const events = capture.forAttempt(failedAttemptId(view));
    capture.restore();

    expect(view).toEqual({
      state: 'failed',
      attemptId: expect.any(String),
      reason: 'github_installation_token_rejected',
    });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      diagnosticEvent: 'route_failed',
      stage: 'credential_grant_failed',
      reason: 'github_installation_token_rejected',
      grantPhase: 'broker_issuance',
      grantFailureReason: 'github_installation_token_rejected',
      provider: 'cloudflare-containers',
      containment: 'enabled',
      repositoryKind: 'github',
      tokenClass: 'runtime_authorized',
    });
    expect(broker.calls).toEqual({ github: 1, gitlab: 0, authorize: 0 });

    // The failed attempt issued no credential: the route never held a grant.
    const failedRow = await readRouteRow(stub, SESSION);
    expect(failedRow?.state).toBe('failed');
    expect(failedRow?.grant).toBeNull();

    // The denial is not permanent: a later prepare for the same session is a
    // new attempt, and the provider's next answer issues the capability.
    broker.service.issueGitHubSessionCapability = async () => {
      broker.calls.github += 1;
      return {
        success: true,
        capability: `kgh2.${broker.calls.github}`,
        installationId: 1,
        accountLogin: 'acme',
        appType: 'standard',
        source: 'managed',
      };
    };
    const retry = await stub.prepare(prepareInput(SESSION));
    expect(retry).toMatchObject({ state: 'preparing', attemptId: expect.any(String) });
    if (retry.state !== 'preparing') throw new Error('expected a preparing retry');
    expect(retry.attemptId).not.toBe(view.attemptId);
    expect(broker.calls.github).toBe(2);
    const retryRow = await readRouteRow(stub, SESSION);
    expect(retryRow?.state).toBe('preparing');
    expect(retryRow?.grant).not.toBeNull();
  });

  it('labels declared GitHub authorization before any capability issue', async () => {
    const provider = createFakeProvider();
    const broker = createGrantBroker();
    broker.service.authorizeCloudAgentGitHubRepo = async () => {
      broker.calls.authorize += 1;
      return { success: false, reason: 'integration_mismatch' };
    };
    const stub = await setup(provider);
    await installGrantBroker(stub, broker.service);

    const capture = captureRouteFailed();
    const view = await stub.prepare(
      prepareInput(
        SESSION,
        credentialsSource(SESSION, {
          repository: {
            type: 'github',
            repo: 'acme/widgets',
            githubIntegrationId: GITHUB_INTEGRATION_ID,
          },
        })
      )
    );
    const events = capture.forAttempt(failedAttemptId(view));
    capture.restore();

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      reason: 'github_integration_mismatch',
      grantPhase: 'broker_authorization',
      grantFailureReason: 'integration_mismatch',
    });
    expect(broker.calls).toEqual({ github: 0, gitlab: 0, authorize: 1 });
  });

  it('labels a missing whole service binding as configuration', async () => {
    const provider = createFakeProvider();
    const broker = createGrantBroker();
    const stub = await setup(provider);
    // The whole binding is gone, not just one method: a present binding whose
    // method is absent would be `rpc_error`, not `service_not_configured`.
    await installGrantBroker(stub, broker.service, env => {
      delete env.GIT_TOKEN_SERVICE;
    });

    const capture = captureRouteFailed();
    const view = await stub.prepare(prepareInput(SESSION));
    const events = capture.forAttempt(failedAttemptId(view));
    capture.restore();

    expect(view).toEqual({
      state: 'failed',
      attemptId: expect.any(String),
      reason: 'workspace_setup_failed',
    });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      grantPhase: 'configuration',
      grantFailureReason: 'service_not_configured',
      stage: 'credential_grant_failed',
      reason: 'workspace_setup_failed',
    });
    expect(broker.calls).toEqual({ github: 0, gitlab: 0, authorize: 0 });
    const row = await readRouteRow(stub, SESSION);
    expect(row?.state).toBe('failed');
    expect(row?.attempt_deadline_at).toBe(0);
  });

  it('allowlists GitLab reasons and collapses a raw string to unknown', async () => {
    const provider = createFakeProvider();
    const broker = createGrantBroker();
    const stub = await setup(provider);
    await installGrantBroker(stub, broker.service);
    const source = (sessionId: string) =>
      credentialsSource(sessionId, { repository: { type: 'gitlab', url: SECRET_REPO_URL } });

    broker.service.issueGitLabSessionCapability = async () => {
      broker.calls.gitlab += 1;
      return { success: false, reason: 'no_token' };
    };
    const capture = captureRouteFailed();
    const first = await stub.prepare(prepareInput(SESSION, source(SESSION)));
    const firstEvents = capture.forAttempt(failedAttemptId(first));

    broker.service.issueGitLabSessionCapability = async () => {
      broker.calls.gitlab += 1;
      return { success: false, reason: 'https://secret.example/leak' };
    };
    const second = await stub.prepare(prepareInput(SESSION_NEXT, source(SESSION_NEXT)));
    const secondEvents = capture.forAttempt(failedAttemptId(second));
    capture.restore();

    expect(firstEvents).toHaveLength(1);
    expect(firstEvents[0]).toMatchObject({
      grantPhase: 'broker_issuance',
      grantFailureReason: 'no_token',
    });
    expect(secondEvents).toHaveLength(1);
    expect(secondEvents[0]).toMatchObject({
      grantPhase: 'broker_issuance',
      grantFailureReason: 'unknown',
    });
    expect(JSON.stringify(secondEvents)).not.toContain('https://secret.example');
  });

  it('labels a cross-scope directory collision as compatibility', async () => {
    const provider = createFakeProvider();
    const stub = await setup(provider);
    await prepareWarmRoute(stub, provider);

    const capture = captureRouteFailed();
    const collidingSpec: ControlPlaneRouteSpec = {
      ...routeSpec(SESSION_NEXT),
      directory: `/workspace/${SESSION}`,
    };
    const view = await stub.prepare(
      prepareInput(SESSION_NEXT, credentialsSource(SESSION_NEXT), collidingSpec)
    );
    const events = capture.forAttempt(failedAttemptId(view));
    capture.restore();

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      grantPhase: 'compatibility',
      grantFailureReason: 'scope_mismatch',
      stage: 'credential_grant_failed',
    });
  });

  it('seals a timed-out attempt against a late rejection and lets a sibling proceed', async () => {
    const provider = createFakeProvider();
    const broker = createGrantBroker();
    const stub = await setup(provider);
    await installGrantBroker(stub, broker.service);
    // Production uses the provider-stop bound; shorten it for the test.
    await runInDurableObject(stub, instance => {
      setTimers(instance, { grantIssueMs: 200 });
    });

    let hanging = true;
    let rejectGitHub: (error: Error) => void = () => {};
    const issueGitHub = broker.service.issueGitHubSessionCapability;
    broker.service.issueGitHubSessionCapability = () => {
      if (hanging) {
        broker.calls.github += 1;
        return new Promise<never>((_resolve, reject) => {
          rejectGitHub = reject;
        });
      }
      return issueGitHub();
    };

    const capture = captureRouteFailed();
    const started = Date.now();
    const view = await stub.prepare(prepareInput(SESSION));
    const elapsed = Date.now() - started;
    const attemptId = failedAttemptId(view);
    expect(elapsed).toBeGreaterThanOrEqual(100);
    expect(elapsed).toBeLessThan(5_000);
    const timeoutEvents = capture.forAttempt(attemptId);
    expect(timeoutEvents).toHaveLength(1);
    expect(timeoutEvents[0]).toMatchObject({
      grantPhase: 'timeout',
      grantFailureReason: 'issuance_timeout',
      stage: 'credential_grant_failed',
      reason: 'workspace_setup_failed',
      provider: 'cloudflare-containers',
      containment: 'enabled',
    });
    const eventBeforeLateSettlement = structuredClone(timeoutEvents[0]);
    const rowBeforeLateSettlement = await readRouteRow(stub, SESSION);
    expect(rowBeforeLateSettlement?.state).toBe('failed');
    expect(rowBeforeLateSettlement?.attempt_deadline_at).toBe(0);

    // The serial queue is free, so the sibling still prepares.
    hanging = false;
    expect((await stub.prepare(prepareInput(SESSION_NEXT))).state).toBe('preparing');

    // The late rejection lands on the sealed attempt and cannot rewrite it.
    rejectGitHub(new Error(SUPER_SECRET_TOKEN));
    await new Promise(resolve => setTimeout(resolve, 50));
    capture.restore();

    expect(capture.forAttempt(attemptId)).toHaveLength(1);
    expect(capture.events.filter(event => event.attemptId === attemptId)).toHaveLength(1);
    expect(capture.forAttempt(attemptId)[0]).toEqual(eventBeforeLateSettlement);
    const rowAfterLateSettlement = await readRouteRow(stub, SESSION);
    expect(rowAfterLateSettlement).toEqual(rowBeforeLateSettlement);
    expect(rowAfterLateSettlement?.state).toBe('failed');
    expect(rowAfterLateSettlement?.attempt_deadline_at).toBe(0);
    expect((await stub.status({ sessionId: SESSION_NEXT })).view.state).toBe('preparing');
    expect(JSON.stringify(capture.events)).not.toContain(SUPER_SECRET_TOKEN);
  });

  it('passes the original thrown reference to the stage owner', async () => {
    const provider = createFakeProvider();
    const stub = await setup(provider);

    const frozenError = Object.freeze(new Error('held frozen error'));
    const typedError = Object.freeze(new scopeHandleAdoption.ScopeMemberLimitError());
    const stageSpy = vi.spyOn(scopeHandleAdoption, 'admissionFailureStage');
    const capture = captureRouteFailed();

    const run = async (thrown: unknown): Promise<void> => {
      await runInDurableObject(stub, async (_instance, state) => {
        const db = drizzle(state.storage, { logger: false });
        const ctx = {
          db,
          now: () => 1_000,
          routePreparationMs: 1_000,
          sendPrepare: () => {},
          notify: async () => {},
          issueGrant: async (): Promise<never> => {
            throw thrown;
          },
          applyPolicy: async () => true,
          publishGrant: () => {},
          announceRestart: () => {},
        } as unknown as RouteContext;
        await startAttempt(ctx, routeSpec(SESSION), credentialsSource(SESSION), null);
      });
    };

    await run(frozenError);
    await run(SUPER_SECRET_TOKEN);
    await run(typedError);
    capture.restore();

    const calls = stageSpy.mock.calls;
    stageSpy.mockRestore();
    // The stage owner still receives the exact reference the issuer threw.
    expect(calls[0]?.[0]).toBe(frozenError);
    expect(calls[1]?.[0]).toBe(SUPER_SECRET_TOKEN);
    expect(calls[2]?.[0]).toBe(typedError);

    expect(Object.isFrozen(frozenError)).toBe(true);
    expect(frozenError.message).toBe('held frozen error');
    expect(typedError).toBeInstanceOf(scopeHandleAdoption.ScopeMemberLimitError);

    expect(capture.events).toHaveLength(3);
    expect(capture.events.map(event => event.stage)).toEqual([
      'credential_grant_failed',
      'credential_grant_failed',
      'scope_member_limit',
    ]);
    expect(capture.events.every(event => event.reason === 'workspace_setup_failed')).toBe(true);
    // The catch never reads the thrown value, so the unset context stays unknown.
    expect(
      capture.events.every(
        event => event.grantPhase === 'unknown' && event.grantFailureReason === 'unknown'
      )
    ).toBe(true);
  });
});
