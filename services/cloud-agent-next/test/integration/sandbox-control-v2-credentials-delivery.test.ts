import { describe, expect, it } from 'vitest';
import {
  CONTROL_DIAGNOSTIC_STRING_CHARSET,
  CONTROL_DIAGNOSTIC_STRING_MAX_LENGTH,
  GITHUB_INTEGRATION_ID,
  OUTBOUND_CONTAINER_ID,
  SESSION,
  SESSION_NEXT,
  TIMERS,
  USER_SECRET,
  WORKTREE_CREDENTIAL_CONTAINMENT,
  allocationTable,
  captureRouteFailed,
  createFakeCredentialBroker,
  createFakeProvider,
  createGrantBroker,
  createGrantDiagnostic,
  credentialsSource,
  drizzle,
  eq,
  failedAttemptId,
  fakeOutboundContainerId,
  installGrantBroker,
  patchGrant,
  prepareInput,
  prepareWarmRoute,
  promptPayload,
  readRouteRow,
  registerSandboxControlV2CredentialsCleanup,
  routeSpec,
  runInDurableObject,
  setEnv,
  setGrantExpiry,
  setup,
  waitFor,
} from './helpers/sandbox-control-v2-credentials-test-support.js';
import type {
  ControlPlanePrepareInput,
  FakeProvider,
  SandboxControlV2,
} from './helpers/sandbox-control-v2-credentials-test-support.js';

registerSandboxControlV2CredentialsCleanup();

describe('SandboxControlV2 cold grant rejection diagnostics', () => {
  it('bounds the real route_failed diagnostic payload from its producer', async () => {
    const provider = createFakeProvider();
    const broker = createGrantBroker();
    // An arbitrary broker reason the allowlist cannot name; it must collapse to
    // `unknown` and never reach the emitted event.
    const sentinelReason = 'sentinel_reason_not_in_any_allowlist';
    // A synthetic marker the broker returns alongside its decision. Production
    // reads only `success`/`reason`, so the raw response must not be echoed.
    const brokerSecretMarker = 'broker_payload_secret_marker_8675309';
    let brokerCalls = 0;
    broker.service.issueGitHubSessionCapability = async () => {
      brokerCalls += 1;
      return { success: false, reason: sentinelReason, secret: brokerSecretMarker };
    };
    const stub = await setup(provider, createFakeCredentialBroker(), {});
    await installGrantBroker(stub, broker.service);
    // A synthetic user secret genuinely carried through the credential source.
    const source = credentialsSource(SESSION, { userId: USER_SECRET });
    const containmentOff = {
      provider: 'cloudflare-containers' as const,
      containment: { kilocode: false, github: false },
    };
    // Past the 128-char production string cap and still all allowed-charset
    // characters, so only the length cap can bound it.
    const oversizedSessionId = `workspace_${'a'.repeat(CONTROL_DIAGNOSTIC_STRING_MAX_LENGTH + 64)}`;
    expect(oversizedSessionId.length).toBeGreaterThan(CONTROL_DIAGNOSTIC_STRING_MAX_LENGTH);

    const capture = captureRouteFailed();
    let brokerEvent: Record<string, unknown> | undefined;
    let oversizedEvent: Record<string, unknown> | undefined;
    try {
      // (1) Normal identity: the real Sandbox DO reaches the SCM broker through
      // the grant owner and the broker rejects.
      const brokerView = await stub.prepare({
        ...prepareInput(SESSION, source),
        sandboxSelection: containmentOff,
      });
      expect(brokerView).toEqual({
        state: 'failed',
        attemptId: expect.any(String),
        reason: 'workspace_setup_failed',
      });
      const brokerEvents = capture.forAttempt(failedAttemptId(brokerView));
      expect(brokerEvents).toHaveLength(1);
      brokerEvent = brokerEvents[0];

      // (2) Oversized session id: the real member validation rejects before any
      // broker call, and the producer redacts the too-long value.
      const oversizedView = await stub.prepare({
        ...prepareInput(SESSION, source, {
          ...routeSpec(SESSION),
          sessionId: oversizedSessionId,
        }),
        sandboxSelection: containmentOff,
      });
      expect(oversizedView).toEqual({
        state: 'failed',
        attemptId: expect.any(String),
        reason: 'workspace_setup_failed',
      });
      const oversizedEvents = capture.forAttempt(failedAttemptId(oversizedView));
      expect(oversizedEvents).toHaveLength(1);
      oversizedEvent = oversizedEvents[0];
    } finally {
      capture.restore();
    }
    if (brokerEvent === undefined || oversizedEvent === undefined) {
      throw new Error('missing captured route_failed events');
    }

    // (1) The closed twelve-key owner payload: four failRoute keys, the six
    // pickable grant fields, and the two fixed logger keys. Nothing else.
    expect(Object.keys(brokerEvent).sort()).toEqual(
      [
        'sessionId',
        'attemptId',
        'reason',
        'stage',
        'grantPhase',
        'grantFailureReason',
        'provider',
        'containment',
        'repositoryKind',
        'tokenClass',
        'logTag',
        'diagnosticEvent',
      ].sort()
    );
    expect(brokerEvent).toMatchObject({
      diagnosticEvent: 'route_failed',
      logTag: 'sandbox_control',
      reason: 'workspace_setup_failed',
      stage: 'credential_grant_failed',
      grantPhase: 'broker_issuance',
      grantFailureReason: 'unknown',
      provider: 'cloudflare-containers',
      containment: 'enabled',
      repositoryKind: 'github',
      tokenClass: 'runtime_authorized',
    });
    // The route failure is unchanged: failed state with no armed deadline.
    const brokerRow = await readRouteRow(stub, SESSION);
    expect(brokerRow?.state).toBe('failed');
    expect(brokerRow?.attempt_deadline_at).toBe(0);

    // (2) Ten keys: the earlier member rejection has no repository/token facts,
    // and the oversized session id is redacted by the cap, never truncated.
    expect(Object.keys(oversizedEvent).sort()).toEqual(
      [
        'sessionId',
        'attemptId',
        'reason',
        'stage',
        'grantPhase',
        'grantFailureReason',
        'provider',
        'containment',
        'logTag',
        'diagnosticEvent',
      ].sort()
    );
    expect(oversizedEvent).toMatchObject({
      diagnosticEvent: 'route_failed',
      logTag: 'sandbox_control',
      reason: 'workspace_setup_failed',
      stage: 'credential_grant_failed',
      grantPhase: 'validation',
      grantFailureReason: 'invalid_member',
      provider: 'cloudflare-containers',
      containment: 'enabled',
      sessionId: 'redacted',
    });
    expect(JSON.stringify(oversizedEvent)).not.toContain(oversizedSessionId);
    const oversizedRow = await readRouteRow(stub, oversizedSessionId);
    expect(oversizedRow?.state).toBe('failed');
    expect(oversizedRow?.attempt_deadline_at).toBe(0);
    // Only the first prepare reached the broker; validation stops the second.
    expect(brokerCalls).toBe(1);

    // No supplied marker reaches either payload: the collapsed broker reason, the
    // raw broker response's secret property, and the synthetic user secret
    // carried through the credential source.
    for (const marker of [sentinelReason, brokerSecretMarker, USER_SECRET]) {
      expect(JSON.stringify(brokerEvent)).not.toContain(marker);
      expect(JSON.stringify(oversizedEvent)).not.toContain(marker);
    }

    // Per-field cap and charset over the actual captured values: every emitted
    // string is bounded by the production cap and inside the allowed charset.
    for (const event of [brokerEvent, oversizedEvent]) {
      for (const [key, value] of Object.entries(event)) {
        expect(typeof value).toBe('string');
        expect(String(value).length, key).toBeLessThanOrEqual(CONTROL_DIAGNOSTIC_STRING_MAX_LENGTH);
        expect(CONTROL_DIAGNOSTIC_STRING_CHARSET.test(String(value)), key).toBe(true);
      }
    }

    // A conservative byte ceiling derived from the actual captured keys and the
    // producer's rules: every variable string value is capped at
    // CONTROL_DIAGNOSTIC_STRING_MAX_LENGTH, and only `logTag`/`diagnosticEvent`
    // carry the two fixed producer values. It bounds this route_failed payload,
    // not the surrounding logger envelope (inherited tags/ids are unbounded).
    const fixedValueLengths: Record<string, number> = {
      logTag: 'sandbox_control'.length,
      diagnosticEvent: 'route_failed'.length,
    };
    const ceilingFor = (event: Record<string, unknown>): number => {
      const keys = Object.keys(event);
      const fieldBytes = keys.reduce(
        (total, key) =>
          total + key.length + (fixedValueLengths[key] ?? CONTROL_DIAGNOSTIC_STRING_MAX_LENGTH) + 5,
        0
      );
      return fieldBytes + (keys.length - 1) + 2;
    };
    const actualBytes = (event: Record<string, unknown>): number =>
      new TextEncoder().encode(JSON.stringify(event)).length;

    // Locally derived fixed-literal ceiling per captured key set: each value is
    // capped at CONTROL_DIAGNOSTIC_STRING_MAX_LENGTH except the two fixed producer
    // values, so the twelve-key owner payload bounds at 1501 bytes and the
    // ten-key validation payload at 1209.
    expect(ceilingFor(brokerEvent)).toBe(1501);
    expect(ceilingFor(oversizedEvent)).toBe(1209);
    // Measured UTF-8 bytes of the captured payloads. `attemptId` is a fixed-length
    // UUID and every other value is pinned above, so these are deterministic.
    expect(actualBytes(brokerEvent)).toBe(422);
    expect(actualBytes(oversizedEvent)).toBe(326);
    expect(actualBytes(brokerEvent)).toBeLessThan(ceilingFor(brokerEvent));
    expect(actualBytes(brokerEvent)).toBeLessThanOrEqual(2048);
    expect(actualBytes(oversizedEvent)).toBeLessThan(ceilingFor(oversizedEvent));
    expect(actualBytes(oversizedEvent)).toBeLessThanOrEqual(2048);
  });

  it('seals facts and the decision once the timeout flag is set', () => {
    // Late writes, from a brokered promise that lost the race, must not change
    // the snapshot, and each snapshot is detached from the live context.
    const sealed = createGrantDiagnostic();
    sealed.fact({ provider: 'cloudflare', containment: 'enabled' });
    sealed.markTimeout();
    sealed.fact({ provider: 'aws-ec2', repositoryKind: 'gitlab', tokenClass: 'legacy' });
    sealed.record({ grantPhase: 'validation', grantFailureReason: 'invalid_token' });
    const snapshot = sealed.snapshot();
    expect(snapshot).toEqual({
      grantPhase: 'timeout',
      grantFailureReason: 'issuance_timeout',
      provider: 'cloudflare',
      containment: 'enabled',
    });
    snapshot.repositoryKind = 'bitbucket';
    expect(sealed.snapshot()).toEqual({
      grantPhase: 'timeout',
      grantFailureReason: 'issuance_timeout',
      provider: 'cloudflare',
      containment: 'enabled',
    });

    // A recorded decision before the flag still yields the timeout phase.
    const decided = createGrantDiagnostic();
    decided.fact({ tokenClass: 'legacy' });
    decided.record({ grantPhase: 'broker_issuance', grantFailureReason: 'invalid_targets' });
    decided.markTimeout();
    decided.record({ grantPhase: 'validation', grantFailureReason: 'invalid_token' });
    expect(decided.snapshot()).toEqual({
      grantPhase: 'timeout',
      grantFailureReason: 'issuance_timeout',
      tokenClass: 'legacy',
    });
  });

  it('rejects an explicit native GitHub token without calling the broker', async () => {
    const provider = createFakeProvider();
    const broker = createGrantBroker();
    const authCalls: Record<string, unknown>[] = [];
    broker.service.getCloudAgentAuthForRepo = async params => {
      authCalls.push(params);
      return { success: false, reason: 'unexpected' };
    };
    const stub = await setup(provider, createFakeCredentialBroker(), {});
    await installGrantBroker(stub, broker.service);
    const explicitToken = 'ghp_explicit_native_token_value';
    const source = credentialsSource(SESSION, {
      repository: { type: 'github', repo: 'acme/widgets', token: explicitToken },
    });

    const view = await stub.prepare({
      ...prepareInput(SESSION, source),
      sandboxSelection: {
        provider: 'cloudflare-containers',
        containment: { kilocode: false, github: false },
      },
    });
    expect(view).toMatchObject({ state: 'failed', reason: 'workspace_setup_failed' });
    expect((await readRouteRow(stub, SESSION))?.grant).toBeNull();
    expect(provider.intents).toHaveLength(0);
    expect(authCalls).toHaveLength(0);
    expect(broker.calls).toEqual({ github: 0, gitlab: 0, authorize: 0 });
  });
});

describe('SandboxControlV2 placed sandbox keys', () => {
  const PLACED_ID = `sbx-${'d'.repeat(48)}`;

  function setupPlaced(provider: FakeProvider) {
    return setup(provider, createFakeCredentialBroker(), {}, PLACED_ID);
  }

  function readPin(stub: DurableObjectStub<SandboxControlV2>) {
    return runInDurableObject(stub, async (_instance, state) => {
      const db = drizzle(state.storage, { logger: false });
      const rows = await db
        .select({ pin: allocationTable.provider_pin })
        .from(allocationTable)
        .where(eq(allocationTable.id, 'current'));
      return JSON.parse(rows[0]?.pin ?? 'null') as { sandboxKind?: unknown } | null;
    });
  }

  it('pins the kind and names the outbound container from the logical key', async () => {
    const provider = createFakeProvider();
    const stub = await setupPlaced(provider);

    await stub.prepare({
      ...prepareInput(SESSION),
      sandboxSelection: {
        provider: 'cloudflare-containers',
        sandboxKind: 'isolated',
        containment: WORKTREE_CREDENTIAL_CONTAINMENT,
      },
    });

    const grant = JSON.parse((await readRouteRow(stub, SESSION))?.grant ?? '{}') as {
      outboundContainerId?: string;
    };
    // A placed key names the container directly; it never falls through to a
    // sandbox-id prefix pool.
    expect(grant.outboundContainerId).toBe(fakeOutboundContainerId(PLACED_ID));
    expect((await readPin(stub))?.sandboxKind).toBe('isolated');
  });

  it('keeps the pinned kind when a later prepare names another', async () => {
    const provider = createFakeProvider();
    const stub = await setupPlaced(provider);
    await stub.prepare({
      ...prepareInput(SESSION),
      sandboxSelection: {
        provider: 'cloudflare-containers',
        sandboxKind: 'isolated',
        containment: WORKTREE_CREDENTIAL_CONTAINMENT,
      },
    });
    await waitFor(() => expect(provider.launchEnvs).toHaveLength(1));

    await stub.prepare({
      ...prepareInput(SESSION_NEXT),
      sandboxSelection: {
        provider: 'cloudflare-containers',
        sandboxKind: 'code-review',
        containment: WORKTREE_CREDENTIAL_CONTAINMENT,
      },
    });

    const grant = JSON.parse((await readRouteRow(stub, SESSION_NEXT))?.grant ?? '{}') as {
      outboundContainerId?: string;
    };
    expect(grant.outboundContainerId).toBe(fakeOutboundContainerId(PLACED_ID));
    expect((await readPin(stub))?.sandboxKind).toBe('isolated');
  });

  it('rejects a placed key selection without its kind', async () => {
    const provider = createFakeProvider();
    const stub = await setupPlaced(provider);

    // In-DO call: the rejection is asserted without crossing the RPC boundary.
    await runInDurableObject(stub, instance =>
      expect(
        instance.prepare({
          ...prepareInput(SESSION),
          sandboxSelection: {
            provider: 'cloudflare-containers',
            containment: WORKTREE_CREDENTIAL_CONTAINMENT,
          },
        })
      ).rejects.toThrow('Sandbox selection kind does not match the sandbox key')
    );
    expect(provider.intents).toHaveLength(0);
  });

  it('rejects a kind for a legacy prefixed key', async () => {
    const provider = createFakeProvider();
    const stub = await setup(provider);

    await runInDurableObject(stub, instance =>
      expect(
        instance.prepare({
          ...prepareInput(SESSION),
          sandboxSelection: {
            provider: 'cloudflare-containers',
            sandboxKind: 'isolated',
            containment: WORKTREE_CREDENTIAL_CONTAINMENT,
          },
        })
      ).rejects.toThrow('Sandbox selection kind does not match the sandbox key')
    );
  });
});

describe('SandboxControlV2 environment repository credentials', () => {
  const ENVIRONMENT_ID = '33333333-3333-4333-8333-333333333333';
  const WIDGETS = 'acme/widgets';
  const GADGETS = 'acme/gadgets';
  const LIBRARY = 'Other/Lib';

  function environmentOf(repositories: string[]) {
    return {
      environmentId: ENVIRONMENT_ID,
      owner: { type: 'user' as const, id: 'user_123' },
      configurationRevision: 1,
      repositories: repositories.map(repoFullName => ({
        identity: { platform: 'github' as const, repoFullName },
        repoFullName,
        leaf: repoFullName.slice(repoFullName.indexOf('/') + 1),
        branch: 'kilo/session',
      })),
    };
  }

  /** The prepare input of a V2 session that launches on `acme/widgets`. */
  function environmentInput(repositories: string[]): ControlPlanePrepareInput {
    return {
      ...prepareInput(SESSION),
      environment: environmentOf(repositories),
    } as ControlPlanePrepareInput;
  }

  async function readGrant(stub: DurableObjectStub<SandboxControlV2>) {
    return JSON.parse((await readRouteRow(stub, SESSION))?.grant ?? '{}') as {
      scm: { alias: string; capability: { credential: string; outboundContainerId: string } };
      additionalRepositories?: Array<{
        repository: { type: string; repo: string };
        scm: { alias: string; capability: { credential: string; outboundContainerId: string } };
      }>;
    };
  }

  function redeem(
    stub: DurableObjectStub<SandboxControlV2>,
    alias: string,
    url: string,
    outboundContainerId = OUTBOUND_CONTAINER_ID
  ) {
    return stub.resolveCredential({ credential: alias, outboundContainerId, url, method: 'GET' });
  }

  it('names every member in the grant and holds one alias for the host', async () => {
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    const stub = await setup(provider, broker);
    const { prepareFrame } = await prepareWarmRoute(
      stub,
      provider,
      environmentInput([WIDGETS, GADGETS, LIBRARY])
    );

    const grant = await readGrant(stub);
    expect(grant.additionalRepositories?.map(entry => entry.repository.repo)).toEqual([
      GADGETS,
      LIBRARY,
    ]);
    // One alias for the purpose, and a different capability for each member.
    for (const entry of grant.additionalRepositories ?? []) {
      expect(entry.scm.alias).toBe(grant.scm.alias);
    }
    const capabilities = [
      grant.scm.capability.credential,
      ...(grant.additionalRepositories ?? []).map(entry => entry.scm.capability.credential),
    ];
    expect(new Set(capabilities).size).toBe(3);
    expect([...capabilities].map(c => broker.githubCapabilityRepositories().get(c))).toEqual([
      WIDGETS,
      GADGETS,
      LIBRARY,
    ]);
    // The wrapper receives the alias for the launch host only: the other
    // members share that host, so no second record is needed.
    if (prepareFrame?.type !== 'session.prepare') throw new Error('missing prepare frame');
    expect(prepareFrame.credentials.git?.token).toBe(grant.scm.alias);
    expect(prepareFrame.credentials.gitCredentials).toBeUndefined();
    expect(JSON.stringify(prepareFrame)).not.toContain('kgh2.');
  });

  it('delivers the roots in the frame and grants at the route directory, which is the cwd', async () => {
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    const stub = await setup(provider, broker);
    const input = environmentInput([WIDGETS, GADGETS]);
    const roots = [WIDGETS, GADGETS].map(repoFullName => ({
      directory: `/workspace/${repoFullName.slice(repoFullName.indexOf('/') + 1)}`,
      repoFullName,
      git: { url: `https://github.com/${repoFullName}.git`, platform: 'github' as const },
      branch: 'kilo/session',
      branchMode: 'working' as const,
    }));
    const { prepareFrame } = await prepareWarmRoute(stub, provider, {
      ...input,
      spec: { ...input.spec, directory: '/workspace', roots },
    });

    if (prepareFrame?.type !== 'session.prepare') throw new Error('missing prepare frame');
    expect(prepareFrame.spec.directory).toBe('/workspace');
    expect(prepareFrame.spec.roots).toEqual(roots);
    // A root names a repository and its branch; it holds no credential.
    expect(JSON.stringify(prepareFrame.spec.roots)).not.toMatch(/token|alias/i);
    const row = await readRouteRow(stub, SESSION);
    expect(JSON.parse(row?.grant ?? '{}')).toMatchObject({ directory: '/workspace' });
  });

  it('grants a one-repository V2 route at its repository directory, which is the cwd', async () => {
    const provider = createFakeProvider();
    const stub = await setup(provider, createFakeCredentialBroker());
    const input = environmentInput([WIDGETS]);
    const roots = [
      {
        directory: '/workspace/widgets',
        repoFullName: WIDGETS,
        git: { url: 'https://github.com/acme/widgets.git', platform: 'github' as const },
        branch: 'kilo/session',
        branchMode: 'working' as const,
      },
    ];
    const { prepareFrame } = await prepareWarmRoute(stub, provider, {
      ...input,
      spec: { ...input.spec, directory: '/workspace/widgets', roots },
    });

    if (prepareFrame?.type !== 'session.prepare') throw new Error('missing prepare frame');
    expect(prepareFrame.spec.directory).toBe('/workspace/widgets');
    expect(prepareFrame.spec.roots).toEqual(roots);
    const row = await readRouteRow(stub, SESSION);
    expect(JSON.parse(row?.grant ?? '{}')).toMatchObject({ directory: '/workspace/widgets' });
  });

  it('sends a V1 route a frame with no roots, at its own directory', async () => {
    const provider = createFakeProvider();
    const stub = await setup(provider, createFakeCredentialBroker());
    const { prepareFrame } = await prepareWarmRoute(stub, provider, prepareInput(SESSION));

    if (prepareFrame?.type !== 'session.prepare') throw new Error('missing prepare frame');
    expect('roots' in prepareFrame.spec).toBe(false);
    expect(prepareFrame.spec.directory).toBe(`/workspace/${SESSION}`);
    const row = await readRouteRow(stub, SESSION);
    expect(JSON.parse(row?.grant ?? '{}')).toMatchObject({ directory: `/workspace/${SESSION}` });
  });

  it('delivers a stacked base in the prepare frame', async () => {
    const provider = createFakeProvider();
    const stub = await setup(provider, createFakeCredentialBroker());
    const baseSha = 'a'.repeat(40);
    const { prepareFrame } = await prepareWarmRoute(
      stub,
      provider,
      prepareInput(SESSION, credentialsSource(SESSION), {
        ...routeSpec(SESSION),
        branch: 'kilo/stacked',
        branchMode: 'working',
        baseBranch: 'feature/parent',
        baseSha,
      })
    );

    if (prepareFrame?.type !== 'session.prepare') throw new Error('missing prepare frame');
    expect(prepareFrame.spec).toMatchObject({
      branch: 'kilo/stacked',
      branchMode: 'working',
      baseBranch: 'feature/parent',
      baseSha,
    });
  });

  it('redeems the capability of the member that the request URL names', async () => {
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    const stub = await setup(provider, broker);
    await prepareWarmRoute(stub, provider, environmentInput([WIDGETS, GADGETS, LIBRARY]));
    const { scm } = await readGrant(stub);
    const repositoryOf = async (url: string) => {
      const resolved = await redeem(stub, scm.alias, url);
      return resolved ? broker.githubCapabilityRepositories().get(resolved.credential) : null;
    };

    expect(await repositoryOf('https://github.com/acme/gadgets.git/info/refs')).toBe(GADGETS);
    expect(await repositoryOf('https://github.com/acme/gadgets/git-receive-pack')).toBe(GADGETS);
    // Case and the `.git` suffix do not matter.
    expect(await repositoryOf('https://github.com/OTHER/lib.git/info/refs')).toBe(LIBRARY);
    expect(await repositoryOf('https://api.github.com/repos/Acme/Gadgets/pulls')).toBe(GADGETS);
    // The launch repository, and every request that names no member, use the
    // launch capability.
    expect(await repositoryOf('https://github.com/acme/widgets.git/info/refs')).toBe(WIDGETS);
    expect(await repositoryOf('https://api.github.com/graphql')).toBe(WIDGETS);
    expect(await repositoryOf('https://github.com/acme/unknown.git/info/refs')).toBe(WIDGETS);
    // A name that only starts like a member is not that member.
    expect(await repositoryOf('https://github.com/acme/gadgets-extra.git/info/refs')).toBe(WIDGETS);
    // Selection changes nothing about who may redeem.
    expect(await redeem(stub, scm.alias + 'x', 'https://github.com/acme/gadgets.git/')).toBeNull();
    expect(
      await redeem(stub, scm.alias, 'https://github.com/acme/gadgets.git/', 'other-container')
    ).toBeNull();
    // No redeem issued a new capability: the cached ones served every request.
    expect(broker.githubIssued()).toBe(3);
  });

  it('renews only the member whose capability names another container', async () => {
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    const stub = await setup(provider, broker);
    await prepareWarmRoute(stub, provider, environmentInput([WIDGETS, GADGETS, LIBRARY]));
    const before = await readGrant(stub);
    await patchGrant(stub, SESSION, grant => {
      const entries = grant.additionalRepositories as Array<{
        scm: { capability: Record<string, unknown> };
      }>;
      const [first, ...rest] = entries;
      if (!first) throw new Error('missing additional member');
      return {
        ...grant,
        additionalRepositories: [
          {
            ...first,
            scm: {
              ...first.scm,
              capability: { ...first.scm.capability, outboundContainerId: 'old' },
            },
          },
          ...rest,
        ],
      };
    });

    const resolved = await redeem(stub, before.scm.alias, 'https://github.com/acme/gadgets.git/');
    expect(resolved?.credential).not.toBe(
      before.additionalRepositories?.[0]?.scm.capability.credential
    );
    expect(broker.githubCapabilityRepositories().get(resolved?.credential ?? '')).toBe(GADGETS);
    expect(broker.githubIssued()).toBe(4);

    const after = await readGrant(stub);
    expect(after.additionalRepositories?.[0]?.scm.capability).toMatchObject({
      credential: resolved?.credential,
      outboundContainerId: OUTBOUND_CONTAINER_ID,
    });
    expect(after.scm.capability).toEqual(before.scm.capability);
    expect(after.additionalRepositories?.[1]).toEqual(before.additionalRepositories?.[1]);
  });

  it('re-issues every member under the same alias before the grant expires', async () => {
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    const stub = await setup(provider, broker);
    const { wrapper } = await prepareWarmRoute(
      stub,
      provider,
      environmentInput([WIDGETS, GADGETS, LIBRARY])
    );
    const before = await readGrant(stub);

    await setGrantExpiry(stub, SESSION, Date.now() + TIMERS.credentialGrantReissueBelowMs / 2);
    expect(await stub.deliver({ sessionId: SESSION, messages: [promptPayload('m1')] })).toBe(
      'sent'
    );
    expect((await wrapper.next())?.type).toBe('session.credentials');

    const after = await readGrant(stub);
    expect(after.scm.alias).toBe(before.scm.alias);
    expect(after.additionalRepositories?.map(entry => entry.scm.alias)).toEqual([
      before.scm.alias,
      before.scm.alias,
    ]);
    expect(broker.githubIssued()).toBe(6);
    expect(after.scm.capability.credential).not.toBe(before.scm.capability.credential);
    for (const [index, entry] of (after.additionalRepositories ?? []).entries()) {
      expect(entry.scm.capability.credential).not.toBe(
        before.additionalRepositories?.[index]?.scm.capability.credential
      );
    }
  });

  it('sends one alias for each purpose and one credential for each extra host', async () => {
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    const stub = await setup(provider, broker);
    let gitlabIssued = 0;
    await runInDurableObject(stub, instance => {
      setEnv(instance, {
        GIT_TOKEN_SERVICE: {
          ...broker,
          async issueGitLabSessionCapability() {
            gitlabIssued += 1;
            return {
              success: true,
              capability: `kgl2.${gitlabIssued}`,
              instanceOrigin: 'https://gitlab.com',
              instanceHost: 'gitlab.com',
              projectPath: 'group/sub/project',
              integrationId: 'integration-1',
              authType: 'pat',
              identity: { accountId: '42', accountLogin: 'group-bot' },
              glabIsOAuth2: false,
            };
          },
        },
      });
    });
    const input = {
      ...prepareInput(SESSION),
      environment: {
        ...environmentOf([WIDGETS]),
        repositories: [
          ...environmentOf([WIDGETS]).repositories,
          {
            identity: {
              platform: 'gitlab' as const,
              cloneUrl: 'https://gitlab.com/group/sub/project.git',
            },
            repoFullName: 'group/sub/project',
            leaf: 'project',
            branch: 'kilo/session',
          },
        ],
      },
    } as ControlPlanePrepareInput;
    const { prepareFrame } = await prepareWarmRoute(stub, provider, input);

    const grant = await readGrant(stub);
    const project = grant.additionalRepositories?.[0];
    expect(project?.scm.alias).toMatch(/^kcp1\..*\.gitlab\./);
    expect(project?.scm.alias).not.toBe(grant.scm.alias);
    if (prepareFrame?.type !== 'session.prepare') throw new Error('missing prepare frame');
    // The launch host keeps `git`; the other host gets one credential, with the
    // alias and never a capability.
    expect(prepareFrame.credentials.git?.token).toBe(grant.scm.alias);
    expect(prepareFrame.credentials.gitCredentials).toEqual([
      {
        url: 'https://gitlab.com/group/sub/project.git',
        token: project?.scm.alias,
        platform: 'gitlab',
      },
    ]);
    // Provider CLI tokens carry the launch alias only; the GitLab CLI has none.
    expect(prepareFrame.spec.env?.GH_TOKEN).toBe(grant.scm.alias);
    expect(prepareFrame.spec.env?.GITLAB_TOKEN).toBeUndefined();
    expect(JSON.stringify(prepareFrame)).not.toMatch(/kgh2\.|kgl2\./);

    // Each alias redeems only for its own purpose.
    const gitlab = await redeem(
      stub,
      project?.scm.alias ?? '',
      'https://gitlab.com/api/v4/projects/group%2Fsub%2Fproject/merge_requests'
    );
    expect(gitlab?.credential).toBe('kgl2.1');
    const github = await redeem(
      stub,
      grant.scm.alias,
      'https://github.com/acme/widgets.git/info/refs'
    );
    expect(github?.credential).toBe(grant.scm.capability.credential);
  });

  it('keeps a V1 grant to one repository that serves every request', async () => {
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    const stub = await setup(provider, broker);
    await prepareWarmRoute(stub, provider);
    const grant = await readGrant(stub);
    expect(grant.additionalRepositories).toBeUndefined();

    const resolved = await redeem(stub, grant.scm.alias, 'https://github.com/acme/gadgets.git/');
    expect(resolved?.credential).toBe(grant.scm.capability.credential);
    expect(broker.githubIssued()).toBe(1);
  });

  it('issues a member capability without the launch integration pin', async () => {
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    const stub = await setup(provider, broker);
    const issued: Array<Record<string, unknown>> = [];
    const authorized: Array<Record<string, unknown>> = [];
    await runInDurableObject(stub, instance => {
      setEnv(instance, {
        GIT_TOKEN_SERVICE: {
          ...broker,
          async issueGitHubSessionCapability(params: Record<string, unknown>) {
            issued.push(params);
            return broker.issueGitHubSessionCapability(params);
          },
          async authorizeCloudAgentGitHubRepo(params: Record<string, unknown>) {
            authorized.push(params);
            return { success: true };
          },
        },
      });
    });
    // The launch repository is pinned to one installation; the member may live in another.
    const input = {
      ...environmentInput([WIDGETS, GADGETS]),
      credentials: credentialsSource(SESSION, {
        repository: {
          type: 'github',
          repo: WIDGETS,
          githubIntegrationId: GITHUB_INTEGRATION_ID,
          githubAccessPurpose: 'agent',
        },
      }),
    } as ControlPlanePrepareInput;
    await prepareWarmRoute(stub, provider, input);

    const forRepo = (repo: string) => issued.find(params => params.githubRepo === repo);
    expect(forRepo(WIDGETS)).toMatchObject({
      expectedIntegrationId: GITHUB_INTEGRATION_ID,
      accessPurpose: 'agent',
    });
    expect(forRepo(GADGETS)).toMatchObject({ accessPurpose: 'agent' });
    expect(forRepo(GADGETS)).not.toHaveProperty('expectedIntegrationId');
    // Only the pinned launch repository is authorized against its installation.
    expect(authorized.map(params => params.githubRepo)).toEqual([WIDGETS]);
    expect(
      (await readGrant(stub)).additionalRepositories?.map(entry => entry.repository.repo)
    ).toEqual([GADGETS]);
  });

  it('fails the start with the repository that lost access after preflight', async () => {
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    const issue = broker.issueGitHubSessionCapability.bind(broker);
    broker.issueGitHubSessionCapability = params =>
      params?.githubRepo === GADGETS
        ? (Promise.resolve({
            success: false,
            error: { reason: 'no_installation_found' },
          }) as ReturnType<typeof issue>)
        : issue(params);
    const stub = await setup(provider, broker);
    const capture = captureRouteFailed();
    const view = await stub.prepare(environmentInput([WIDGETS, GADGETS, LIBRARY]));
    const events = capture.forAttempt(failedAttemptId(view));
    capture.restore();

    expect(view).toMatchObject({ state: 'failed', reason: 'repository_access_failed' });
    expect(events[0]).toMatchObject({
      stage: 'member_credential_failed:acme_gadgets',
      grantPhase: 'broker_issuance',
    });
    // The launch capability was issued, but a failed grant persists nothing.
    expect(broker.githubIssued()).toBeGreaterThan(0);
    expect((await readRouteRow(stub, SESSION))?.grant).toBeNull();
    expect(provider.intents).toHaveLength(0);
  });

  it('keeps a member installation-token denial bounded and names the member', async () => {
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    const issue = broker.issueGitHubSessionCapability.bind(broker);
    broker.issueGitHubSessionCapability = params =>
      params?.githubRepo === GADGETS
        ? (Promise.resolve({
            success: false,
            reason: 'github_installation_token_rejected',
          }) as ReturnType<typeof issue>)
        : issue(params);
    const stub = await setup(provider, broker);
    const capture = captureRouteFailed();
    const view = await stub.prepare(environmentInput([WIDGETS, GADGETS, LIBRARY]));
    const events = capture.forAttempt(failedAttemptId(view));
    capture.restore();

    expect(view).toMatchObject({
      state: 'failed',
      reason: 'github_installation_token_rejected',
    });
    expect(events[0]).toMatchObject({
      stage: 'member_credential_failed:acme_gadgets',
      grantPhase: 'broker_issuance',
      grantFailureReason: 'github_installation_token_rejected',
    });
    // A failed grant persists nothing and launches no sandbox.
    expect((await readRouteRow(stub, SESSION))?.grant).toBeNull();
    expect(provider.intents).toHaveLength(0);
  });

  it('names an IP allow-list denial on the launch repository', async () => {
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    const issue = broker.issueGitHubSessionCapability.bind(broker);
    broker.issueGitHubSessionCapability = params =>
      params?.githubRepo === WIDGETS
        ? (Promise.resolve({
            success: false,
            reason: 'github_ip_allow_list',
          }) as ReturnType<typeof issue>)
        : issue(params);
    const stub = await setup(provider, broker);
    const capture = captureRouteFailed();
    const view = await stub.prepare(environmentInput([WIDGETS, GADGETS]));
    const events = capture.forAttempt(failedAttemptId(view));
    capture.restore();

    expect(view).toMatchObject({
      state: 'failed',
      reason: 'github_ip_allow_list',
    });
    expect(events[0]).toMatchObject({
      grantPhase: 'broker_issuance',
      grantFailureReason: 'github_ip_allow_list',
    });
    expect((await readRouteRow(stub, SESSION))?.grant).toBeNull();
    expect(provider.intents).toHaveLength(0);
  });

  it('names an IP allow-list denial for a member repository', async () => {
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    const issue = broker.issueGitHubSessionCapability.bind(broker);
    broker.issueGitHubSessionCapability = params =>
      params?.githubRepo === GADGETS
        ? (Promise.resolve({
            success: false,
            reason: 'github_ip_allow_list',
          }) as ReturnType<typeof issue>)
        : issue(params);
    const stub = await setup(provider, broker);
    const capture = captureRouteFailed();
    const view = await stub.prepare(environmentInput([WIDGETS, GADGETS, LIBRARY]));
    const events = capture.forAttempt(failedAttemptId(view));
    capture.restore();

    expect(view).toMatchObject({
      state: 'failed',
      reason: 'github_ip_allow_list',
    });
    expect(events[0]).toMatchObject({
      stage: 'member_credential_failed:acme_gadgets',
      grantPhase: 'broker_issuance',
      grantFailureReason: 'github_ip_allow_list',
    });
    expect((await readRouteRow(stub, SESSION))?.grant).toBeNull();
    expect(provider.intents).toHaveLength(0);
  });

  it('names the environment-first failing member when a later member rejects first', async () => {
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    const issue = broker.issueGitHubSessionCapability.bind(broker);
    const gadgets = Promise.withResolvers<unknown>();
    const library = Promise.withResolvers<unknown>();
    const issued: string[] = [];
    broker.issueGitHubSessionCapability = params => {
      issued.push(params?.githubRepo ?? '');
      if (params?.githubRepo === GADGETS) return gadgets.promise as ReturnType<typeof issue>;
      if (params?.githubRepo === LIBRARY) return library.promise as ReturnType<typeof issue>;
      return issue(params);
    };
    const stub = await setup(provider, broker);
    const capture = captureRouteFailed();
    const pending = stub.prepare(environmentInput([WIDGETS, GADGETS, LIBRARY]));

    // Both member issuances are in flight; the later environment member answers first.
    await waitFor(() => expect(issued).toEqual(expect.arrayContaining([GADGETS, LIBRARY])));
    library.resolve({ success: false, reason: 'github_installation_token_rejected' });
    gadgets.resolve({ success: false, reason: 'repository_not_installed' });
    const view = await pending;
    const events = capture.forAttempt(failedAttemptId(view));
    capture.restore();

    expect(view).toMatchObject({
      state: 'failed',
      reason: 'repository_access_failed',
    });
    expect(events[0]).toMatchObject({
      stage: 'member_credential_failed:acme_gadgets',
      grantPhase: 'broker_issuance',
      grantFailureReason: 'repository_not_installed',
    });
    expect(events[0]).not.toMatchObject({
      grantFailureReason: 'github_installation_token_rejected',
    });
    expect((await readRouteRow(stub, SESSION))?.grant).toBeNull();
    expect(provider.intents).toHaveLength(0);
  });

  it('fails the start with the GitLab project that the integration cannot reach', async () => {
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    const stub = await setup(provider, broker);
    await runInDurableObject(stub, instance => {
      setEnv(instance, {
        GIT_TOKEN_SERVICE: {
          ...broker,
          async issueGitLabSessionCapability() {
            return { success: false, reason: 'no_integration_found' };
          },
        },
      });
    });
    const input = {
      ...prepareInput(SESSION),
      environment: {
        ...environmentOf([WIDGETS]),
        repositories: [
          ...environmentOf([WIDGETS]).repositories,
          {
            identity: {
              platform: 'gitlab' as const,
              cloneUrl: 'https://gitlab.com/group/sub/project.git',
            },
            repoFullName: 'group/sub/project',
            leaf: 'project',
            branch: 'kilo/session',
          },
        ],
      },
    } as ControlPlanePrepareInput;
    const capture = captureRouteFailed();
    const view = await stub.prepare(input);
    const events = capture.forAttempt(failedAttemptId(view));
    capture.restore();

    expect(view).toMatchObject({ state: 'failed', reason: 'repository_access_failed' });
    expect(events[0]).toMatchObject({
      stage: 'member_credential_failed:group_sub_project',
      grantPhase: 'broker_issuance',
    });
    expect((await readRouteRow(stub, SESSION))?.grant).toBeNull();
  });

  it('keeps the generic failure for a launch repository that cannot be issued', async () => {
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    broker.issueGitHubSessionCapability = () =>
      Promise.reject(new Error('git-token-service unavailable'));
    const stub = await setup(provider, broker);
    const capture = captureRouteFailed();
    const view = await stub.prepare(environmentInput([WIDGETS, GADGETS]));
    const events = capture.forAttempt(failedAttemptId(view));
    capture.restore();

    expect(view).toMatchObject({ state: 'failed', reason: 'workspace_setup_failed' });
    expect(events[0]).toMatchObject({ stage: 'credential_grant_failed' });
  });

  it('starts a contained V2 grant when selection asks to disable containment', async () => {
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    const stub = await setup(provider, broker, {
      WORKER_URL: 'https://api.kilo.ai',
    });
    const view = await stub.prepare({
      ...environmentInput([WIDGETS, GADGETS]),
      sandboxSelection: {
        provider: 'cloudflare-containers' as const,
        containment: { kilocode: false, github: false },
      },
    });

    expect(view).toMatchObject({ state: 'preparing' });
    const grant = JSON.parse((await readRouteRow(stub, SESSION))?.grant ?? '{}') as {
      containmentEnabled?: boolean;
      scm?: { alias?: string };
      additionalRepositories?: unknown[];
    };
    expect(grant.containmentEnabled).toBeUndefined();
    expect(grant.scm?.alias).toEqual(expect.any(String));
    expect(grant.additionalRepositories).toHaveLength(1);
    expect(broker.githubIssued()).toBeGreaterThan(0);
  });
});

describe('automatic git capability', () => {
  it.each([false, true])(
    'carries the default branch fields only to a capable wrapper: %s',
    async autoGit => {
      const provider = createFakeProvider();
      const stub = await setup(provider);
      const input = prepareInput(SESSION, credentialsSource(SESSION), {
        ...routeSpec(SESSION),
        branchMode: 'default',
        requestedBranch: 'main',
      });

      const { prepareFrame } = await prepareWarmRoute(stub, provider, input, 'worktree', {
        autoGit,
      });
      if (prepareFrame?.type !== 'session.prepare') throw new Error('missing prepare frame');
      if (autoGit) {
        expect(prepareFrame.spec).toMatchObject({
          branchMode: 'default',
          requestedBranch: 'main',
        });
      } else {
        expect(prepareFrame.spec).not.toHaveProperty('branchMode');
        expect(prepareFrame.spec).not.toHaveProperty('requestedBranch');
      }
    }
  );

  it.each([false, true])(
    'keeps every explicit root branch and gates only the new root fields: %s',
    async autoGit => {
      const provider = createFakeProvider();
      const broker = createFakeCredentialBroker();
      const stub = await setup(provider, broker);
      const roots = [
        {
          directory: '/workspace/widgets',
          repoFullName: 'acme/widgets',
          git: { url: 'https://github.com/acme/widgets.git', platform: 'github' as const },
          branch: 'kilo/session',
          branchMode: 'working' as const,
          requestedBranch: 'main',
        },
        {
          directory: '/workspace/gadgets',
          repoFullName: 'acme/gadgets',
          git: { url: 'https://github.com/acme/gadgets.git', platform: 'github' as const },
          branch: 'main',
          branchMode: 'default' as const,
        },
      ];
      const input = {
        ...prepareInput(SESSION, credentialsSource(SESSION)),
        spec: { ...routeSpec(SESSION), directory: '/workspace', roots },
        environment: {
          environmentId: '33333333-3333-4333-8333-333333333333',
          owner: { type: 'user' as const, id: 'user_123' },
          configurationRevision: 1,
          repositories: ['acme/widgets', 'acme/gadgets'].map(repoFullName => ({
            identity: { platform: 'github' as const, repoFullName },
            repoFullName,
            leaf: repoFullName.slice(repoFullName.indexOf('/') + 1),
            branch: 'kilo/session',
          })),
        },
      };

      const { prepareFrame } = await prepareWarmRoute(stub, provider, input, 'worktree', {
        autoGit,
      });
      if (prepareFrame?.type !== 'session.prepare') throw new Error('missing prepare frame');
      if (autoGit) {
        expect(prepareFrame.spec.roots).toEqual(roots);
      } else {
        // A root's `branch` is required by every legacy prepare and attach
        // frame; the new mode and admission branch are the only dropped parts.
        expect(prepareFrame.spec.roots).toEqual([
          {
            directory: '/workspace/widgets',
            repoFullName: 'acme/widgets',
            git: { url: 'https://github.com/acme/widgets.git', platform: 'github' },
            branch: 'kilo/session',
            branchMode: 'working',
          },
          {
            directory: '/workspace/gadgets',
            repoFullName: 'acme/gadgets',
            git: { url: 'https://github.com/acme/gadgets.git', platform: 'github' },
            branch: 'main',
          },
        ]);
      }
    }
  );

  it.each([false, true])(
    'keeps auto-commit off for an observed branch on a non-capable wrapper: %s',
    async autoGit => {
      const provider = createFakeProvider();
      const stub = await setup(provider);
      const { wrapper } = await prepareWarmRoute(
        stub,
        provider,
        prepareInput(SESSION, credentialsSource(SESSION), {
          ...routeSpec(SESSION),
          branch: 'main',
          requestedBranch: 'main',
          branchMode: 'observed',
        }),
        'worktree',
        { autoGit }
      );

      expect(
        await stub.deliver({
          sessionId: SESSION,
          messages: [{ ...promptPayload('m1'), finalization: { autoCommit: true } }],
        })
      ).toBe('sent');

      const frame = await wrapper.nextSkipping(['session.credentials']);
      if (frame?.type !== 'session.prompt') throw new Error('missing prompt frame');
      expect(frame.payload.finalization).toEqual(
        autoGit ? { autoCommit: true } : { autoCommit: false }
      );
    }
  );

  it('keeps auto-commit for an explicit requested branch on a non-capable wrapper', async () => {
    const provider = createFakeProvider();
    const stub = await setup(provider);
    const { wrapper } = await prepareWarmRoute(
      stub,
      provider,
      prepareInput(SESSION, credentialsSource(SESSION), {
        ...routeSpec(SESSION),
        branch: 'main',
        requestedBranch: 'main',
      }),
      'worktree',
      { autoGit: false }
    );

    expect(
      await stub.deliver({
        sessionId: SESSION,
        messages: [{ ...promptPayload('m1'), finalization: { autoCommit: true } }],
      })
    ).toBe('sent');

    const frame = await wrapper.nextSkipping(['session.credentials']);
    if (frame?.type !== 'session.prompt') throw new Error('missing prompt frame');
    expect(frame.payload.finalization).toEqual({ autoCommit: true });
  });

  it('keeps auto-commit off when the branch differs from the requested branch without a mode', async () => {
    const provider = createFakeProvider();
    const stub = await setup(provider);
    const { wrapper } = await prepareWarmRoute(
      stub,
      provider,
      prepareInput(SESSION, credentialsSource(SESSION), {
        ...routeSpec(SESSION),
        branch: 'feature/switched',
        requestedBranch: 'main',
      }),
      'worktree',
      { autoGit: false }
    );

    expect(
      await stub.deliver({
        sessionId: SESSION,
        messages: [{ ...promptPayload('m1'), finalization: { autoCommit: true } }],
      })
    ).toBe('sent');

    const frame = await wrapper.nextSkipping(['session.credentials']);
    if (frame?.type !== 'session.prompt') throw new Error('missing prompt frame');
    expect(frame.payload.finalization).toEqual({ autoCommit: false });
  });
});
