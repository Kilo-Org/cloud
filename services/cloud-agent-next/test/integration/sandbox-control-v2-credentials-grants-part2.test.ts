import { describe, expect, it, vi } from 'vitest';
import {
  LEGACY_KILO_SESSION,
  LEGACY_SCOPE,
  LEGACY_SESSION,
  LOCAL_KILO_TARGETS,
  NATIVE_GIT_TOKEN,
  NATIVE_KILO_TOKEN,
  SANDBOX_ID,
  SCM_REPOSITORIES,
  SESSION,
  TIMERS,
  createFakeCredentialBroker,
  createFakeProvider,
  createScmBroker,
  credentialsSource,
  deleteRoute,
  drizzle,
  expireAllocation,
  fakeOutboundContainerId,
  kiloSessionIdFor,
  legacyGrant,
  listScopeGrants,
  logger,
  prepareInput,
  prepareWarmRoute,
  promptPayload,
  readRouteRow,
  readScopeGrant,
  registerSandboxControlV2CredentialsCleanup,
  routeSpec,
  runInDurableObject,
  runtimeAuthorizedKiloToken,
  scopeGrants,
  setEnv,
  setGrantExpiry,
  setup,
  waitFor,
} from './helpers/sandbox-control-v2-credentials-test-support.js';

registerSandboxControlV2CredentialsCleanup();

describe('SandboxControlV2 credentials (B3) (part 2)', () => {
  it('reads, lists, and cleans up a persisted legacy containment-off grant', async () => {
    const provider = createFakeProvider();
    const stub = await setup(provider);
    await prepareWarmRoute(stub, provider);
    const legacy = legacyGrant({
      sessionId: LEGACY_SESSION,
      kiloSessionId: LEGACY_KILO_SESSION,
      scopeId: LEGACY_SCOPE,
      directory: '/workspace/legacy',
      targets: LOCAL_KILO_TARGETS,
    });

    await runInDurableObject(stub, async (_instance, state) => {
      const db = drizzle(state.storage, { logger: false });
      db.insert(scopeGrants)
        .values({ id: `${LEGACY_SCOPE}:legacy`, grant: JSON.stringify(legacy) })
        .run();

      expect(readScopeGrant(db, `${LEGACY_SCOPE}:legacy`)).toMatchObject({
        containmentEnabled: false,
        scopeId: LEGACY_SCOPE,
      });
      expect(listScopeGrants(db).map(grant => grant.scopeId)).toEqual(
        expect.arrayContaining([LEGACY_SCOPE])
      );

      await deleteRoute(db, state.storage.kv, LEGACY_SESSION);

      expect(readScopeGrant(db, `${LEGACY_SCOPE}:legacy`)).toBeNull();
      expect(listScopeGrants(db).map(grant => grant.scopeId)).not.toContain(LEGACY_SCOPE);
    });
  });

  it('fails a persisted legacy containment-off grant with the upgrade stage', async () => {
    const provider = createFakeProvider();
    const stub = await setup(provider, createFakeCredentialBroker(), {});
    const spec = { ...routeSpec(SESSION), directory: '/workspace/legacy' };
    const legacy = legacyGrant({
      sessionId: SESSION,
      kiloSessionId: kiloSessionIdFor(SESSION),
      scopeId: LEGACY_SCOPE,
      directory: spec.directory,
      targets: LOCAL_KILO_TARGETS,
    });
    await runInDurableObject(stub, (_instance, state) => {
      const db = drizzle(state.storage, { logger: false });
      db.insert(scopeGrants)
        .values({ id: `${LEGACY_SCOPE}:legacy`, grant: JSON.stringify(legacy) })
        .run();
    });
    const source = {
      ...credentialsSource(SESSION, {
        kiloToken: NATIVE_KILO_TOKEN,
        repository: { type: 'git', url: 'https://github.com/acme/widgets.git' },
      }),
      scopeId: LEGACY_SCOPE,
    };
    const diagnostics: Record<string, unknown>[] = [];
    const spy = vi.spyOn(logger, 'withFields').mockImplementation(fields => {
      const bounded = fields as unknown as Record<string, unknown>;
      if (bounded.diagnosticEvent === 'route_failed') diagnostics.push(bounded);
      return logger;
    });
    const view = await stub.prepare({
      ...prepareInput(SESSION, source, spec),
      sandboxSelection: {
        provider: 'cloudflare-containers',
        containment: { kilocode: false, github: false },
      },
    });
    spy.mockRestore();

    expect(view).toMatchObject({ state: 'failed', reason: 'credential_upgrade_required' });
    expect(diagnostics).toContainEqual(
      expect.objectContaining({ stage: 'credential_upgrade_required' })
    );
    expect(provider.intents).toHaveLength(0);
    expect(JSON.stringify(await readRouteRow(stub, SESSION))).not.toContain(NATIVE_KILO_TOKEN);
  });

  it('derives the outbound container id from the logical sandbox key while stopped', async () => {
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    const stub = await setup(provider, broker);

    // A pin whose allocation name differs from the sandbox id (cutover/explicit
    // ensure), then a stop leaves the DO stopped with that pin.
    await runInDurableObject(stub, instance =>
      instance.ensureAllocation({ allocationName: 'custom_alloc' })
    );
    await waitFor(() => expect(provider.launchEnvs).toHaveLength(1));
    await expireAllocation(stub);
    await waitFor(async () => expect((await stub.getAllocationState()).kind).toBe('stopped'));

    const view = await stub.prepare(prepareInput(SESSION));
    expect(view).toMatchObject({ state: 'preparing', attemptId: expect.any(String) });
    const grant = JSON.parse((await readRouteRow(stub, SESSION))?.grant ?? '{}') as {
      outboundContainerId?: string;
    };
    // The native outbound id follows the logical key, not the pin's allocation
    // name: the containers provider must address the same sandbox identity.
    expect(grant.outboundContainerId).toBe(fakeOutboundContainerId(SANDBOX_ID));
  });

  it('sends issued aliases in session.prepare and never the credential source', async () => {
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    const stub = await setup(provider, broker);

    const input = prepareInput(SESSION, {
      ...credentialsSource(SESSION),
      createdOnPlatform: 'code-review',
    });
    input.spec.env = { GH_TOKEN: 'profile-token', GITHUB_TOKEN: 'profile-github-token' };
    const { prepareFrame } = await prepareWarmRoute(stub, provider, input);

    expect(prepareFrame?.type).toBe('session.prepare');
    const serialized = JSON.stringify(prepareFrame);
    expect(serialized).not.toContain(NATIVE_KILO_TOKEN);
    expect(serialized).not.toContain(NATIVE_GIT_TOKEN);
    expect(serialized).not.toContain('user_123');
    expect(serialized).not.toContain('repository');
    expect(serialized).not.toContain('"userId"');

    if (prepareFrame?.type !== 'session.prepare') throw new Error('missing prepare frame');
    expect(prepareFrame.spec.createdOnPlatform).toBe('code-review');
    expect(prepareFrame.credentials?.kilo.token).toMatch(/^kcp1\./);
    expect(prepareFrame.credentials?.git?.token).toMatch(/^kcp1\./);
    expect(prepareFrame.credentials?.git?.platform).toBe('github');
    expect(prepareFrame.spec.kilo?.token).toBe(prepareFrame.credentials?.kilo.token);
    expect(prepareFrame.spec.env?.KILOCODE_TOKEN).toMatch(/^kcp1\./);
    expect(prepareFrame.spec.env?.GH_TOKEN).toMatch(/^kcp1\./);
    expect(prepareFrame.spec.env?.GH_TOKEN).toBe(prepareFrame.credentials?.git?.token);
    expect(prepareFrame.credentials?.sessionId).toBe(SESSION);

    const row = await readRouteRow(stub, SESSION);
    expect(row?.credential_source).toContain(kiloSessionIdFor(SESSION));
    const grant = JSON.parse(row?.grant ?? '{}') as {
      kilo: { alias: string; token: string };
    };
    expect(grant.kilo.token).toBe(runtimeAuthorizedKiloToken());
    expect(grant.kilo.alias).toBe(prepareFrame.credentials?.kilo.token);
    expect(broker.githubIssued()).toBe(1);
  });

  it.each([
    { appType: 'standard', runtimeContract: 'legacy' },
    { appType: 'lite', runtimeContract: 'legacy' },
    { appType: 'standard', runtimeContract: 'worktree' },
    { appType: 'lite', runtimeContract: 'worktree' },
  ] as const)(
    'derives the $appType publisher for $runtimeContract allocations from the issued app and preserves review permissions through projection and refresh',
    async ({ appType, runtimeContract }) => {
      const provider = createFakeProvider();
      const broker = createFakeCredentialBroker(appType);
      const stub = await setup(provider, broker);
      await runInDurableObject(stub, instance => {
        setEnv(instance, {
          GITHUB_APP_SLUG: 'review',
          GITHUB_APP_BOT_USER_ID: '123',
          GITHUB_LITE_APP_SLUG: 'review-lite',
          GITHUB_LITE_APP_BOT_USER_ID: '456',
        });
      });
      const input = prepareInput(SESSION, {
        ...credentialsSource(SESSION, {
          repository: { type: 'github', repo: 'acme/widgets', pullRequestNumber: 42 },
        }),
        createdOnPlatform: 'code-review',
      });
      input.spec.permission = { question: 'deny', edit: 'deny', bash: { 'git push': 'deny' } };
      input.spec.runtimeIsolation = 'per-session';
      const { prepareFrame, wrapper } = await prepareWarmRoute(
        stub,
        provider,
        input,
        runtimeContract
      );
      if (prepareFrame?.type !== 'session.prepare') throw new Error('missing prepare frame');
      const expectedTarget = {
        repo: 'acme/widgets',
        pullRequestNumber: 42,
        appType,
        botUserId: appType === 'standard' ? '123' : '456',
      };
      expect(prepareFrame.spec.githubReviewTarget).toEqual(expectedTarget);
      expect(prepareFrame.spec.permission).toEqual({
        ...input.spec.permission,
        schedule_wakeup: 'deny',
        cancel_wakeup: 'deny',
      });
      expect(prepareFrame.spec.runtimeIsolation).toBe(
        runtimeContract === 'legacy' ? 'per-session' : undefined
      );
      await setGrantExpiry(stub, SESSION, Date.now() + TIMERS.credentialGrantReissueBelowMs / 2);
      expect(await stub.deliver({ sessionId: SESSION, messages: [promptPayload('m1')] })).toBe(
        'sent'
      );
      expect(broker.githubIssued()).toBe(2);
      expect((await wrapper.next())?.type).toBe('session.credentials');
      expect((await wrapper.next())?.type).toBe('session.prompt');
      const refreshed = JSON.parse((await readRouteRow(stub, SESSION))?.spec ?? '{}');
      expect(refreshed.githubReviewTarget).toEqual(expectedTarget);
      expect(refreshed.permission).toEqual(input.spec.permission);
    }
  );

  it('projects and preserves the trusted GitLab publication target for a code review', async () => {
    const provider = createFakeProvider();
    const stub = await setup(provider, createScmBroker());
    const input = prepareInput(SESSION, {
      ...credentialsSource(SESSION, {
        repository: { type: 'gitlab', url: SCM_REPOSITORIES.gitlab.url, mergeRequestIid: 7 },
      }),
      createdOnPlatform: 'code-review',
    });
    const { prepareFrame } = await prepareWarmRoute(stub, provider, input, 'worktree', {
      reviewPublication: true,
    });
    if (prepareFrame?.type !== 'session.prepare') throw new Error('missing prepare frame');
    const expectedTarget = {
      platform: 'gitlab',
      projectPath: 'acme/widgets',
      mergeRequestIid: 7,
    };
    expect(prepareFrame.spec.reviewPublicationTarget).toEqual(expectedTarget);
    const refreshed = JSON.parse((await readRouteRow(stub, SESSION))?.spec ?? '{}');
    expect(refreshed.reviewPublicationTarget).toEqual(expectedTarget);
  });

  it('carries the trusted Bitbucket review target in the released environment', async () => {
    const provider = createFakeProvider();
    const stub = await setup(provider, createScmBroker());
    const reviewTarget = {
      pullRequestId: 7,
      expectedHeadSha: 'a'.repeat(40),
    };
    const input = prepareInput(
      SESSION,
      {
        ...credentialsSource(SESSION, {
          repository: { ...SCM_REPOSITORIES.bitbucket, reviewTarget },
        }),
        createdOnPlatform: 'code-review',
      },
      routeSpec(SESSION)
    );
    const { prepareFrame } = await prepareWarmRoute(stub, provider, input, 'worktree');
    if (prepareFrame?.type !== 'session.prepare') throw new Error('missing prepare frame');
    expect(JSON.parse(prepareFrame.spec.env?.KILO_BITBUCKET_REVIEW_TARGET ?? 'null')).toEqual(
      reviewTarget
    );
    // The wrapper reads the released environment, so no frame-only target field is added.
    expect(prepareFrame.spec).not.toHaveProperty('reviewPublicationTarget');
  });

  it('omits the publication target from a pre-deploy wrapper but keeps it stored', async () => {
    const provider = createFakeProvider();
    const stub = await setup(provider, createScmBroker());
    const input = prepareInput(SESSION, {
      ...credentialsSource(SESSION, {
        repository: { type: 'gitlab', url: SCM_REPOSITORIES.gitlab.url, mergeRequestIid: 7 },
      }),
      createdOnPlatform: 'code-review',
    });
    const { prepareFrame } = await prepareWarmRoute(stub, provider, input);
    if (prepareFrame?.type !== 'session.prepare') throw new Error('missing prepare frame');
    expect(prepareFrame.spec).not.toHaveProperty('reviewPublicationTarget');
    // The stored route always retains the trusted target; only the wire projection
    // is capability-gated, so an absent capability never fails the route.
    const stored = JSON.parse((await readRouteRow(stub, SESSION))?.spec ?? '{}');
    expect(stored.reviewPublicationTarget).toEqual({
      platform: 'gitlab',
      projectPath: 'acme/widgets',
      mergeRequestIid: 7,
    });
  });

  it.each([
    { frame: 'session.prepare', capable: true },
    { frame: 'session.prepare', capable: false },
    { frame: 'session.attach', capable: true },
    { frame: 'session.attach', capable: false },
  ] as const)(
    'gates the review base on $frame independently of expected-head support (capable: $capable)',
    async ({ frame, capable }) => {
      const provider = createFakeProvider();
      const stub = await setup(provider, createScmBroker());
      const input = prepareInput(
        SESSION,
        {
          ...credentialsSource(SESSION, {
            repository: { type: 'github', repo: 'acme/widgets', pullRequestNumber: 12 },
          }),
          createdOnPlatform: 'code-review',
        },
        { ...routeSpec(SESSION), branch: 'refs/pull/12/head', reviewBaseBranch: 'release/2.x' }
      );
      const { prepareFrame } = await prepareWarmRoute(stub, provider, input, 'worktree', {
        workspaceConfiguration: frame === 'session.attach',
        reviewExpectedHead: true,
        reviewBaseBranch: capable,
      });
      if (prepareFrame?.type !== frame) throw new Error(`missing ${frame} frame`);
      if (capable) expect(prepareFrame.spec.reviewBaseBranch).toBe('release/2.x');
      else expect(prepareFrame.spec).not.toHaveProperty('reviewBaseBranch');
      const stored = JSON.parse((await readRouteRow(stub, SESSION))?.spec ?? '{}');
      expect(stored.reviewBaseBranch).toBe('release/2.x');
    }
  );

  it('sends the expected review head commit to a capable wrapper and keeps it stored', async () => {
    const provider = createFakeProvider();
    const stub = await setup(provider, createScmBroker());
    const expectedHeadSha = '0123456789abcdef0123456789abcdef01234567';
    const input = prepareInput(
      SESSION,
      {
        ...credentialsSource(SESSION, {
          repository: { type: 'github', repo: 'acme/widgets', pullRequestNumber: 12 },
        }),
        createdOnPlatform: 'code-review',
      },
      { ...routeSpec(SESSION), branch: 'refs/pull/12/head', expectedHeadSha }
    );
    const { prepareFrame } = await prepareWarmRoute(stub, provider, input, 'worktree', {
      reviewExpectedHead: true,
    });
    if (prepareFrame?.type !== 'session.prepare') throw new Error('missing prepare frame');
    expect(prepareFrame.spec.expectedHeadSha).toBe(expectedHeadSha);
    const stored = JSON.parse((await readRouteRow(stub, SESSION))?.spec ?? '{}');
    expect(stored.expectedHeadSha).toBe(expectedHeadSha);
  });

  it('omits the expected review head commit from a pre-deploy wrapper but keeps it stored', async () => {
    const provider = createFakeProvider();
    const stub = await setup(provider, createScmBroker());
    const expectedHeadSha = '0123456789abcdef0123456789abcdef01234567';
    const input = prepareInput(
      SESSION,
      {
        ...credentialsSource(SESSION, {
          repository: { type: 'github', repo: 'acme/widgets', pullRequestNumber: 12 },
        }),
        createdOnPlatform: 'code-review',
      },
      { ...routeSpec(SESSION), branch: 'refs/pull/12/head', expectedHeadSha }
    );
    const { prepareFrame } = await prepareWarmRoute(stub, provider, input);
    if (prepareFrame?.type !== 'session.prepare') throw new Error('missing prepare frame');
    expect(prepareFrame.spec).not.toHaveProperty('expectedHeadSha');
    const stored = JSON.parse((await readRouteRow(stub, SESSION))?.spec ?? '{}');
    expect(stored.expectedHeadSha).toBe(expectedHeadSha);
  });

  it.each([
    ['capable', true],
    ['pre-deploy', false],
  ] as const)(
    'projects the expected review head commit on session.attach only for a %s wrapper',
    async (_label, capable) => {
      const provider = createFakeProvider();
      const stub = await setup(provider, createScmBroker());
      const expectedHeadSha = '0123456789abcdef0123456789abcdef01234567';
      const input = prepareInput(
        SESSION,
        {
          ...credentialsSource(SESSION, {
            repository: { type: 'github', repo: 'acme/widgets', pullRequestNumber: 12 },
          }),
          createdOnPlatform: 'code-review',
        },
        { ...routeSpec(SESSION), branch: 'refs/pull/12/head', expectedHeadSha }
      );
      const { prepareFrame } = await prepareWarmRoute(stub, provider, input, 'worktree', {
        workspaceConfiguration: true,
        ...(capable ? { reviewExpectedHead: true } : {}),
      });
      if (prepareFrame?.type !== 'session.attach') throw new Error('missing attach frame');
      if (capable) {
        expect(prepareFrame.spec.expectedHeadSha).toBe(expectedHeadSha);
      } else {
        expect(prepareFrame.spec).not.toHaveProperty('expectedHeadSha');
      }
      const stored = JSON.parse((await readRouteRow(stub, SESSION))?.spec ?? '{}');
      expect(stored.expectedHeadSha).toBe(expectedHeadSha);
    }
  );

  it('sends the publication target on an attach to a capable wrapper', async () => {
    const provider = createFakeProvider();
    const stub = await setup(provider, createScmBroker());
    const input = prepareInput(SESSION, {
      ...credentialsSource(SESSION, {
        repository: { type: 'gitlab', url: SCM_REPOSITORIES.gitlab.url, mergeRequestIid: 7 },
      }),
      createdOnPlatform: 'code-review',
    });
    const { prepareFrame } = await prepareWarmRoute(stub, provider, input, 'worktree', {
      workspaceConfiguration: true,
      reviewPublication: true,
    });
    if (prepareFrame?.type !== 'session.attach') throw new Error('missing attach frame');
    expect(prepareFrame.spec.reviewPublicationTarget).toEqual({
      platform: 'gitlab',
      projectPath: 'acme/widgets',
      mergeRequestIid: 7,
    });
  });

  it('re-issues below one hour with fresh tokens and sends session.credentials before prompts', async () => {
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    const stub = await setup(provider, broker);
    const { wrapper } = await prepareWarmRoute(stub, provider);

    const first = JSON.parse((await readRouteRow(stub, SESSION))?.grant ?? '{}') as {
      kilo: { alias: string };
    };
    const firstAlias = first.kilo.alias;

    await setGrantExpiry(stub, SESSION, Date.now() + TIMERS.credentialGrantReissueBelowMs / 2);

    const result = await stub.deliver({ sessionId: SESSION, messages: [promptPayload('m1')] });
    expect(result).toBe('sent');

    const credentialsFrame = await wrapper.next();
    expect(credentialsFrame?.type).toBe('session.credentials');
    const promptFrame = await wrapper.next();
    expect(promptFrame?.type).toBe('session.prompt');

    const refreshed = JSON.parse((await readRouteRow(stub, SESSION))?.grant ?? '{}') as {
      kilo: { alias: string };
      expiresAt: number;
    };
    expect(refreshed.kilo.alias === firstAlias).toBe(true);
    expect(broker.githubIssued()).toBe(2);
    expect(refreshed.expiresAt - Date.now()).toBeGreaterThan(TIMERS.credentialGrantReissueBelowMs);
    if (credentialsFrame?.type !== 'session.credentials') throw new Error('missing frame');
    expect(credentialsFrame.kilo.token).toBe(refreshed.kilo.alias);
    expect(credentialsFrame.sessionId).toBe(SESSION);
  });

  it('renews a due grant from the alarm without a message and keeps the sandbox-visible values', async () => {
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    const stub = await setup(provider, broker);
    const { wrapper } = await prepareWarmRoute(stub, provider);
    const before = JSON.parse((await readRouteRow(stub, SESSION))?.grant ?? '{}') as {
      kilo: { alias: string; runtimeProxy?: unknown };
    };
    const issuedBefore = broker.githubIssued();
    await setGrantExpiry(stub, SESSION, Date.now() + TIMERS.credentialGrantReissueBelowMs / 2);

    // A long execution sends no message, so only the alarm can renew the lease.
    await runInDurableObject(stub, instance => instance.alarm());

    const frame = await wrapper.next();
    if (frame?.type !== 'session.credentials') throw new Error('expected session.credentials');
    const renewed = JSON.parse((await readRouteRow(stub, SESSION))?.grant ?? '{}') as {
      kilo: { alias: string; runtimeProxy?: unknown };
      expiresAt: number;
    };
    expect(renewed.kilo.alias === before.kilo.alias).toBe(true);
    expect(
      JSON.stringify(renewed.kilo.runtimeProxy) === JSON.stringify(before.kilo.runtimeProxy)
    ).toBe(true);
    expect(frame.kilo.token === renewed.kilo.alias).toBe(true);
    expect(renewed.expiresAt - Date.now()).toBeGreaterThan(TIMERS.credentialGrantReissueBelowMs);
    expect(broker.githubIssued()).toBe(issuedBefore + 1);
    expect(await wrapper.next(50)).toBeNull();
    expect(await stub.status({ sessionId: SESSION })).toMatchObject({ view: { state: 'ready' } });

    // The renewed grant is outside the window, so the next alarm does nothing.
    await runInDurableObject(stub, instance => instance.alarm());
    expect(broker.githubIssued()).toBe(issuedBefore + 1);
  });

  it('replaces scoped MCP credentials on normal warm credential renewal without persisting them', async () => {
    const provider = createFakeProvider();
    const stub = await setup(provider);
    const mcpGrant = {
      url: 'https://mcp.kiloapps.io/mcp',
      token: 'renewed-parent-mcp-scope',
      expiresAt: Math.floor(Date.now() / 1000) + 24 * 3600,
    };
    await runInDurableObject(stub, instance => {
      instance.cloudAgentMcpGrantFor = async () => mcpGrant;
    });
    const { wrapper } = await prepareWarmRoute(stub, provider);
    await setGrantExpiry(stub, SESSION, Date.now() + TIMERS.credentialGrantReissueBelowMs / 2);
    expect(await stub.deliver({ sessionId: SESSION, messages: [promptPayload('m1')] })).toBe(
      'sent'
    );
    const frame = await wrapper.next();
    expect(frame).toMatchObject({ type: 'session.credentials', cloudAgentMcp: mcpGrant });
    expect((await wrapper.next())?.type).toBe('session.prompt');
    expect(JSON.stringify(await readRouteRow(stub, SESSION))).not.toContain(mcpGrant.token);
  });

  it('checks for an MCP credential before prompts of a non-interactive workspace', async () => {
    const provider = createFakeProvider();
    const stub = await setup(provider);
    const issueMcpGrant = vi.fn(async () => undefined);
    await runInDurableObject(stub, instance => {
      instance.cloudAgentMcpGrantFor = issueMcpGrant;
    });
    const { wrapper } = await prepareWarmRoute(stub, provider);
    const atPrepare = issueMcpGrant.mock.calls.length;
    expect(await stub.deliver({ sessionId: SESSION, messages: [promptPayload('m1')] })).toBe(
      'sent'
    );
    expect((await wrapper.next())?.type).toBe('session.prompt');
    expect(issueMcpGrant).toHaveBeenCalledTimes(atPrepare + 1);
  });
});
