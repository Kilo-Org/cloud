/* eslint-disable import/no-nodejs-modules -- Creates and inspects real profile directories. */
/* eslint-disable max-lines, sort-keys -- Expected records mirror the attempt record field order. */
/* eslint-disable typescript/no-unsafe-type-assertion -- Fixtures are narrowed fakes; a real BrowserContext/Page needs a browser. */
import type { BrowserContext, Page } from '@playwright/test';
import { access, chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { SUMMARY_PREFIX } from '../src/shared/agent-context-compaction';
import { TASK_BENCH_SCENARIOS } from '../src/shared/agent-task-bench-scenarios';
import { BENCH_SCENARIOS } from '../src/shared/agent-workflow-bench-scenarios';
import type { BenchEvent } from '../src/shared/agent-workflow-bench-scoring';
import {
  buildAttemptRecord,
  buildAttemptResult,
  cleanupAttempt,
  CleanupBlockerError,
  createConversationStoreReader,
  launchContext,
  readStoredBenchWorkflows,
  scenarioMode,
  snapshotTurn,
  StorageParseError,
} from './workflow-create-benchmark.ts';

const operatorAction = 'delete the throwaway profile and revoke the Kilo session this run used';

const ownerMarker = (subject: string): string =>
  JSON.stringify({
    grantId: '00000000-0000-4000-8000-000000000001',
    subject,
  });

const storedWorkflow = (
  id: string,
  overrides: Record<string, unknown> = {}
): Record<string, unknown> => ({
  approvedScriptHash: 'approved-hash',
  createdAt: 1,
  description: 'Stored workflow',
  id,
  name: 'Stored workflow',
  scopeOrigin: 'https://example.com',
  script: 'return { done: true }',
  updatedAt: 2,
  ...overrides,
});

const storedWorkflowMetadata = (workflow: Record<string, unknown>): Record<string, unknown> => ({
  approvedScriptHash: workflow['approvedScriptHash'],
  createdAt: workflow['createdAt'],
  description: workflow['description'],
  id: workflow['id'],
  name: workflow['name'],
  scopeOrigin: workflow['scopeOrigin'],
  updatedAt: workflow['updatedAt'],
});

/** A throwaway profile with the extension storage the CLI token would sit in. */
const makeProfileDir = async (): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), 'kilo-bench-cleanup-test-'));
  await writeFile(join(dir, 'kilo-auth-storage.json'), '{"token":"placeholder"}');
  return dir;
};

/** Narrowed to the only member cleanupAttempt uses. */
const fakeContext = (close: () => Promise<void>): BrowserContext =>
  ({ close }) as unknown as BrowserContext;

/** 'present', 'ENOENT', or another access error code. */
const probe = async (path: string): Promise<string> => {
  try {
    await access(path);
    return 'present';
  } catch (error) {
    return (error as NodeJS.ErrnoException).code ?? 'unknown-error';
  }
};

/** The rejection reason, or null when the call resolves. */
const captureFailure = async <Value>(op: Promise<Value>): Promise<unknown> => {
  try {
    await op;
    return null;
  } catch (error) {
    return error;
  }
};

const removeDir = async (dir: string): Promise<void> => {
  try {
    await chmod(dir, 0o700);
  } catch {
    // Already unreadable or gone; the recursive removal below is the cleanup.
  }
  await rm(dir, { force: true, recursive: true });
};

/** A panel whose only evaluate() is the extension local-storage reader. */
const storagePage = (items: Readonly<Record<string, unknown>>, calls: string[]): Page =>
  ({
    evaluate: (_pageFunction: unknown, key: string) => {
      calls.push(key);
      return Promise.resolve(items[key]);
    },
  }) as unknown as Page;

/** A settled panel with no stop button and no open dialog. */
const snapshotPanel = (): Page =>
  ({
    getByRole: () => ({ count: () => Promise.resolve(0) }),
    locator: () => ({ count: () => Promise.resolve(0) }),
  }) as unknown as Page;

const makeRequests = () => [
  {
    index: 0,
    offsetMs: 1000,
    durationMs: 100,
    requestBytes: 100,
    status: 200,
    orgIdHash: 'hash-a',
    phase: null as 'create' | 'verify' | null,
  },
  {
    index: 1,
    offsetMs: 3000,
    durationMs: 200,
    requestBytes: 200,
    status: 200,
    orgIdHash: 'hash-a',
    phase: null as 'create' | 'verify' | null,
  },
];

const makeEvents = (): BenchEvent[] => [
  { id: 'msg-1', type: 'message', role: 'assistant', text: 'secret answer' },
  {
    id: 'call-1',
    type: 'tool-call',
    name: 'run_workflow',
    arguments: { input: { query: 'kilo' }, dryRun: false },
  },
  {
    id: 'result-1',
    type: 'tool-result',
    toolCallId: 'call-1',
    ok: true,
    value: { text: 'secret result' },
  },
];

const makeOffsets = (): Map<string, number> =>
  new Map([
    ['msg-1', 1000],
    ['call-1', 2000],
    ['result-1', 3500],
  ]);

const redactedTranscript = [
  { type: 'message', role: 'assistant', offsetSeconds: 1, text: '<text: 13 chars>' },
  { type: 'tool-call', name: 'run_workflow', offsetSeconds: 2, arguments: { dryRun: false } },
  { type: 'tool-result', name: 'run_workflow', offsetSeconds: 4, ok: true, resultChars: 24 },
];

describe('benchmark conversation storage', () => {
  it('resolves and caches the scoped conversation storage key per attempt', async () => {
    const scoped = { activeConversationId: 'conv-1', conversations: [] };
    const storage = {
      kiloAccountOwner: ownerMarker('user-1'),
      'kiloAgentConversations:user-1': scoped,
    };
    const calls: string[] = [];
    const reader = createConversationStoreReader(storagePage(storage, calls));

    await expect(reader()).resolves.toStrictEqual(scoped);
    await expect(reader()).resolves.toStrictEqual(scoped);

    expect(calls).toStrictEqual([
      'kiloAccountOwner',
      'kiloAgentConversations:user-1',
      'kiloAgentConversations:user-1',
    ]);
  });

  it('falls back to the unscoped conversation store when no scoped store exists', async () => {
    const fallback = { activeConversationId: 'conv-2', conversations: [] };
    const storage = { kiloAccountOwner: ownerMarker('user-2'), kiloAgentConversations: fallback };
    const calls: string[] = [];
    const reader = createConversationStoreReader(storagePage(storage, calls));

    await expect(reader()).resolves.toStrictEqual(fallback);
    await expect(reader()).resolves.toStrictEqual(fallback);

    expect(calls).toStrictEqual([
      'kiloAccountOwner',
      'kiloAgentConversations:user-2',
      'kiloAgentConversations',
      'kiloAgentConversations',
    ]);
  });

  it('hydrates the active conversation events from its per-conversation item', async () => {
    const events = [
      { id: 'msg-1', type: 'message', role: 'assistant', text: 'hello' },
      {
        id: 'call-1',
        type: 'tool-call',
        name: 'save_workflow',
        arguments: { name: 'Workflow' },
        tabId: 1,
      },
    ];
    const metadata = {
      id: 'conv-1',
      title: 'Persisted conversation',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    const index = {
      activeConversationId: 'conv-1',
      conversations: [metadata],
      openConversationIds: ['conv-1'],
      version: 2,
    };
    const storage = {
      kiloAccountOwner: ownerMarker('user-1'),
      'kiloAgentConversationItem:user-1::conv-1': { events },
      'kiloAgentConversations:user-1': index,
    };
    const calls: string[] = [];
    const reader = createConversationStoreReader(storagePage(storage, calls));

    const store = await reader();
    expect(store).toStrictEqual({
      ...index,
      conversations: [{ ...metadata, events }],
    });
    await expect(snapshotTurn(snapshotPanel(), reader)).resolves.toMatchObject({
      eventCount: 2,
      events: [
        { id: 'msg-1', type: 'message', role: 'assistant', text: 'hello' },
        {
          id: 'call-1',
          type: 'tool-call',
          name: 'save_workflow',
          arguments: { name: 'Workflow' },
        },
      ],
    });
    expect(calls).toStrictEqual([
      'kiloAccountOwner',
      'kiloAgentConversations:user-1',
      'kiloAgentConversationItem:user-1::conv-1',
      'kiloAgentConversations:user-1',
      'kiloAgentConversationItem:user-1::conv-1',
    ]);
  });

  it('does not share a cached storage key between attempts', async () => {
    const firstCalls: string[] = [];
    const secondCalls: string[] = [];
    const first = createConversationStoreReader(
      storagePage(
        {
          kiloAccountOwner: ownerMarker('user-a'),
          'kiloAgentConversations:user-a': { activeConversationId: 'a' },
        },
        firstCalls
      )
    );
    const second = createConversationStoreReader(
      storagePage(
        {
          kiloAccountOwner: ownerMarker('user-b'),
          'kiloAgentConversations:user-b': { activeConversationId: 'b' },
        },
        secondCalls
      )
    );

    await expect(first()).resolves.toStrictEqual({ activeConversationId: 'a' });
    await expect(second()).resolves.toStrictEqual({ activeConversationId: 'b' });

    expect(firstCalls).toStrictEqual(['kiloAccountOwner', 'kiloAgentConversations:user-a']);
    expect(secondCalls).toStrictEqual(['kiloAccountOwner', 'kiloAgentConversations:user-b']);
  });

  it('validates and strips conversation events once at the storage boundary', async () => {
    const store = {
      activeConversationId: 'conv-1',
      conversations: [
        {
          id: 'conv-1',
          updatedAt: '2026-01-01T00:00:00.000Z',
          events: [
            { id: 'msg-1', type: 'message', role: 'assistant', text: 'hello', extra: 'drop-me' },
            {
              id: 'call-1',
              type: 'tool-call',
              name: 'save_workflow',
              arguments: { name: 'Workflow' },
              extra: 'drop-me',
              tabId: 1,
            },
          ],
        },
      ],
    };

    const snapshot = await snapshotTurn(snapshotPanel(), () => Promise.resolve(store));

    expect(snapshot.eventCount).toBe(2);
    expect(snapshot.events).toStrictEqual([
      { id: 'msg-1', type: 'message', role: 'assistant', text: 'hello' },
      { id: 'call-1', type: 'tool-call', name: 'save_workflow', arguments: { name: 'Workflow' } },
    ]);
    expect(snapshot.lastEvent).toStrictEqual({
      id: 'call-1',
      type: 'tool-call',
      name: 'save_workflow',
      arguments: { name: 'Workflow' },
    });
    expect(snapshot.updatedAt).toBe('2026-01-01T00:00:00.000Z');
  });

  it('throws StorageParseError for a malformed conversation event', async () => {
    const store = {
      activeConversationId: 'conv-1',
      conversations: [
        {
          id: 'conv-1',
          events: [{ id: 'msg-1', type: 'message', role: 'system' }],
        },
      ],
    };

    const failure = await captureFailure(
      snapshotTurn(snapshotPanel(), () => Promise.resolve(store))
    );

    expect(failure).toBeInstanceOf(StorageParseError);
  });
});

describe('benchmark conversation contract regressions', () => {
  it('accepts compaction-summary and error events and redacts their content', async () => {
    const store = {
      activeConversationId: 'conv-1',
      conversations: [
        {
          id: 'conv-1',
          updatedAt: '2026-01-01T00:00:00.000Z',
          events: [
            { id: 'summary-1', type: 'compaction-summary', text: 'secret summary' },
            { id: 'error-1', type: 'error', title: 'secret title', detail: 'secret detail' },
          ],
        },
      ],
    };
    const snapshot = await snapshotTurn(snapshotPanel(), () => Promise.resolve(store));

    expect(snapshot.events).toStrictEqual([
      { id: 'summary-1', type: 'compaction-summary', text: 'secret summary' },
      { id: 'error-1', type: 'error', title: 'secret title', detail: 'secret detail' },
    ]);

    const record = buildAttemptRecord({
      attempt: 1,
      scenarioId: 'scenario-x',
      mode: 'safe',
      headless: true,
      startedAtIso: '2026-01-01T00:00:00.000Z',
      gitHead: 'abc123',
      followUpDate: '2026-02-15',
      creditAccount: '',
      requests: makeRequests(),
      savedAtOffsetMs: null,
      createSentOffsetMs: 0,
      attemptStartMs: Date.now(),
      followUpSent: false,
      events: snapshot.events,
      offsetByEventId: new Map([
        ['summary-1', 1000],
        ['error-1', 2000],
      ]),
      success: false,
      failureReason: 'deadline',
    });

    expect(record.transcript).toStrictEqual([
      { type: 'compaction-summary', offsetSeconds: 1, text: '<text: 14 chars>' },
      { type: 'error', offsetSeconds: 2, title: '<title: 12 chars>' },
    ]);
    expect(JSON.stringify(record)).not.toContain('secret');
  });

  it('promotes a leading legacy summary message to compaction-summary', async () => {
    const store = {
      activeConversationId: 'conv-1',
      conversations: [
        {
          id: 'conv-1',
          events: [
            {
              id: 'summary-1',
              type: 'message',
              role: 'assistant',
              text: `${SUMMARY_PREFIX}Earlier context`,
            },
            { id: 'user-1', type: 'message', role: 'user', text: 'next question' },
          ],
        },
      ],
    };

    const snapshot = await snapshotTurn(snapshotPanel(), () => Promise.resolve(store));

    expect(snapshot.events).toStrictEqual([
      {
        id: 'summary-1',
        type: 'compaction-summary',
        text: `${SUMMARY_PREFIX}Earlier context`,
      },
      { id: 'user-1', type: 'message', role: 'user', text: 'next question' },
    ]);
  });

  it('normalizes eval and retired page tools during v2 partitioned hydration', async () => {
    const index = {
      activeConversationId: 'conv-1',
      conversations: [
        {
          id: 'conv-1',
          title: 'Legacy tools',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      ],
      openConversationIds: ['conv-1'],
      version: 2,
    };
    const storage = {
      kiloAccountOwner: ownerMarker('user-1'),
      'kiloAgentConversationItem:user-1::conv-1': {
        events: [
          { id: 'call-eval', type: 'tool-call', name: 'eval', code: 'return 1', tabId: 1 },
          { id: 'call-legacy', type: 'tool-call', name: 'get_page_snapshot', tabId: 1 },
        ],
      },
      'kiloAgentConversations:user-1': index,
    };
    const reader = createConversationStoreReader(storagePage(storage, []));

    const snapshot = await snapshotTurn(snapshotPanel(), reader);

    expect(snapshot.events).toStrictEqual([
      {
        id: 'call-eval',
        type: 'tool-call',
        name: 'kilo_browser_evaluate',
        arguments: { function: 'return 1' },
      },
      {
        id: 'call-legacy',
        type: 'tool-call',
        name: 'kilo_browser_snapshot',
        arguments: {},
      },
    ]);
  });

  it('rejects malformed account owner markers instead of treating them as signed out', async () => {
    const invalidJsonReader = createConversationStoreReader(
      storagePage({ kiloAccountOwner: 'not-json' }, [])
    );
    const invalidShapeReader = createConversationStoreReader(
      storagePage({ kiloAccountOwner: { subject: 'user-1' } }, [])
    );

    await expect(invalidJsonReader()).rejects.toThrow('not a grant');
    await expect(invalidShapeReader()).rejects.toThrow('cannot be read');
  });
});

describe('benchmark stored workflow reads', () => {
  it('reads an indexed workflow through the read-only workflow storage adapter', async () => {
    const workflow = storedWorkflow('wf-1');
    const storage = {
      kiloAccountOwner: ownerMarker('user-1'),
      'kiloAgentWorkflowsIndex:user-1': {
        metadata: [storedWorkflowMetadata(workflow)],
        revision: 'rev-1',
      },
      'kiloAgentWorkflowsIndexRevision:user-1': 'rev-1',
      'kiloAgentWorkflowItem:user-1::wf-1': workflow,
    };
    const calls: string[] = [];

    const workflows = await readStoredBenchWorkflows(storagePage(storage, calls));

    expect(workflows).toStrictEqual([
      {
        approvedScriptHash: 'approved-hash',
        description: 'Stored workflow',
        id: 'wf-1',
        name: 'Stored workflow',
        scopeOrigin: 'https://example.com',
        script: 'return { done: true }',
      },
    ]);
    expect(calls).toContain('kiloAgentWorkflowsIndex:user-1');
    expect(calls).toContain('kiloAgentWorkflowsIndexRevision:user-1');
    expect(calls).toContain('kiloAgentWorkflowItem:user-1::wf-1');
  });

  it('falls back to the legacy collection when indexed records are absent', async () => {
    const indexedWorkflow = storedWorkflow('wf-1');
    const storage = {
      kiloAccountOwner: ownerMarker('user-1'),
      'kiloAgentWorkflows:user-1': [
        indexedWorkflow,
        storedWorkflow('wf-unindexed', { name: 'Unindexed workflow' }),
      ],
      'kiloAgentWorkflowsIndex:user-1': {
        metadata: [storedWorkflowMetadata(indexedWorkflow)],
        revision: 'rev-1',
      },
      'kiloAgentWorkflowsIndexRevision:user-1': 'rev-1',
    };
    const calls: string[] = [];

    const workflows = await readStoredBenchWorkflows(storagePage(storage, calls));

    expect(workflows.map(workflow => workflow.id)).toStrictEqual(['wf-1']);
    expect(calls).toContain('kiloAgentWorkflows:user-1');
    expect(calls).toContain('kiloAgentWorkflowItem:user-1::wf-1');
  });
});

describe('benchmark attempt records', () => {
  it('builds a failure record through the unified builder', () => {
    const record = buildAttemptRecord({
      attempt: 3,
      scenarioId: 'scenario-x',
      mode: 'safe',
      headless: true,
      startedAtIso: '2026-01-01T00:00:00.000Z',
      gitHead: 'abc123',
      followUpDate: '2026-02-15',
      creditAccount: '',
      requests: makeRequests(),
      savedAtOffsetMs: 2500,
      createSentOffsetMs: 1000,
      attemptStartMs: Date.now() - 5000,
      followUpSent: false,
      events: makeEvents(),
      offsetByEventId: makeOffsets(),
      turnTotalSeconds: null,
      correctness: null,
      success: false,
      failureReason: 'deadline',
    });

    expect(record).toStrictEqual({
      attempt: 3,
      scenarioId: 'scenario-x',
      headless: true,
      startedAtIso: '2026-01-01T00:00:00.000Z',
      gitHead: 'abc123',
      modelId: 'kilo-auto/efficient',
      mode: 'safe',
      settings: {
        allowWorkflowsInSafeMode: true,
        autoApproveWorkflowChanges: true,
        autoApproveWorkflowRuns: true,
      },
      followUpDate: '2026-02-15',
      creditAccountLabel: null,
      orgIdHash: 'hash-a',
      createToSavedSeconds: 2,
      savedAtOffsetMs: 2500,
      turnTotalSeconds: null,
      wallClockSeconds: 5,
      llmRequestCount: 2,
      llmCreateRequestCount: 1,
      llmRequests: [
        {
          index: 0,
          offsetMs: 1000,
          durationMs: 100,
          requestBytes: 100,
          status: 200,
          orgIdHash: 'hash-a',
          phase: 'create',
        },
        {
          index: 1,
          offsetMs: 3000,
          durationMs: 200,
          requestBytes: 200,
          status: 200,
          orgIdHash: 'hash-a',
          phase: 'verify',
        },
      ],
      toolCallCount: 1,
      toolErrorCount: 0,
      toolErrors: [],
      toolCallsByName: { run_workflow: 1 },
      snapshotResultBytes: [],
      readCallsBeforeFirstSave: 0,
      saveWorkflowCallCount: 0,
      autoRunObserved: true,
      followUpSent: false,
      correctness: null,
      success: false,
      failureReason: 'deadline',
      transcript: redactedTranscript,
    });
  });

  it('builds a completion record through the unified builder', () => {
    const correctness = { passed: true, predicates: {}, resultCheck: 'real' as const };
    const record = buildAttemptRecord({
      attempt: 4,
      scenarioId: 'scenario-y',
      mode: 'dangerous',
      headless: false,
      startedAtIso: '2026-01-02T00:00:00.000Z',
      gitHead: 'def456',
      followUpDate: '2026-03-01',
      creditAccount: 'Kilo',
      requests: makeRequests(),
      savedAtOffsetMs: 4000,
      createSentOffsetMs: 1000,
      attemptStartMs: Date.now() - 5000,
      followUpSent: true,
      events: makeEvents(),
      offsetByEventId: makeOffsets(),
      autoRunObserved: false,
      turnTotalSeconds: 7,
      correctness,
      success: true,
      failureReason: null,
    });

    expect(record).toStrictEqual({
      attempt: 4,
      scenarioId: 'scenario-y',
      headless: false,
      startedAtIso: '2026-01-02T00:00:00.000Z',
      gitHead: 'def456',
      modelId: 'kilo-auto/efficient',
      mode: 'dangerous',
      settings: {
        allowWorkflowsInSafeMode: true,
        autoApproveWorkflowChanges: true,
        autoApproveWorkflowRuns: true,
      },
      followUpDate: '2026-03-01',
      creditAccountLabel: 'Kilo',
      orgIdHash: 'hash-a',
      createToSavedSeconds: 3,
      savedAtOffsetMs: 4000,
      turnTotalSeconds: 7,
      wallClockSeconds: 5,
      llmRequestCount: 2,
      llmCreateRequestCount: 2,
      llmRequests: [
        {
          index: 0,
          offsetMs: 1000,
          durationMs: 100,
          requestBytes: 100,
          status: 200,
          orgIdHash: 'hash-a',
          phase: 'create',
        },
        {
          index: 1,
          offsetMs: 3000,
          durationMs: 200,
          requestBytes: 200,
          status: 200,
          orgIdHash: 'hash-a',
          phase: 'create',
        },
      ],
      toolCallCount: 1,
      toolErrorCount: 0,
      toolErrors: [],
      toolCallsByName: { run_workflow: 1 },
      snapshotResultBytes: [],
      readCallsBeforeFirstSave: 0,
      saveWorkflowCallCount: 0,
      autoRunObserved: false,
      followUpSent: true,
      correctness,
      success: true,
      failureReason: null,
      transcript: redactedTranscript,
    });
  });

  it('defaults omitted turn duration and correctness to null', () => {
    const record = buildAttemptRecord({
      attempt: 5,
      scenarioId: 'scenario-z',
      mode: 'safe',
      headless: true,
      startedAtIso: '2026-01-03T00:00:00.000Z',
      gitHead: 'ghi789',
      followUpDate: '2026-04-01',
      creditAccount: 'Kilo',
      requests: makeRequests(),
      savedAtOffsetMs: null,
      createSentOffsetMs: 0,
      attemptStartMs: Date.now(),
      followUpSent: false,
      events: makeEvents(),
      offsetByEventId: makeOffsets(),
      success: false,
      failureReason: 'deadline',
    });

    expect({
      correctness: record.correctness,
      turnTotalSeconds: record.turnTotalSeconds,
    }).toStrictEqual({ correctness: null, turnTotalSeconds: null });
  });

  it('attaches raw events and workflows on completion only when raw artifacts are enabled', () => {
    const events = makeEvents();
    const workflows = [
      {
        description: 'desc',
        id: 'workflow-1',
        name: 'Workflow',
        scopeOrigin: 'https://example.com',
        script: 'return { done: true }',
      },
    ];
    const input = {
      attempt: 6,
      scenarioId: 'scenario-w',
      mode: 'safe' as const,
      headless: true,
      startedAtIso: '2026-01-04T00:00:00.000Z',
      gitHead: 'jkl012',
      followUpDate: '2026-05-01',
      creditAccount: '',
      requests: makeRequests(),
      savedAtOffsetMs: 2500,
      createSentOffsetMs: 1000,
      attemptStartMs: Date.now(),
      followUpSent: false,
      events,
      offsetByEventId: makeOffsets(),
      success: true,
      failureReason: null,
    };

    const withRaw = buildAttemptResult(input, { includeRaw: true, workflows });
    expect(withRaw).toMatchObject({
      kind: 'record',
      record: { failureReason: null, success: true },
      raw: { events, workflows },
    });

    const withoutRaw = buildAttemptResult(input, { includeRaw: false, workflows });
    expect('raw' in withoutRaw).toBe(false);
    expect(withoutRaw).toMatchObject({
      kind: 'record',
      record: { failureReason: null, success: true },
    });
  });

  it('attaches raw events without workflows on failure only when raw artifacts are enabled', () => {
    const events = makeEvents();
    const input = {
      attempt: 7,
      scenarioId: 'scenario-f',
      mode: 'dangerous' as const,
      headless: false,
      startedAtIso: '2026-01-05T00:00:00.000Z',
      gitHead: 'mno345',
      followUpDate: '2026-06-01',
      creditAccount: '',
      requests: makeRequests(),
      savedAtOffsetMs: null,
      createSentOffsetMs: 0,
      attemptStartMs: Date.now(),
      followUpSent: false,
      events,
      offsetByEventId: makeOffsets(),
      turnTotalSeconds: null,
      correctness: null,
      success: false,
      failureReason: 'deadline',
    };

    const withRaw = buildAttemptResult(input, { includeRaw: true });
    expect(withRaw).toMatchObject({
      kind: 'record',
      record: { failureReason: 'deadline', success: false },
      raw: { events },
    });
    expect(withRaw).not.toHaveProperty('raw.workflows');

    const withoutRaw = buildAttemptResult(input, { includeRaw: false });
    expect('raw' in withoutRaw).toBe(false);
    expect(withoutRaw).toMatchObject({
      kind: 'record',
      record: { failureReason: 'deadline', success: false },
    });
  });
});

describe('benchmark browser launch', () => {
  const readyContext = (): BrowserContext =>
    ({
      serviceWorkers: () => [{ url: () => 'chrome-extension://benchmark/' }],
    }) as unknown as BrowserContext;

  it('returns pending cleanup when a timed-out headed launch never settles', async () => {
    vi.useFakeTimers();
    try {
      let launchCalls = 0;
      const launched = launchContext('/tmp/unused-profile', () => {
        launchCalls += 1;
        return Promise.withResolvers<BrowserContext>().promise;
      });

      await vi.advanceTimersByTimeAsync(60_000);
      await vi.advanceTimersByTimeAsync(30_000);
      const result = await launched;

      expect(result.kind).toBe('pending-cleanup');
      expect(launchCalls).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('falls back to headless without re-awaiting a rejected headed launch', async () => {
    const headlessModes: boolean[] = [];
    const launches: Promise<BrowserContext>[] = [
      Promise.reject(new Error('headed launch failed')),
      Promise.resolve(readyContext()),
    ];
    const result = await launchContext('/tmp/unused-profile', (_dir, options) => {
      headlessModes.push(options.headless);
      return launches.shift()!;
    });

    expect(headlessModes).toStrictEqual([false, true]);
    expect(result).toMatchObject({ headless: true, kind: 'ready' });
  });
});

describe('benchmark scenario modes', () => {
  it('runs workflow-create scenarios in danger mode and task scenarios in their pinned mode', () => {
    expect(
      Object.values(BENCH_SCENARIOS).every(scenario => scenarioMode(scenario) === 'dangerous')
    ).toBe(true);
    expect(
      Object.values(TASK_BENCH_SCENARIOS).every(
        scenario => scenarioMode(scenario) === scenario.mode
      )
    ).toBe(true);
  });
});

describe('benchmark cleanup', () => {
  it('deletes the profile after the context close exceeds its cap', async () => {
    const dir = await makeProfileDir();
    try {
      const beforeCleanup = await probe(dir);
      const neverSettles = Promise.withResolvers<void>().promise;
      const failure = await captureFailure(
        cleanupAttempt(
          fakeContext(() => neverSettles),
          dir,
          undefined,
          null,
          {
            settlementCapMs: 30,
          }
        )
      );

      expect(failure).toBeInstanceOf(CleanupBlockerError);
      const blocker = failure as CleanupBlockerError;
      expect(blocker.message.startsWith(operatorAction)).toBe(true);
      expect(blocker.message).toContain('context close exceeded the 30ms cleanup cap');
      expect({
        outcome: blocker.outcome,
        profilePath: blocker.profilePath,
      }).toStrictEqual({ outcome: 'browser-unsettled', profilePath: dir });
      const afterCleanup = await probe(dir);
      expect({ after: afterCleanup, before: beforeCleanup }).toStrictEqual({
        after: 'ENOENT',
        before: 'present',
      });
    } finally {
      await removeDir(dir);
    }
  });

  it('deletes the profile after a normal context close', async () => {
    const dir = await makeProfileDir();
    try {
      await cleanupAttempt(
        fakeContext(() => Promise.resolve()),
        dir,
        undefined,
        null
      );
      await expect(probe(dir), 'a settled close must still remove the profile').resolves.toBe(
        'ENOENT'
      );
    } finally {
      await removeDir(dir);
    }
  });

  it('reports the surviving profile when removal cannot finish', async () => {
    const dir = await makeProfileDir();
    try {
      const failure = await captureFailure(
        cleanupAttempt(undefined, dir, undefined, null, {
          removalCapMs: 10_000,
          // Privilege-independent failure: a root runner ignores file modes.
          removeProfile: () => Promise.reject(new Error('EACCES: permission denied, unlink')),
        })
      );

      expect(failure).toBeInstanceOf(CleanupBlockerError);
      const blocker = failure as CleanupBlockerError;
      expect(blocker.message.startsWith(operatorAction)).toBe(true);
      expect(blocker.outcome).toBe('profile-unverified');
      expect(blocker.profilePath).toBe(dir);
      const survivingProfile = await probe(dir);
      expect({ survivingProfile }).toStrictEqual({ survivingProfile: 'present' });
    } finally {
      await removeDir(dir);
    }
  });
});
