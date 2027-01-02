import {
  activeSessionSchema,
  autocommitCompletedDataSchema,
  canonicalCloudAgentSessionIdSchema,
  cloudAgentEventSchema,
  cloudAgentSessionIdSchema,
  cloudMessagePartSchema,
  cloudSessionMessagesPageInputSchema,
  cloudSessionMessagesPageSchema,
  storedCloudAgentSessionIdSchema,
  cloudSessionMessagesPageWireSchema,
  cloudSessionMetadataSchema,
  cloudWorktreeChangesReadyDataSchema,
  cloudWorkspaceArtifactsChangedDataSchema,
  isStreamError,
  isValidCloudAgentEvent,
  parseCustomerBillingFailure,
  permissionAskedDataSchema,
  remoteCommandCatalogV1Schema,
  sessionEventPayloadSchema,
  sessionEventV2RowSchema,
  sessionStatusDataSchema,
  sessionStatusUpdatedPayloadSchema,
} from './schemas';
import { stubUserMessage } from './test-helpers';
import type {
  AssociatedPrData,
  CloudSessionSnapshotPage,
  FetchedSessionData,
  QueuedMessageSnapshot,
} from './types';

describe('permissionAskedDataSchema', () => {
  const request = { id: 'per_1', permission: 'bash', patterns: ['ls'], metadata: {}, always: [] };

  it('accepts a request that carries a large script and diff', () => {
    const large = {
      ...request,
      patterns: ['x'.repeat(200_000)],
      metadata: { diff: 'x'.repeat(2_000_000) },
    };
    expect(permissionAskedDataSchema.safeParse(large).success).toBe(true);
  });

  it.each([
    ['permission name', { permission: 'x'.repeat(1_025) }],
    ['pattern count', { patterns: Array.from({ length: 1_025 }, () => 'x') }],
    ['pattern length', { patterns: ['x'.repeat(256 * 1024 + 1)] }],
    ['always count', { always: Array.from({ length: 1_025 }, () => 'x') }],
    ['metadata size', { metadata: { diff: 'x'.repeat(4 * 1024 * 1024) } }],
  ])('rejects a request over the %s limit', (_name, override) => {
    expect(permissionAskedDataSchema.safeParse({ ...request, ...override }).success).toBe(false);
  });
});

describe('Cloud Agent session id schemas', () => {
  const canonicalId = 'workspace_12345678-1234-4234-9234-123456789abc';
  const legacyId = 'agent_00000000-0000-4000-8000-000000000001';

  it('keeps the public cloudAgentSessionIdSchema permissive for legacy ids', () => {
    expect(cloudAgentSessionIdSchema.safeParse(canonicalId).success).toBe(true);
    expect(cloudAgentSessionIdSchema.safeParse(legacyId).success).toBe(true);
    expect(cloudAgentSessionIdSchema.safeParse('').success).toBe(false);
    expect(cloudAgentSessionIdSchema.safeParse(null).success).toBe(false);
  });

  it('exposes the canonical contract under a distinct schema', () => {
    expect(canonicalCloudAgentSessionIdSchema.safeParse(canonicalId).success).toBe(true);
    expect(canonicalCloudAgentSessionIdSchema.safeParse(legacyId).success).toBe(false);
  });

  it('reads canonical and legacy stored ids but rejects empty values', () => {
    expect(storedCloudAgentSessionIdSchema.parse(canonicalId)).toBe(canonicalId);
    expect(storedCloudAgentSessionIdSchema.parse(legacyId)).toBe(legacyId);
    expect(storedCloudAgentSessionIdSchema.safeParse('').success).toBe(false);
    expect(storedCloudAgentSessionIdSchema.safeParse(undefined).success).toBe(false);
  });

  it('requires canonical session ids on the messages page input', () => {
    expect(cloudSessionMessagesPageInputSchema.safeParse({ sessionId: canonicalId }).success).toBe(
      true
    );
    expect(cloudSessionMessagesPageInputSchema.safeParse({ sessionId: legacyId }).success).toBe(
      false
    );
  });
});

describe('cloudSessionMetadataSchema', () => {
  it('preserves safe environment, PR, spend, and origin metadata without exposing unprojected fields', () => {
    const associatedPr = {
      url: 'https://github.com/Kilo-Org/cloud/pull/42',
      number: 42,
      state: 'open',
      title: 'Preserve metadata',
      headSha: 'a'.repeat(40),
      lastSyncedAt: '2026-10-19T21:00:00.000Z',
      platform: 'github',
      reviewDecision: 'approved',
      reviewDecisionPending: false,
    };
    const metadata = {
      sessionId: 'workspace_12345678-1234-4234-9234-123456789abc',
      environmentId: '12345678-1234-4234-9234-123456789abc',
      associatedPr,
      totalCostMicrodollars: 350_000,
      createdOnPlatform: 'extension',
      profileId: 'profile-1',
    };
    expect(cloudSessionMetadataSchema.parse({ ...metadata, unprojected: 'discarded' })).toEqual(
      metadata
    );
  });

  it('normalizes legacy pull request state and review decision values', () => {
    const parsed = cloudSessionMetadataSchema.parse({
      sessionId: 'workspace_root',
      associatedPr: {
        url: 'https://github.com/Kilo-Org/cloud/pull/42',
        number: 42,
        state: 'reopened',
        title: null,
        headSha: null,
        lastSyncedAt: '2026-10-19T21:00:00.000Z',
        reviewDecision: 'unexpected',
        reviewDecisionPending: false,
        platform: 'github',
      },
    });
    expect(parsed.associatedPr).toMatchObject({ state: 'closed', reviewDecision: null });
  });

  it('preserves the pending-link unknown pull request state', () => {
    const parsed = cloudSessionMetadataSchema.parse({
      sessionId: 'workspace_root',
      associatedPr: {
        url: 'https://github.com/Kilo-Org/cloud/pull/42',
        number: 42,
        state: 'unknown',
        title: null,
        headSha: null,
        lastSyncedAt: '2026-10-19T21:00:00.000Z',
        reviewDecision: null,
        reviewDecisionPending: true,
        platform: 'github',
      },
    });
    expect(parsed.associatedPr?.state).toBe('unknown');
  });

  it.each([-1, Infinity, NaN, '42'])('rejects invalid total spend %p', totalCostMicrodollars => {
    expect(
      cloudSessionMetadataSchema.safeParse({ sessionId: 'workspace_root', totalCostMicrodollars })
        .success
    ).toBe(false);
  });

  it.each([{}, { platform: undefined }, { platform: 'github' }])(
    'accepts optional PR platform %p',
    platform => {
      const associatedPr = {
        url: 'https://github.com/Kilo-Org/cloud/pull/42',
        number: 42,
        state: 'open',
        title: null,
        headSha: null,
        lastSyncedAt: '2026-10-19T21:00:00.000Z',
        reviewDecision: null,
        reviewDecisionPending: false,
        ...platform,
      };
      const metadata = cloudSessionMetadataSchema.parse({
        sessionId: 'workspace_root',
        associatedPr,
      });
      const parsedPr: AssociatedPrData | null | undefined = metadata.associatedPr;
      expect(parsedPr).toEqual(associatedPr);
    }
  );

  it.each([
    {},
    { model: undefined, variant: undefined },
    { model: 'kilo/auto', variant: 'high' },
    { mode: 'subagent', hidden: true, disable: false },
  ])('accepts optional runtime agent overrides %p', overrides => {
    const runtimeAgents = [{ slug: 'custom', name: 'Custom', ...overrides }];
    const metadata = cloudSessionMetadataSchema.parse({
      sessionId: 'workspace_root',
      runtimeAgents,
    });
    const parsedAgents: FetchedSessionData['runtimeAgents'] = metadata.runtimeAgents;
    expect(parsedAgents).toEqual(runtimeAgents);
  });
});

describe('cloudSessionMessagesPageSchema', () => {
  const sessionId = 'ses_12345678901234567890123456';
  const page = {
    kind: 'success',
    info: {
      id: sessionId,
      title: 'DO session',
      metadata: { 'kilo.goal': { text: 'Ship', status: 'active' } },
    },
    messages: [],
    nextCursor: null,
    omittedItemCount: 0,
    updateCursor: 9,
  };

  it('preserves the mutation cursor and projects native session metadata', () => {
    expect(cloudSessionMessagesPageSchema.parse(page)).toMatchObject({
      info: { id: sessionId, title: 'DO session', goal: { text: 'Ship', status: 'active' } },
      updateCursor: 9,
    });
    expect(cloudSessionMessagesPageSchema.parse(null)).toBeNull();
  });

  it('preserves the all-messages native cost independently of the bounded page', () => {
    const parsed = cloudSessionMessagesPageSchema.parse({
      ...page,
      messages: [],
      nextCursor: 'older',
      totalCostMicrodollars: 350_000,
    });
    expect(parsed?.messages).toEqual([]);
    expect(parsed?.totalCostMicrodollars).toBe(350_000);
  });

  it.each([{}, { totalCostMicrodollars: undefined }, { totalCostMicrodollars: null }])(
    'accepts an unavailable native cost %p',
    cost => {
      const parsed: CloudSessionSnapshotPage | null = cloudSessionMessagesPageSchema.parse({
        ...page,
        ...cost,
      });
      expect(parsed?.totalCostMicrodollars).toBe(cost.totalCostMicrodollars);
    }
  );

  it.each([
    [
      'The message was interrupted',
      { name: 'UnknownError', data: { message: 'The message was interrupted' } },
    ],
    [
      JSON.stringify({ name: 'MessageAbortedError', data: { message: 'Interrupted' } }),
      { name: 'MessageAbortedError', data: { message: 'Interrupted' } },
    ],
  ])('preserves string-encoded native assistant errors in DO snapshots', (error, expected) => {
    const info = {
      id: 'msg_001',
      sessionID: sessionId,
      role: 'assistant',
      parentID: 'msg_user',
      time: { created: 1, completed: 2 },
      modelID: 'fake-deterministic',
      providerID: 'kilo',
      mode: 'code',
      agent: 'code',
      path: { cwd: '/workspace/app', root: '/workspace/app' },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      error,
    };
    const parsed = cloudSessionMessagesPageSchema.parse({
      ...page,
      messages: [{ info, parts: [] }],
    });
    expect(parsed?.omittedItemCount).toBe(0);
    expect(parsed?.messages[0]?.info).toMatchObject({ error: expected });
  });

  it('keeps an assistant message whose error is ContentFilterError or an unlisted name', () => {
    const infoFor = (error: unknown) => ({
      id: 'msg_001',
      sessionID: sessionId,
      role: 'assistant',
      parentID: 'msg_user',
      time: { created: 1, completed: 2 },
      modelID: 'fake-deterministic',
      providerID: 'kilo',
      mode: 'code',
      agent: 'code',
      path: { cwd: '/workspace/app', root: '/workspace/app' },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      error,
    });
    const cases = [
      [
        { name: 'ContentFilterError', data: { message: 'blocked by policy' } },
        { name: 'ContentFilterError', data: { message: 'blocked by policy' } },
      ],
      [
        { name: 'FutureQuotaError', data: { message: 'quota hit' } },
        {
          name: 'UnknownError',
          data: { message: 'quota hit', originalName: 'FutureQuotaError' },
        },
      ],
      [
        { name: 'FutureQuotaError', data: null },
        {
          name: 'UnknownError',
          data: { message: 'FutureQuotaError', originalName: 'FutureQuotaError' },
        },
      ],
      [
        JSON.stringify({ name: 'FutureQuotaError', data: { message: 'quota' } }),
        {
          name: 'UnknownError',
          data: { message: 'quota', originalName: 'FutureQuotaError' },
        },
      ],
    ] as const;
    for (const [error, expected] of cases) {
      const parsed = cloudSessionMessagesPageSchema.parse({
        ...page,
        messages: [{ info: infoFor(error), parts: [] }],
      });
      expect(parsed?.omittedItemCount).toBe(0);
      expect(parsed?.messages[0]?.info).toMatchObject({ error: expected });
    }
  });

  it.each(['text', 'reasoning', 'patch'])(
    'normalizes a known incomplete native %s part instead of omitting it',
    type => {
      const info = stubUserMessage({ id: 'msg_001', sessionID: sessionId });
      const part = {
        id: 'prt_001',
        sessionID: sessionId,
        messageID: info.id,
        type,
        ...(type === 'reasoning' ? { time: { start: 1 } } : {}),
        ...(type === 'patch' ? { hash: 'patch-hash' } : {}),
      };
      const parsed = cloudSessionMessagesPageSchema.parse({
        ...page,
        messages: [{ info, parts: [part] }],
      });
      expect(parsed?.messages[0]?.parts).toEqual([
        { ...part, ...(type === 'patch' ? { files: [] } : { text: '' }) },
      ]);
      expect(parsed?.omittedItemCount).toBe(0);
    }
  );

  it.each([-1, 0.5, Number.MAX_SAFE_INTEGER + 1, '9', null, undefined])(
    'rejects invalid snapshot mutation cursor %p',
    updateCursor => {
      expect(cloudSessionMessagesPageSchema.safeParse({ ...page, updateCursor }).success).toBe(
        false
      );
    }
  );

  it('keeps the preparation attempts and queued turns of a first v1 page', () => {
    const attempt = {
      id: 'attempt-1',
      triggerMessageId: 'msg-queued',
      status: 'failed' as const,
      startedAt: 100,
      completedAt: 120,
      safeError: 'Workspace setup failed',
      revision: 3,
      steps: [
        {
          id: 'phase:workspace_setup',
          key: 'workspace_setup',
          kind: 'phase' as const,
          label: 'workspace setup',
          status: 'failed' as const,
          startedAt: 100,
          completedAt: 120,
          revision: 3,
          latestDetail: 'Preparing environment',
          outputTail: 'last line',
          outputTruncated: true,
          exitCode: 1,
        },
      ],
    };
    const queued = {
      messageId: 'msg-queued',
      content: 'Fix the build',
      timestamp: 100,
      delivery: 'queued' as const,
      terminalFailure: {
        messageId: 'msg-queued',
        status: 'failed',
        delivery: 'queued' as const,
        accepted: false,
        error: 'Workspace setup failed',
        reason: 'workspace_setup_failed',
        timestamp: 120,
      },
    };

    const parsed = cloudSessionMessagesPageSchema.parse({
      ...page,
      preparationAttempts: [attempt],
      queuedMessages: [queued],
    });

    expect(parsed?.preparationAttempts).toEqual([attempt]);
    expect(parsed?.queuedMessages).toEqual([queued]);
  });

  it('preserves every shared terminal-failure field on a queued turn', () => {
    const terminalFailure = {
      messageId: 'msg-queued',
      executionId: 'exec-1',
      status: 'failed',
      delivery: 'queued' as const,
      accepted: false,
      completionSource: 'wrapper_failure',
      reason: 'workspace_setup_failed',
      attempts: 3,
      error: 'Workspace setup failed',
      failure: {
        stage: 'workspace_setup',
        code: 'workspace_setup_failed',
        attempts: 3,
        message: 'Workspace setup failed',
      },
      billingFailure: {
        code: 'INSUFFICIENT_CREDITS',
        payer: { type: 'org', id: 'org-1' },
        retryable: true,
        remainingMicrodollars: 4_000_000,
        minimumRequiredMicrodollars: 5_000_000,
      },
      timestamp: 120,
    };
    const queued = {
      messageId: 'msg-queued',
      content: 'Fix the build',
      timestamp: 100,
      terminalFailure,
    };

    const parsed = cloudSessionMessagesPageSchema.parse({ ...page, queuedMessages: [queued] });
    const queuedMessages: readonly QueuedMessageSnapshot[] | undefined = parsed?.queuedMessages;

    expect(queuedMessages).toEqual([queued]);
  });

  it('drops malformed optional scalars on a queued terminal failure instead of failing the page', () => {
    const queued = {
      messageId: 'msg-queued',
      content: 'Fix the build',
      timestamp: 100,
      terminalFailure: {
        messageId: 'msg-queued',
        executionId: 42,
        completionSource: null,
        attempts: 'three',
        reason: 'workspace_setup_failed',
        timestamp: 120,
      },
    };

    const parsed = cloudSessionMessagesPageSchema.parse({ ...page, queuedMessages: [queued] });

    expect(parsed?.queuedMessages).toEqual([
      {
        messageId: 'msg-queued',
        content: 'Fix the build',
        timestamp: 100,
        terminalFailure: {
          messageId: 'msg-queued',
          reason: 'workspace_setup_failed',
          timestamp: 120,
        },
      },
    ]);
  });

  it('states the v1 page version explicitly instead of keeping the wire source', () => {
    const parsed = cloudSessionMessagesPageSchema.parse({
      ...page,
      source: { version: 'v1' },
    });

    // Both arms of the transform hand consumers one shape: the version is a
    // field, and the wire `source` object does not survive the projection.
    expect(parsed?.sourceVersion).toBe('v1');
    expect(parsed && 'source' in parsed).toBe(false);
  });

  it('keeps both row sets on a v2 conversation page', () => {
    const sessionID = 'ses_12345678901234567890123456';
    const attempt = {
      id: 'attempt-1',
      triggerMessageId: 'msg-queued',
      status: 'running' as const,
      startedAt: 100,
      revision: 1,
      steps: [],
    };
    const queued = { messageId: 'msg-queued', content: 'Fix the build', timestamp: 100 };

    const parsed = cloudSessionMessagesPageSchema.parse({
      kind: 'success',
      source: {
        version: 'v2',
        session: {
          id: sessionID,
          location: { directory: '/workspace/app' },
          time: { created: 1, updated: 2 },
        },
      },
      info: { id: sessionID },
      messages: [],
      nextCursor: null,
      omittedItemCount: 0,
      updateCursor: 3,
      totalCostMicrodollars: 0,
      preparationAttempts: [attempt],
      queuedMessages: [queued],
    });

    expect(parsed?.sourceVersion).toBe('v2');
    expect(parsed?.preparationAttempts).toEqual([attempt]);
    expect(parsed?.queuedMessages).toEqual([queued]);
  });

  it('rejects non-object inputs and unknown sources without parsing the page', () => {
    for (const value of [undefined, 'page', 1, true, []]) {
      expect(cloudSessionMessagesPageWireSchema.safeParse(value).success).toBe(false);
      expect(cloudSessionMessagesPageSchema.safeParse(value).success).toBe(false);
    }

    let messagesRead = 0;
    const unknownSource = { ...page, source: { version: 'v3' } };
    Object.defineProperty(unknownSource, 'messages', {
      get() {
        messagesRead++;
        return [];
      },
    });
    expect(cloudSessionMessagesPageSchema.safeParse(unknownSource).success).toBe(false);
    expect(messagesRead).toBe(0);

    for (const source of [null, 'v2', [], {}, { version: 'v2' }]) {
      expect(cloudSessionMessagesPageSchema.safeParse({ ...page, source }).success).toBe(false);
    }
  });

  it('dispatches v2 pages without probing v1 row fields or re-parsing the page', () => {
    let v1RowFieldReads = 0;
    const row: Record<string, unknown> = {
      message: { id: 'msg_1', type: 'user', time: { created: 1 }, text: 'hi' },
    };
    Object.defineProperty(row, 'info', {
      get() {
        v1RowFieldReads++;
        return undefined;
      },
    });
    Object.defineProperty(row, 'parts', {
      get() {
        v1RowFieldReads++;
        return [];
      },
    });
    const rows = [row];
    let messageRowReads = 0;
    const messages = new Proxy(rows, {
      get(target, property, receiver) {
        if (typeof property === 'string' && /^\d+$/.test(property)) messageRowReads++;
        return Reflect.get(target, property, receiver);
      },
    });
    const encode = jest.spyOn(TextEncoder.prototype, 'encode');
    try {
      const parsed = cloudSessionMessagesPageSchema.parse({
        kind: 'success',
        source: {
          version: 'v2',
          session: {
            id: sessionId,
            location: { directory: '/workspace/app' },
            time: { created: 1, updated: 2 },
          },
        },
        info: { id: sessionId },
        messages,
        nextCursor: null,
        omittedItemCount: 0,
        updateCursor: 1,
        totalCostMicrodollars: 0,
        preparationAttempts: [
          {
            id: 'attempt-1',
            triggerMessageId: 'msg_1',
            status: 'running',
            startedAt: 1,
            revision: 1,
            steps: [
              {
                id: 'step-1',
                key: 'workspace_setup',
                kind: 'phase',
                label: 'Workspace setup',
                status: 'running',
                startedAt: 1,
                revision: 1,
                outputTail: 'tail',
              },
            ],
          },
        ],
      });
      expect(parsed?.sourceVersion).toBe('v2');
      expect(v1RowFieldReads).toBe(0);
      expect(messageRowReads).toBe(rows.length);
      expect(encode).toHaveBeenCalledTimes(1);
    } finally {
      encode.mockRestore();
    }
  });

  it('dispatches v1 pages without probing v2 row fields or re-parsing the page', () => {
    let v2RowFieldReads = 0;
    const row: Record<string, unknown> = {
      info: stubUserMessage({ id: 'msg_1', sessionID: sessionId }),
      parts: [],
    };
    Object.defineProperty(row, 'message', {
      get() {
        v2RowFieldReads++;
        return undefined;
      },
    });
    Object.defineProperty(row, 'parentID', {
      get() {
        v2RowFieldReads++;
        return undefined;
      },
    });
    const rows = [row];
    let messageRowReads = 0;
    const messages = new Proxy(rows, {
      get(target, property, receiver) {
        if (typeof property === 'string' && /^\d+$/.test(property)) messageRowReads++;
        return Reflect.get(target, property, receiver);
      },
    });
    const encode = jest.spyOn(TextEncoder.prototype, 'encode');
    try {
      const parsed = cloudSessionMessagesPageSchema.parse({
        kind: 'success',
        info: { id: sessionId },
        messages,
        nextCursor: null,
        omittedItemCount: 0,
        updateCursor: 1,
        totalCostMicrodollars: 0,
        preparationAttempts: [
          {
            id: 'attempt-1',
            triggerMessageId: 'msg_1',
            status: 'running',
            startedAt: 1,
            revision: 1,
            steps: [
              {
                id: 'step-1',
                key: 'workspace_setup',
                kind: 'phase',
                label: 'Workspace setup',
                status: 'running',
                startedAt: 1,
                revision: 1,
                outputTail: 'tail',
              },
            ],
          },
        ],
      });
      expect(parsed?.sourceVersion).toBe('v1');
      expect(v2RowFieldReads).toBe(0);
      expect(messageRowReads).toBe(rows.length);
      expect(encode).toHaveBeenCalledTimes(1);
    } finally {
      encode.mockRestore();
    }
  });

  it('adapts known slim native fields and accounts for malformed or cross-session rows', () => {
    const info = stubUserMessage({ id: 'msg_001', sessionID: sessionId });
    const part = {
      id: 'prt_001',
      sessionID: sessionId,
      messageID: info.id,
      type: 'tool',
      tool: 'shell',
      callID: 'call_001',
      state: {
        status: 'completed',
        input: {},
        output: 'done',
        title: 'shell',
        time: { start: 1, end: 2 },
      },
    };
    const parsed = cloudSessionMessagesPageSchema.parse({
      ...page,
      omittedItemCount: 2,
      messages: [
        {
          info: { ...info, summary: { title: 'Summary' } },
          parts: [
            part,
            { ...part, id: 'prt_bad', messageID: 'wrong-message' },
            { type: 'unknown' },
          ],
        },
        { info: { ...info, sessionID: 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa' }, parts: [] },
      ],
    });
    expect(parsed?.messages).toHaveLength(1);
    expect(parsed?.messages[0]?.info).toMatchObject({ summary: { title: 'Summary', diffs: [] } });
    expect(parsed?.messages[0]?.parts).toEqual([
      { ...part, state: { ...part.state, metadata: {} } },
    ]);
    expect(parsed?.omittedItemCount).toBe(5);
  });

  it.each([-1, 0.5, Number.MAX_SAFE_INTEGER + 1, '1'])(
    'rejects invalid event mutation cursor %p',
    cursor => {
      expect(
        cloudAgentEventSchema.safeParse({
          eventId: 1,
          cursor,
          sessionId: 'workspace_a',
          streamEventType: 'connected',
          timestamp: 'now',
          data: {},
        }).success
      ).toBe(false);
    }
  );
});

function omitKey(record: Record<string, unknown>, key: string): Record<string, unknown> {
  const { [key]: _omitted, ...rest } = record;
  return rest;
}

describe('cloudWorktreeChangesReadyDataSchema', () => {
  it.each([1, 42, Number.MAX_SAFE_INTEGER])('accepts positive safe revision %p', revision => {
    expect(cloudWorktreeChangesReadyDataSchema.parse({ revision })).toEqual({ revision });
  });

  it.each([
    NaN,
    Infinity,
    -Infinity,
    Number.MAX_SAFE_INTEGER + 1,
    0,
    -1,
    1.5,
    '1',
    true,
    null,
    undefined,
    {},
    [],
  ])('rejects invalid revision %p', revision => {
    expect(cloudWorktreeChangesReadyDataSchema.safeParse({ revision }).success).toBe(false);
  });

  it.each([null, undefined, [], {}, { revision: 1, extra: true }])(
    'rejects invalid payload %p',
    data => {
      expect(cloudWorktreeChangesReadyDataSchema.safeParse(data).success).toBe(false);
    }
  );

  it('keeps envelope event names open and accepts events without executionId', () => {
    const envelope = {
      eventId: 1,
      sessionId: 'agent-1',
      streamEventType: 'cloud.worktree.changes.ready',
      timestamp: '2026-09-02T00:00:00.000Z',
      data: { revision: 1 },
    };
    expect(cloudAgentEventSchema.parse(envelope)).toEqual(envelope);
    expect(
      cloudAgentEventSchema.safeParse({
        ...envelope,
        streamEventType: 'future.event',
      }).success
    ).toBe(true);
  });
});

describe('cloudWorkspaceArtifactsChangedDataSchema', () => {
  it.each([1, 42, Number.MAX_SAFE_INTEGER])('accepts positive safe revision %p', revision => {
    expect(cloudWorkspaceArtifactsChangedDataSchema.parse({ revision })).toEqual({ revision });
  });

  it.each([0, -1, 1.5, '1', null, undefined, {}, { revision: 1, extra: true }])(
    'rejects invalid payload %p',
    data => {
      expect(cloudWorkspaceArtifactsChangedDataSchema.safeParse(data).success).toBe(false);
    }
  );
});

describe('isValidCloudAgentEvent', () => {
  const envelope = {
    eventId: 7,
    sessionId: 'agent-1',
    streamEventType: 'message.part.updated',
    timestamp: '2026-10-22T00:00:00.000Z',
    data: { type: 'message.part.updated' },
  };

  it.each([
    ['without executionId', envelope],
    ['with a string executionId', { ...envelope, executionId: 'exec-1' }],
    ['with a null executionId', { ...envelope, executionId: null }],
    ['with an unknown stream event type', { ...envelope, streamEventType: 'future.event' }],
    ['with an extra field', { ...envelope, extra: true }],
  ])('accepts a frame %s', (_case, frame) => {
    expect(isValidCloudAgentEvent(frame)).toBe(true);
  });

  it.each([
    ['a frame without data', omitKey(envelope, 'data')],
    ['a frame without eventId', omitKey(envelope, 'eventId')],
    ['a frame without sessionId', omitKey(envelope, 'sessionId')],
    ['a frame without streamEventType', omitKey(envelope, 'streamEventType')],
    ['a frame without timestamp', omitKey(envelope, 'timestamp')],
    ['a numeric executionId', { ...envelope, executionId: 42 }],
    ['a numeric timestamp', { ...envelope, timestamp: 1 }],
    ['an array', [envelope]],
    ['null', null],
    ['a stream error', { type: 'error', code: 'WS_AUTH_ERROR', message: 'bad' }],
  ])('rejects %s', (_case, frame) => {
    expect(isValidCloudAgentEvent(frame)).toBe(false);
  });
});

describe('isStreamError', () => {
  it.each([
    'WS_PROTOCOL_ERROR',
    'WS_AUTH_ERROR',
    'WS_SESSION_NOT_FOUND',
    'WS_EXECUTION_NOT_FOUND',
    'WS_DUPLICATE_CONNECTION',
    'WS_INTERNAL_ERROR',
  ])('accepts the %s code', code => {
    expect(isStreamError({ type: 'error', code, message: 'bad' })).toBe(true);
  });

  it.each([
    ['an unknown code', { type: 'error', code: 'INVALID', message: 'bad' }],
    ['a missing message', { type: 'error', code: 'WS_AUTH_ERROR' }],
    ['a cloud agent event', { eventId: 1, data: {} }],
    ['null', null],
  ])('rejects %s', (_case, frame) => {
    expect(isStreamError(frame)).toBe(false);
  });
});

describe('parseCustomerBillingFailure', () => {
  const failure = {
    code: 'COMPUTE_STOPPING',
    payer: { type: 'org', id: 'org-1' },
    retryable: true,
  } as const;
  it.each([
    { data: { billingFailure: failure } },
    { shape: { data: { billingFailure: failure } } },
  ])('parses an explicit billing failure from either tRPC location', error =>
    expect(parseCustomerBillingFailure(error)).toEqual(failure)
  );
  it.each([
    { data: { billingFailure: { ...failure, payer: { type: 'org' } } } },
    { data: { billingFailure: { ...failure, remainingMicrodollars: -1 } } },
    { data: { code: 'PAYMENT_REQUIRED', httpStatus: 402 } },
  ])('omits malformed or legacy generic errors', error =>
    expect(parseCustomerBillingFailure(error)).toBeNull()
  );

  it('preserves zero-valued customer billing balances from the Worker', () => {
    expect(
      parseCustomerBillingFailure({
        data: {
          billingFailure: {
            ...failure,
            remainingMicrodollars: 0,
            minimumRequiredMicrodollars: 0,
          },
        },
      })
    ).toMatchObject({ remainingMicrodollars: 0, minimumRequiredMicrodollars: 0 });
  });
});

describe('session worktree event schemas', () => {
  it('parses workspace updates without a session ID', () => {
    const event = {
      type: 'workspace.updated',
      data: { worktreeId: 'worktree_11111111-1111-4111-8111-111111111111' },
    };
    expect(sessionEventPayloadSchema.parse(event)).toEqual(event);
    expect(sessionEventPayloadSchema.safeParse({ ...event, data: {} }).success).toBe(false);
  });

  it.each([undefined, null, 'worktree_11111111-1111-4111-8111-111111111111'])(
    'preserves deletion worktree ID %s with legacy compatibility',
    worktreeId => {
      const data = {
        source: 'v2',
        sessionId: 'ses_12345678901234567890123456',
        parentSessionId: null,
        organizationId: null,
        gitUrl: null,
        gitBranch: null,
        createdOnPlatform: 'web',
        deletedAt: '2026-01-01T00:00:02.000Z',
        ...(worktreeId === undefined ? {} : { worktreeId }),
      };
      expect(sessionEventPayloadSchema.parse({ type: 'session.deleted', data })).toEqual({
        type: 'session.deleted',
        data,
      });
    }
  );

  const session = {
    source: 'v2' as const,
    sessionId: 'ses_12345678901234567890123456',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:01.000Z',
    title: 'Test',
    createdOnPlatform: 'cloud-agent-web',
    organizationId: null,
    gitUrl: null,
    gitBranch: null,
    parentSessionId: null,
    status: 'idle' as const,
    statusUpdatedAt: null,
  };

  it.each([null, undefined])('accepts legacy worktree ID %s', worktreeId => {
    const parsed = sessionEventV2RowSchema.parse({
      ...session,
      ...(worktreeId === undefined ? {} : { worktreeId }),
    });

    expect(parsed.worktreeId).toBe(worktreeId);
  });

  it.each(['session.created', 'session.updated'] as const)(
    'retains worktree IDs in %s payloads',
    type => {
      const worktreeId = 'worktree_11111111-1111-4111-8111-111111111111';
      const event = sessionEventPayloadSchema.parse({
        type,
        data: {
          source: 'v2',
          session: { ...session, worktreeId },
          changedAt: session.updatedAt,
        },
      });

      expect(event.data).toHaveProperty('session.worktreeId', worktreeId);
    }
  );
});

describe('scheduled session status', () => {
  const scheduledAt = '2026-09-24T09:00:00.000Z';

  it('parses a scheduled session.status payload with its wake time', () => {
    const parsed = sessionStatusDataSchema.parse({
      sessionID: 'ses_12345678901234567890123456',
      status: { type: 'scheduled', scheduledAt },
    });

    expect(parsed.status).toEqual({ type: 'scheduled', scheduledAt });
  });

  it('reads an explicit null wake time as absent instead of failing the parse', () => {
    const parsed = sessionStatusDataSchema.parse({
      sessionID: 'ses_12345678901234567890123456',
      status: { type: 'scheduled', scheduledAt: null },
    });

    expect(parsed.status).toEqual({ type: 'scheduled' });
    if (parsed.status.type !== 'scheduled') {
      throw new Error('expected the scheduled status');
    }
    expect(parsed.status.scheduledAt).toBeUndefined();
  });

  it('carries the wake time through the v2 row and both status-updated payload shapes', () => {
    const row = {
      source: 'v2' as const,
      sessionId: 'ses_12345678901234567890123456',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:01.000Z',
      title: 'Test',
      createdOnPlatform: 'cloud-agent-web',
      organizationId: null,
      gitUrl: null,
      gitBranch: null,
      parentSessionId: null,
      status: 'scheduled',
      statusUpdatedAt: null,
      scheduledAt,
    };

    expect(sessionEventV2RowSchema.parse(row).scheduledAt).toBe(scheduledAt);

    const fullRow = sessionStatusUpdatedPayloadSchema.parse({
      source: 'v2',
      session: row,
      previousStatus: 'idle',
      status: 'scheduled',
      statusUpdatedAt: null,
      scheduledAt,
      changedAt: row.updatedAt,
    });
    expect(fullRow.scheduledAt).toBe(scheduledAt);

    const lightweight = sessionStatusUpdatedPayloadSchema.parse({
      source: 'v2',
      sessionId: row.sessionId,
      previousStatus: 'idle',
      status: 'scheduled',
      statusUpdatedAt: null,
      scheduledAt,
      changedAt: row.updatedAt,
    });
    expect(lightweight.scheduledAt).toBe(scheduledAt);
  });

  it('parses an unknown status string and preserves it verbatim', () => {
    const unknownStatus = 'hibernating';
    const parsed = sessionEventV2RowSchema.parse({
      source: 'v2',
      sessionId: 'ses_12345678901234567890123456',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:01.000Z',
      title: 'Test',
      createdOnPlatform: 'cloud-agent-web',
      organizationId: null,
      gitUrl: null,
      gitBranch: null,
      parentSessionId: null,
      status: unknownStatus,
      statusUpdatedAt: null,
    });

    expect(parsed.status).toBe(unknownStatus);
    expect(parsed.status).not.toBe('idle');
  });
});

describe('activeSessionSchema capabilities', () => {
  it('parses a session whose `capabilities` is absent', () => {
    const parsed = activeSessionSchema.parse({
      id: 'ses_remote_a',
      status: 'idle',
      title: 'Test',
      connectionId: 'conn-1',
    });
    expect(parsed.capabilities).toBeUndefined();
  });

  it('parses a session whose `capabilities.attachments` is false', () => {
    const parsed = activeSessionSchema.parse({
      id: 'ses_remote_b',
      status: 'idle',
      title: 'Test',
      connectionId: 'conn-1',
      capabilities: { attachments: false },
    });
    expect(parsed.capabilities).toEqual({ attachments: false });
  });

  it('parses a session whose `capabilities.attachments` is true', () => {
    const parsed = activeSessionSchema.parse({
      id: 'ses_remote_c',
      status: 'idle',
      title: 'Test',
      connectionId: 'conn-1',
      capabilities: { attachments: true },
    });
    expect(parsed.capabilities).toEqual({ attachments: true });
  });

  it('parses a session whose `capabilities` is an empty object (no attachments key)', () => {
    const parsed = activeSessionSchema.parse({
      id: 'ses_remote_d',
      status: 'idle',
      title: 'Test',
      connectionId: 'conn-1',
      capabilities: {},
    });
    expect(parsed.capabilities).toEqual({});
  });

  it('rejects a session whose `capabilities.attachments` is not a boolean', () => {
    const result = activeSessionSchema.safeParse({
      id: 'ses_remote_e',
      status: 'idle',
      title: 'Test',
      connectionId: 'conn-1',
      capabilities: { attachments: 'yes' },
    });
    expect(result.success).toBe(false);
  });
});

describe('activeSessionSchema scheduledAt', () => {
  it('exposes the wake time for a scheduled session', () => {
    const parsed = activeSessionSchema.parse({
      id: 'ses_remote_scheduled',
      status: 'scheduled',
      title: 'Test',
      scheduledAt: '2026-09-24T09:00:00.000Z',
    });

    expect(parsed.scheduledAt).toBe('2026-09-24T09:00:00.000Z');
  });

  it('leaves the wake time absent when the CLI reports none', () => {
    const parsed = activeSessionSchema.parse({
      id: 'ses_remote_scheduled',
      status: 'scheduled',
      title: 'Test',
    });

    expect(parsed.scheduledAt).toBeUndefined();
  });

  it('reads an explicit null wake time as absent', () => {
    const parsed = activeSessionSchema.parse({
      id: 'ses_remote_scheduled',
      status: 'scheduled',
      title: 'Test',
      scheduledAt: null,
    });

    expect(parsed.scheduledAt).toBeUndefined();
  });
});

describe('autocommitCompletedDataSchema commit fields', () => {
  const record = {
    messageId: 'msg-1',
    success: true,
    commitHash: 'a'.repeat(40),
    commitMessage: 'feat: add feature',
    userMessageId: 'user-msg-1',
    committedAt: '2026-09-01T12:00:00+02:00',
    pushStatus: 'pushed',
    commitMessageTruncated: true,
  };

  it('keeps every field of a storable commit record', () => {
    expect(autocommitCompletedDataSchema.parse(record)).toEqual(record);
  });

  it.each([
    ['commitHash', 'abc123'],
    ['commitHash', 'A'.repeat(40)],
    ['commitMessage', 'x'.repeat(16 * 1024 + 1)],
    ['userMessageId', ''],
    ['userMessageId', 'x'.repeat(257)],
    ['committedAt', '2026-09-01'],
    ['pushStatus', 'pushing'],
    ['commitMessageTruncated', false],
  ])('drops an unstorable %s instead of failing the completion', (field, value) => {
    const parsed = autocommitCompletedDataSchema.parse({ ...record, [field]: value });

    expect((parsed as unknown as Record<string, unknown>)[field]).toBeUndefined();
    expect(parsed.success).toBe(true);
    expect(parsed.messageId).toBe('msg-1');
  });

  it.each([{ messageId: '' }, { messageId: 'x'.repeat(257) }, { messageId: undefined }])(
    'rejects a completion whose message id cannot name a message: %p',
    overrides => {
      expect(autocommitCompletedDataSchema.safeParse({ ...record, ...overrides }).success).toBe(
        false
      );
    }
  );
});

describe('live session status values', () => {
  const sessionID = 'ses_12345678901234567890123456';

  it.each(['question', 'permission'] as const)('keeps the documented %s status', type => {
    expect(sessionStatusDataSchema.parse({ sessionID, status: { type } }).status).toEqual({ type });
  });

  it('keeps a status type this SDK does not know yet together with its payload', () => {
    const status = { type: 'offline', requestID: 'que_123', message: 'Kilo is offline' };

    expect(sessionStatusDataSchema.parse({ sessionID, status }).status).toEqual(status);
  });

  it.each([{ type: 'retry' }, { type: 'retry', attempt: 1, message: 'Rate limited' }, {}, 'busy'])(
    'still rejects a status that is not a readable status object: %p',
    status => {
      expect(sessionStatusDataSchema.safeParse({ sessionID, status }).success).toBe(false);
    }
  );
});

describe('cloudMessagePartSchema part repairs', () => {
  function part(overrides: Record<string, unknown>): Record<string, unknown> {
    return { id: 'prt_1', sessionID: 'ses_1', messageID: 'msg_1', ...overrides };
  }

  it.each([undefined, null, 42])('repairs text and reasoning text %p to ""', text => {
    const textPart = text === undefined ? part({ type: 'text' }) : part({ type: 'text', text });
    const reasoningPart =
      text === undefined
        ? part({ type: 'reasoning', time: { start: 1, end: 2 } })
        : part({ type: 'reasoning', text, time: { start: 1, end: 2 } });

    expect(cloudMessagePartSchema.parse(textPart)).toMatchObject({ text: '' });
    expect(cloudMessagePartSchema.parse(reasoningPart)).toMatchObject({ text: '' });
  });

  it('leaves valid whitespace-only text and passthrough fields untouched', () => {
    const input = part({ type: 'text', text: '   ', custom: 'keep' });

    expect(cloudMessagePartSchema.parse(input)).toMatchObject({
      text: '   ',
      custom: 'keep',
    });
  });

  it.each([undefined, null, 'nope'])('repairs patch files %p to []', files => {
    const patchPart =
      files === undefined
        ? part({ type: 'patch', hash: 'abc' })
        : part({ type: 'patch', hash: 'abc', files });

    expect(cloudMessagePartSchema.parse(patchPart)).toMatchObject({ files: [] });
  });

  it.each([undefined, null, 'nope', []])('repairs completed tool metadata %p to {}', metadata => {
    const state =
      metadata === undefined
        ? {
            status: 'completed',
            input: {},
            output: 'ok',
            title: 'bash',
            time: { start: 1, end: 2 },
          }
        : {
            status: 'completed',
            input: {},
            output: 'ok',
            title: 'bash',
            metadata,
            time: { start: 1, end: 2 },
          };
    const toolPart = part({
      type: 'tool',
      callID: 'call_1',
      tool: 'bash',
      state,
    });

    expect(cloudMessagePartSchema.parse(toolPart)).toMatchObject({
      state: { metadata: {} },
    });
  });
});

describe('remoteCommandCatalogV1Schema runtime-sourced commands', () => {
  it('keeps a skill-sourced command beside an MCP-sourced one', () => {
    const parsed = remoteCommandCatalogV1Schema.parse({
      protocolVersion: 1,
      commands: [
        {
          name: 'mcp-docs',
          description: 'Search the docs MCP server',
          source: 'mcp',
          hints: [],
        },
        {
          name: 'release-notes',
          description: 'Write release notes from a skill',
          source: 'skill',
          hints: [],
        },
      ],
    });

    expect(parsed.commands).toEqual([
      {
        name: 'mcp-docs',
        description: 'Search the docs MCP server',
        source: 'mcp',
        hints: [],
      },
      {
        name: 'release-notes',
        description: 'Write release notes from a skill',
        source: 'skill',
        hints: [],
      },
    ]);
  });
});
