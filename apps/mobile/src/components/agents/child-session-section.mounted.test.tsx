/* eslint-disable max-lines -- mounted suite pins the subagent card's translation gate and its live-status derivation through the real SDK store */
import { createElement, Profiler } from 'react';
import { createStore, Provider as JotaiProvider } from 'jotai';
import {
  createSessionManager,
  createUserWebConnection,
  type KiloSessionId,
  type Part,
  type SessionManager,
  type SessionManagerConfig,
  type SessionSnapshotPageOutcome,
  type StoredMessage,
  type ToolPart,
} from '@kilocode/cloud-agent-sdk';
import {
  createJotaiStorage,
  type JotaiSessionStorage,
} from '@kilocode/cloud-agent-sdk/storage/jotai';
import { act, TestRenderer } from '@/test/renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import {
  resetToolSummaryTranslationRuntimeForTests,
  setConfig,
} from '@/lib/tool-summary-translation/tool-summary-translation-runtime';

import {
  ChildSessionMessage,
  ChildSessionSection,
  LiveChildSessionSection,
} from './child-session-section';
import { assistantMessage } from './message-bubble-test-utils';
import { SessionManagerContext } from './session-manager-context';

const { requestMock, readMock, writeMock } = vi.hoisted(() => ({
  requestMock: vi.fn(),
  readMock: vi.fn(),
  writeMock: vi.fn(),
}));

vi.mock('@/lib/tool-summary-translation/tool-summary-translation-client', () => ({
  requestToolSummaryTranslations: requestMock,
}));
// The encrypted-KV cache is a native module, loaded by the runtime's dynamic
// import; mock it the same way as the client so this suite stays native-free.
vi.mock('@/lib/persist/tool-summary-translation-cache', () => ({
  readToolSummaryTranslations: readMock,
  writeToolSummaryTranslations: writeMock,
}));
vi.mock('react-native', () => ({
  Pressable: 'Pressable',
  View: 'View',
  I18nManager: { isRTL: false },
}));
vi.mock('react-native-reanimated', () => ({
  default: { View: 'AnimatedView' },
  LinearTransition: { duration: () => ({}) },
}));
vi.mock('@/components/ui/icons', () => ({ Bot: 'Bot', Loader2: 'Loader2' }));
vi.mock('@/components/ui/directional-icons', () => ({ DirectionalChevronRight: 'ChevronRight' }));
vi.mock('@/components/ui/spinning-icon', () => ({ SpinningIcon: 'SpinningIcon' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({
    mutedForeground: '#999999',
    agentSky: '#5B9BD5',
    info: '#2D7DD2',
    good: '#3FA34D',
    destructive: '#BE4E3F',
  }),
}));
vi.mock('./child-session-model-label', () => ({
  ChildSessionModelLabel: 'ChildSessionModelLabel',
}));
// Observe the manager's real storage without replacing its replay or deduplication.
vi.mock('@kilocode/cloud-agent-sdk/storage/jotai', { spy: true });

const MODEL = { id: 'kilo-auto/small', name: 'Auto Small' };

function makeTaskPart(input: Record<string, unknown>): ToolPart {
  return {
    id: 'task-1',
    sessionID: 'ses-1',
    messageID: 'msg-1',
    type: 'tool',
    tool: 'task',
    callID: 'call-1',
    state: { status: 'pending', input, raw: '' },
  };
}

async function mountSection(
  input: Record<string, unknown>
): Promise<TestRenderer.ReactTestRenderer> {
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  await act(async () => {
    await Promise.resolve();
    ref.current = TestRenderer.create(
      createElement(ChildSessionSection, {
        part: makeTaskPart(input),
        childMessages: [],
        onOpenChildSession: vi.fn<() => void>(),
      })
    );
  });
  const renderer = ref.current;
  if (!renderer) {
    throw new Error('renderer was not created');
  }
  return renderer;
}

/** Flush the dynamic client import and the queued request. */
async function settleTranslation(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 5; i += 1) {
      // eslint-disable-next-line no-await-in-loop -- real time for the batch window, then the macrotask that settles the dynamic import and request
      await new Promise<void>(resolve => {
        setTimeout(resolve, 20);
      });
    }
  });
}

function findByType(
  root: TestRenderer.ReactTestInstance,
  type: string
): TestRenderer.ReactTestInstance[] {
  return root.findAll(node => typeof node.type === 'string' && (node.type as string) === type);
}

function textValues(root: TestRenderer.ReactTestInstance): unknown[] {
  return findByType(root, 'Text').map(node => node.props.children);
}

describe('ChildSessionSection tool-summary translation gate', () => {
  beforeEach(() => {
    requestMock.mockReset();
    readMock.mockReset();
    writeMock.mockReset();
    readMock.mockResolvedValue([]);
    writeMock.mockResolvedValue(undefined);
    setConfig({ enabled: false, model: MODEL });
  });

  it.each([true, false])('passes child live state %s to its compaction renderer', isStreaming => {
    const message = assistantMessage('compaction');
    const part = {
      id: 'compaction-part',
      sessionID: 'ses_1',
      messageID: 'compaction',
      type: 'compaction',
      auto: false,
    } as const;
    message.parts = [part];
    const renderPart = vi.fn(() => null);
    let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;
    act(() => {
      renderer = TestRenderer.create(
        createElement(ChildSessionMessage, {
          message,
          isStreaming,
          depth: 0,
          getChildMessages: () => [],
          renderPart,
          onOpenChildSession: vi.fn<() => void>(),
        })
      );
    });
    expect(renderPart).toHaveBeenCalledWith(
      expect.objectContaining({ part, messageInfo: message.info, isStreaming })
    );
    act(() => {
      renderer?.unmount();
    });
  });

  it('never requests a translation for the already-localized fallback task label', async () => {
    requestMock.mockResolvedValue(['Tâche']);
    setConfig({ enabled: true, model: MODEL });

    const renderer = await mountSection({});
    await settleTranslation();

    expect(requestMock).not.toHaveBeenCalled();
    expect(textValues(renderer.root)).toContain('Task');
    expect(textValues(renderer.root)).not.toContain('Tâche');
    act(() => {
      renderer.unmount();
    });
  });

  it('requests a translation for a description-derived task name', async () => {
    requestMock.mockResolvedValue(['Tâche enfant']);
    setConfig({ enabled: true, model: MODEL });

    const renderer = await mountSection({ description: 'child task' });
    await settleTranslation();

    expect(requestMock).toHaveBeenCalledWith(
      expect.objectContaining({ texts: ['child task'], model: MODEL.id })
    );
    expect(textValues(renderer.root)).toContain('Tâche enfant');
    act(() => {
      renderer.unmount();
    });
  });

  it('requests a translation for a prompt-derived task name', async () => {
    requestMock.mockResolvedValue(['Faire la chose']);
    setConfig({ enabled: true, model: MODEL });

    const renderer = await mountSection({ prompt: 'do the thing' });
    await settleTranslation();

    expect(requestMock).toHaveBeenCalledWith(expect.objectContaining({ texts: ['do the thing'] }));
    act(() => {
      renderer.unmount();
    });
  });
});

// ---------------------------------------------------------------------------
// Live task status through the real SDK store
// ---------------------------------------------------------------------------
//
// The card's badge and spinner read `part.state.status` straight from the SDK
// store, so these scenarios feed the real memory/jotai storage the same
// `message.part.updated` shapes the `child-sessions` fixture uses and render
// the section with the stored part. The lifecycle guard that makes a stale
// terminal replay lose lives in the store (`storage/helpers.ts`); these tests
// pin the mobile-visible outcome so a regression cannot re-land silently.

const ROOT_SESSION = 'ses-root' as KiloSessionId;
const CHILD_SESSION = 'ses-child' as KiloSessionId;
const ROOT_MESSAGE_ID = 'msg-root';
const TASK_PART_ID = 'prt-task';
const LIVE_RUNNING_AT = 1000;
const STALE_SETTLED_AT = 900;
const FRESH_SETTLED_AT = 1100;

type TaskStatus = 'pending' | 'running' | 'completed' | 'error';

const managers: SessionManager[] = [];
const mountedCards: TestRenderer.ReactTestRenderer[] = [];

function rootAssistantMessage(): StoredMessage {
  return {
    info: {
      id: ROOT_MESSAGE_ID,
      sessionID: ROOT_SESSION,
      role: 'assistant',
      time: { created: 1 },
      parentID: 'msg-user',
      modelID: 'claude',
      providerID: 'anthropic',
      mode: 'code',
      agent: 'build',
      path: { cwd: '/', root: '/' },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    },
    parts: [],
  };
}

function taskInput(): Record<string, unknown> {
  return {
    description: 'Read memory bank files',
    prompt: 'Read ALL files in the .kilocode/rules/memory-bank/ directory',
    subagent_type: 'explore',
  };
}

function taskPart(status: TaskStatus, settledAt?: number): ToolPart {
  const base = {
    id: TASK_PART_ID,
    sessionID: ROOT_SESSION,
    messageID: ROOT_MESSAGE_ID,
    type: 'tool' as const,
    tool: 'task',
    callID: 'call-task',
  };
  if (status === 'pending') {
    return { ...base, state: { status: 'pending', input: taskInput(), raw: '' } };
  }
  if (status === 'running') {
    return {
      ...base,
      state: {
        status: 'running',
        input: taskInput(),
        title: 'Read memory bank files',
        metadata: { sessionId: CHILD_SESSION },
        time: { start: 1 },
      },
    };
  }
  if (status === 'completed') {
    return {
      ...base,
      state: {
        status: 'completed',
        input: taskInput(),
        output: 'done',
        title: 'Read memory bank files',
        metadata: { sessionId: CHILD_SESSION },
        time: { start: 1, end: settledAt ?? 2 },
      },
    };
  }
  return {
    ...base,
    state: {
      status: 'error',
      input: taskInput(),
      error: 'Subagent failed',
      metadata: { sessionId: CHILD_SESSION },
      time: { start: 1, end: settledAt ?? 2 },
    },
  };
}

/** Apply a part exactly as the live/store path does: message info then part. */
function feedTaskPart(storage: JotaiSessionStorage, part: ToolPart, eventTime?: number): void {
  storage.upsertMessage(rootAssistantMessage().info);
  storage.upsertPart(part.messageID, part, eventTime);
}

function storedTaskPart(storage: JotaiSessionStorage): ToolPart {
  const part = storage.getParts(ROOT_MESSAGE_ID).find(candidate => candidate.id === TASK_PART_ID);
  if (part?.type !== 'tool') {
    throw new Error('stored task part missing');
  }
  return part;
}

function taskPartForSession(partId: string, sessionId: KiloSessionId): ToolPart {
  return {
    id: partId,
    sessionID: ROOT_SESSION,
    messageID: ROOT_MESSAGE_ID,
    type: 'tool',
    tool: 'task',
    callID: `call-${partId}`,
    state: {
      status: 'running',
      input: taskInput(),
      title: 'Read memory bank files',
      metadata: { sessionId },
      time: { start: 1 },
    },
  };
}

function observablePart(part: ToolPart): {
  part: ToolPart;
  reads: () => number;
  reset: () => void;
} {
  let reads = 0;
  const observed: ToolPart = {
    ...part,
    get tool() {
      reads += 1;
      return 'task';
    },
  };
  return {
    part: observed,
    reads: () => reads,
    reset: () => {
      reads = 0;
    },
  };
}

type ChildMessageFixture = {
  storage: JotaiSessionStorage;
  sessionId: KiloSessionId;
  messageId: string;
  text: string;
  eventTime: number;
};

function seedChildMessage({
  storage,
  sessionId,
  messageId,
  text,
  eventTime,
}: ChildMessageFixture): void {
  const rootInfo = rootAssistantMessage().info;
  if (rootInfo.role !== 'assistant') {
    throw new Error('expected root assistant message');
  }
  storage.upsertMessage({
    ...rootInfo,
    id: messageId,
    sessionID: sessionId,
    parentID: ROOT_MESSAGE_ID,
  });
  storage.upsertPart(
    messageId,
    {
      id: `text-${messageId}`,
      sessionID: sessionId,
      messageID: messageId,
      type: 'text',
      text,
    },
    eventTime
  );
}

function updateChildMessageText({
  storage,
  sessionId,
  messageId,
  text,
  eventTime,
}: ChildMessageFixture): void {
  storage.upsertPart(
    messageId,
    {
      id: `text-${messageId}`,
      sessionID: sessionId,
      messageID: messageId,
      type: 'text',
      text,
    },
    eventTime
  );
}

async function renderLiveCards(
  manager: SessionManager,
  store: ReturnType<typeof createStore>,
  cards: {
    id: string;
    part: ToolPart;
    getChildMessages: (id: string) => StoredMessage[];
    onRender?: () => void;
  }[]
): Promise<TestRenderer.ReactTestRenderer> {
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  await act(async () => {
    await Promise.resolve();
    ref.current = TestRenderer.create(
      createElement(
        JotaiProvider,
        { store },
        createElement(
          SessionManagerContext.Provider,
          { value: manager },
          createElement(
            'View',
            null,
            cards.map(card =>
              createElement(
                Profiler,
                {
                  key: card.id,
                  id: card.id,
                  onRender: () => card.onRender?.(),
                },
                createElement(LiveChildSessionSection, {
                  part: card.part,
                  getChildMessages: card.getChildMessages,
                  onOpenChildSession: vi.fn<(sessionId: string, title: string) => void>(),
                })
              )
            )
          )
        )
      )
    );
  });
  const renderer = ref.current;
  if (!renderer) {
    throw new Error('renderer was not created');
  }
  mountedCards.push(renderer);
  return renderer;
}

function childPage(part: ToolPart): SessionSnapshotPageOutcome {
  return {
    kind: 'success',
    info: { id: CHILD_SESSION },
    messages: [{ info: rootAssistantMessage().info, parts: [part] }],
    nextCursor: null,
    omittedItemCount: 0,
  };
}

async function renderCard(part: ToolPart): Promise<TestRenderer.ReactTestRenderer> {
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  await act(async () => {
    await Promise.resolve();
    ref.current = TestRenderer.create(
      createElement(ChildSessionSection, {
        part,
        childMessages: [],
        onOpenChildSession: vi.fn<() => void>(),
      })
    );
  });
  const renderer = ref.current;
  if (!renderer) {
    throw new Error('renderer was not created');
  }
  mountedCards.push(renderer);
  return renderer;
}

/** The status badge is the only Text carrying a bare status text class. */
function statusBadge(root: TestRenderer.ReactTestInstance): TestRenderer.ReactTestInstance {
  const badge = findByType(root, 'Text').find(node => {
    const className = node.props.className;
    return (
      typeof className === 'string' && /^text-xs text-(info|good|destructive)$/.test(className)
    );
  });
  if (!badge) {
    throw new Error('status badge was not rendered');
  }
  return badge;
}

/**
 * A real session manager over its real jotai storage, created the way
 * `switchSession` creates it. `fetchSnapshotPage` is the seam the child-page
 * reopen replay uses (`replayChildMessages`).
 */
async function createTaskManager(
  fetchChildPage: NonNullable<SessionManagerConfig['fetchSnapshotPage']>
): Promise<{
  manager: SessionManager;
  storage: JotaiSessionStorage;
  store: ReturnType<typeof createStore>;
}> {
  const store = createStore();
  const userWebConnection = createUserWebConnection({ websocketUrl: '', getAuthToken: () => '' });
  vi.spyOn(userWebConnection, 'subscribeToCliSession').mockReturnValue(vi.fn<() => void>());
  vi.spyOn(userWebConnection, 'onSystemEvent').mockReturnValue(vi.fn<() => void>());
  const api = {};
  // The root's read-only transport reads its own (empty) first page on
  // connect; only the child reopen replay should reach the scenario's page.
  async function fetchPageFor(
    id: KiloSessionId,
    options: { cursor?: string }
  ): Promise<SessionSnapshotPageOutcome | null> {
    if (id === CHILD_SESSION) {
      const page = await fetchChildPage(id, options);
      return page;
    }
    return { kind: 'success', info: { id }, messages: [], nextCursor: null, omittedItemCount: 0 };
  }
  const manager = createSessionManager({
    store,
    resolveSession: vi.fn<SessionManagerConfig['resolveSession']>().mockResolvedValue({
      type: 'read-only',
      kiloSessionId: ROOT_SESSION,
    }),
    fetchSession: vi.fn<SessionManagerConfig['fetchSession']>().mockResolvedValue({
      kiloSessionId: ROOT_SESSION,
      cloudAgentSessionId: null,
      title: 'Root',
      organizationId: null,
      gitUrl: null,
      gitBranch: null,
      mode: null,
      model: null,
      variant: null,
      repository: null,
      isInitiated: true,
      isPreparingAsync: false,
      prompt: null,
      initialMessageId: null,
      associatedPr: null,
    }),
    fetchSnapshot: vi.fn<SessionManagerConfig['fetchSnapshot']>(),
    fetchSnapshotPage: fetchPageFor,
    getTicket: vi.fn<SessionManagerConfig['getTicket']>(),
    prepare: vi.fn<SessionManagerConfig['prepare']>(),
    initiate: vi.fn<SessionManagerConfig['initiate']>(),
    userWebConnection,
    api: api as SessionManagerConfig['api'],
  });
  managers.push(manager);
  await manager.switchSession(ROOT_SESSION);
  const created = vi.mocked(createJotaiStorage).mock.results.at(-1);
  if (created?.type !== 'return') {
    throw new Error('manager storage was not created');
  }
  return { manager, storage: created.value, store };
}

beforeEach(() => {
  // Translation is opt-in per test. Resetting before each case keeps one
  // suite's enabled config, queued flush, and mock resolution from leaking
  // into the cards mounted here.
  resetToolSummaryTranslationRuntimeForTests();
  requestMock.mockReset();
});

afterEach(async () => {
  await act(async () => {
    await Promise.resolve();
    for (const renderer of mountedCards.splice(0)) {
      renderer.unmount();
    }
    for (const manager of managers.splice(0)) {
      manager.destroy();
    }
  });
  resetToolSummaryTranslationRuntimeForTests();
  requestMock.mockReset();
});

describe('LiveChildSessionSection child session scoping', () => {
  it('re-renders only the card whose child session streamed', async () => {
    const childA = 'ses-child-a' as KiloSessionId;
    const childB = 'ses-child-b' as KiloSessionId;
    const { manager, storage, store } = await createTaskManager(
      vi.fn<NonNullable<SessionManagerConfig['fetchSnapshotPage']>>()
    );
    seedChildMessage({
      storage,
      sessionId: childA,
      messageId: 'msg-child-a',
      text: 'child a',
      eventTime: 200,
    });
    seedChildMessage({
      storage,
      sessionId: childB,
      messageId: 'msg-child-b',
      text: 'child b',
      eventTime: 200,
    });
    storage.upsertMessage(rootAssistantMessage().info);
    const cardA = observablePart(taskPartForSession('prt-task-a', childA));
    const cardB = observablePart(taskPartForSession('prt-task-b', childB));
    storage.upsertPart(ROOT_MESSAGE_ID, cardA.part, 100);
    storage.upsertPart(ROOT_MESSAGE_ID, cardB.part, 100);
    const getChildMessages = (sessionId: string) =>
      store.get(manager.atoms.childMessages)(sessionId);
    const renders = { a: 0, b: 0 };

    await renderLiveCards(manager, store, [
      {
        id: cardA.part.id,
        part: cardA.part,
        getChildMessages,
        onRender: () => {
          renders.a += 1;
        },
      },
      {
        id: cardB.part.id,
        part: cardB.part,
        getChildMessages,
        onRender: () => {
          renders.b += 1;
        },
      },
    ]);
    cardA.reset();
    cardB.reset();
    renders.a = 0;
    renders.b = 0;

    await act(async () => {
      updateChildMessageText({
        storage,
        sessionId: childB,
        messageId: 'msg-child-b',
        text: 'child b update',
        eventTime: 300,
      });
      await Promise.resolve();
    });

    expect(cardA.reads()).toBe(0);
    expect(cardB.reads()).toBeGreaterThan(0);
    expect(renders.a).toBe(0);
    expect(renders.b).toBeGreaterThan(0);

    cardA.reset();
    cardB.reset();
    renders.a = 0;
    renders.b = 0;
    await act(async () => {
      updateChildMessageText({
        storage,
        sessionId: childA,
        messageId: 'msg-child-a',
        text: 'child a update',
        eventTime: 400,
      });
      await Promise.resolve();
    });

    expect(cardA.reads()).toBeGreaterThan(0);
    expect(cardB.reads()).toBe(0);
    expect(renders.a).toBeGreaterThan(0);
    expect(renders.b).toBe(0);
  });

  it('applies a child message projection change without a store update', async () => {
    const { manager, storage, store } = await createTaskManager(
      vi.fn<NonNullable<SessionManagerConfig['fetchSnapshotPage']>>()
    );
    seedChildMessage({
      storage,
      sessionId: CHILD_SESSION,
      messageId: 'msg-child',
      text: 'child text',
      eventTime: 200,
    });
    const part = taskPartForSession('prt-task-projection', CHILD_SESSION);
    const projection = {
      current: store.get(manager.atoms.childMessages)(CHILD_SESSION),
    };
    // One accessor identity whose returned projection changes without a store
    // publish exercises the projection-refresh contract directly.
    const getChildMessages = vi.fn(() => projection.current);
    const onOpenChildSession = vi.fn<(sessionId: string, title: string) => void>();
    const renderWithProjection = () =>
      createElement(
        JotaiProvider,
        { store },
        createElement(
          SessionManagerContext.Provider,
          { value: manager },
          createElement(LiveChildSessionSection, {
            part,
            getChildMessages,
            onOpenChildSession,
          })
        )
      );
    const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
    await act(async () => {
      await Promise.resolve();
      ref.current = TestRenderer.create(renderWithProjection());
    });
    const renderer = ref.current;
    if (!renderer) {
      throw new Error('renderer was not created');
    }
    mountedCards.push(renderer);

    expect(textValues(renderer.root)).toContain(i18n.t('agentChat.computeStatus.writingResponse'));

    projection.current = [];
    await act(() => {
      renderer.update(renderWithProjection());
    });

    expect(textValues(renderer.root)).toContain(i18n.t('agentChat.partDetail.thinking'));
    expect(textValues(renderer.root)).not.toContain(
      i18n.t('agentChat.computeStatus.writingResponse')
    );
  });

  it('refreshes a nested task card when its grandchild session streams', async () => {
    const { manager, storage, store } = await createTaskManager(
      vi.fn<NonNullable<SessionManagerConfig['fetchSnapshotPage']>>()
    );
    const parentMessage: StoredMessage = {
      ...rootAssistantMessage(),
      parts: [taskPartForSession('prt-task-nested', CHILD_SESSION)],
    };
    const getChildMessages = vi.fn((sessionId: string) =>
      store.get(manager.atoms.childMessages)(sessionId)
    );
    const onOpenChildSession = vi.fn<(sessionId: string, title: string) => void>();
    const renderMessage = () =>
      createElement(
        JotaiProvider,
        { store },
        createElement(
          SessionManagerContext.Provider,
          { value: manager },
          createElement(ChildSessionMessage, {
            message: parentMessage,
            depth: 0,
            getChildMessages,
            renderPart: () => null,
            onOpenChildSession,
          })
        )
      );
    const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
    await act(async () => {
      await Promise.resolve();
      ref.current = TestRenderer.create(renderMessage());
    });
    const renderer = ref.current;
    if (!renderer) {
      throw new Error('renderer was not created');
    }
    mountedCards.push(renderer);

    expect(textValues(renderer.root)).toContain(i18n.t('agentChat.partDetail.thinking'));

    await act(async () => {
      seedChildMessage({
        storage,
        sessionId: CHILD_SESSION,
        messageId: 'msg-grandchild',
        text: 'grandchild streaming',
        eventTime: 200,
      });
      await Promise.resolve();
    });

    expect(textValues(renderer.root)).toContain(i18n.t('agentChat.computeStatus.writingResponse'));
    expect(textValues(renderer.root)).not.toContain(i18n.t('agentChat.partDetail.thinking'));
  });

  it('does not subscribe a task card without a child session id', async () => {
    const childB = 'ses-child-b' as KiloSessionId;
    const { manager, storage, store } = await createTaskManager(
      vi.fn<NonNullable<SessionManagerConfig['fetchSnapshotPage']>>()
    );
    seedChildMessage({
      storage,
      sessionId: childB,
      messageId: 'msg-child-b',
      text: 'child b',
      eventTime: 200,
    });
    const pending = observablePart(taskPart('pending'));
    const getChildMessages = vi.fn((sessionId: string) =>
      store.get(manager.atoms.childMessages)(sessionId)
    );

    await renderLiveCards(manager, store, [
      { id: pending.part.id, part: pending.part, getChildMessages },
    ]);
    pending.reset();

    await act(async () => {
      updateChildMessageText({
        storage,
        sessionId: childB,
        messageId: 'msg-child-b',
        text: 'child b update',
        eventTime: 300,
      });
      await Promise.resolve();
    });

    expect(pending.reads()).toBe(0);
    expect(getChildMessages).not.toHaveBeenCalled();
  });
});

describe('ChildSessionSection live task status', () => {
  it('shows a pending task as pending and a running task as running, never completed', async () => {
    const { storage } = await createTaskManager(
      vi.fn<NonNullable<SessionManagerConfig['fetchSnapshotPage']>>()
    );

    feedTaskPart(storage, taskPart('pending'), 100);
    const pendingRenderer = await renderCard(storedTaskPart(storage));
    expect(statusBadge(pendingRenderer.root).props.children).toBe(i18n.t('common.pending'));
    expect(findByType(pendingRenderer.root, 'SpinningIcon')).toHaveLength(1);
    expect(textValues(pendingRenderer.root)).not.toContain(i18n.t('common.completed'));

    feedTaskPart(storage, taskPart('running'), LIVE_RUNNING_AT);
    expect(storedTaskPart(storage).state.status).toBe('running');
    const runningRenderer = await renderCard(storedTaskPart(storage));
    expect(statusBadge(runningRenderer.root).props.children).toBe(i18n.t('common.running'));
    expect(statusBadge(runningRenderer.root).props.className).toContain('text-info');
    expect(findByType(runningRenderer.root, 'SpinningIcon')).toHaveLength(1);
    expect(textValues(runningRenderer.root)).toContain(i18n.t('agentChat.partDetail.thinking'));
    expect(textValues(runningRenderer.root)).not.toContain(i18n.t('common.completed'));
  });

  it('cannot be flipped to completed by a stale or unordered terminal replay', async () => {
    const { storage } = await createTaskManager(
      vi.fn<NonNullable<SessionManagerConfig['fetchSnapshotPage']>>()
    );

    feedTaskPart(storage, taskPart('running'), LIVE_RUNNING_AT);

    // A snapshot/replay re-delivery of an older terminal: its settle time
    // predates the live running update, so the store drops it.
    feedTaskPart(storage, taskPart('completed', STALE_SETTLED_AT), STALE_SETTLED_AT);
    expect(storedTaskPart(storage).state.status).toBe('running');

    // A terminal with no ordering evidence at all must not replace live state.
    feedTaskPart(storage, taskPart('completed', STALE_SETTLED_AT));
    expect(storedTaskPart(storage).state.status).toBe('running');

    const renderer = await renderCard(storedTaskPart(storage));
    expect(statusBadge(renderer.root).props.children).toBe(i18n.t('common.running'));
    expect(findByType(renderer.root, 'SpinningIcon')).toHaveLength(1);
    expect(textValues(renderer.root)).not.toContain(i18n.t('common.completed'));

    // The guard must not swallow a terminal that really does postdate the run.
    feedTaskPart(storage, taskPart('completed', FRESH_SETTLED_AT), FRESH_SETTLED_AT);
    expect(storedTaskPart(storage).state.status).toBe('completed');
    const settledRenderer = await renderCard(storedTaskPart(storage));
    expect(statusBadge(settledRenderer.root).props.children).toBe(i18n.t('common.completed'));
    expect(findByType(settledRenderer.root, 'SpinningIcon')).toHaveLength(0);
  });

  it('renders a terminal error as the destructive error badge, never completed', async () => {
    const { storage } = await createTaskManager(
      vi.fn<NonNullable<SessionManagerConfig['fetchSnapshotPage']>>()
    );

    feedTaskPart(storage, taskPart('running'), LIVE_RUNNING_AT);
    feedTaskPart(storage, taskPart('error', FRESH_SETTLED_AT), FRESH_SETTLED_AT);

    expect(storedTaskPart(storage).state.status).toBe('error');
    const renderer = await renderCard(storedTaskPart(storage));
    expect(statusBadge(renderer.root).props.children).toBe(i18n.t('common.failed'));
    expect(statusBadge(renderer.root).props.className).toContain('text-destructive');
    expect(findByType(renderer.root, 'AnimatedView')[0]?.props.style).toEqual({
      borderStartWidth: 2,
      borderStartColor: '#BE4E3F',
    });
    expect(findByType(renderer.root, 'SpinningIcon')).toHaveLength(0);
    expect(textValues(renderer.root)).not.toContain(i18n.t('common.completed'));
  });

  it('keeps a running task live when no terminal event ever arrives', async () => {
    const { storage } = await createTaskManager(
      vi.fn<NonNullable<SessionManagerConfig['fetchSnapshotPage']>>()
    );

    feedTaskPart(storage, taskPart('pending'), 100);
    feedTaskPart(storage, taskPart('running'), LIVE_RUNNING_AT);

    // No terminal event: the card has no local completion inference to fall
    // back on, and there is no card-without-part state to show instead.
    const renderer = await renderCard(storedTaskPart(storage));
    expect(statusBadge(renderer.root).props.children).toBe(i18n.t('common.running'));
    expect(findByType(renderer.root, 'SpinningIcon')).toHaveLength(1);
    expect(textValues(renderer.root)).not.toContain(i18n.t('common.completed'));
  });

  it('survives a page replay while running and then a re-applied stale terminal', async () => {
    const fetchChildPage = vi
      .fn<NonNullable<SessionManagerConfig['fetchSnapshotPage']>>()
      .mockResolvedValueOnce(childPage(taskPart('running')));
    const { manager, storage } = await createTaskManager(fetchChildPage);

    feedTaskPart(storage, taskPart('running'), LIVE_RUNNING_AT);

    // Reopen: the manager replays a page through `replayChildMessages`. The
    // page re-delivers the running part with no event time of its own, so the
    // live ordering evidence has to survive it.
    await manager.hydrateChildSession(CHILD_SESSION);
    expect(fetchChildPage).toHaveBeenCalledTimes(1);
    expect(storedTaskPart(storage).state.status).toBe('running');

    // The stale terminal event arrives (again) after the replay.
    feedTaskPart(storage, taskPart('completed', STALE_SETTLED_AT), STALE_SETTLED_AT);
    expect(storedTaskPart(storage).state.status).toBe('running');

    const renderer = await renderCard(storedTaskPart(storage));
    expect(statusBadge(renderer.root).props.children).toBe(i18n.t('common.running'));
    expect(findByType(renderer.root, 'SpinningIcon')).toHaveLength(1);
    expect(textValues(renderer.root)).not.toContain(i18n.t('common.completed'));
  });

  it('drops a stale terminal carried by the replayed page itself', async () => {
    const fetchChildPage = vi
      .fn<NonNullable<SessionManagerConfig['fetchSnapshotPage']>>()
      .mockResolvedValueOnce(childPage(taskPart('completed', STALE_SETTLED_AT)));
    const { manager, storage } = await createTaskManager(fetchChildPage);

    feedTaskPart(storage, taskPart('running'), LIVE_RUNNING_AT);
    await manager.hydrateChildSession(CHILD_SESSION);

    expect(storedTaskPart(storage).state.status).toBe('running');
    const renderer = await renderCard(storedTaskPart(storage));
    expect(statusBadge(renderer.root).props.children).toBe(i18n.t('common.running'));
    expect(textValues(renderer.root)).not.toContain(i18n.t('common.completed'));
  });
});

// The card shows the SDK status as a word. A translated card must not carry an
// English enum token in the badge or in the spoken card label, so each locale's
// catalog copy is what both surfaces read.
describe.each(['de', 'km'] as const)('ChildSessionSection status copy in %s', tag => {
  beforeEach(async () => {
    await i18n.changeLanguage(tag);
  });

  afterEach(async () => {
    await i18n.changeLanguage('en');
  });

  it.each([
    ['pending', 'common.pending'],
    ['running', 'common.running'],
    ['completed', 'common.completed'],
    ['error', 'common.failed'],
  ] as const)(
    'shows the catalog word for %s in the badge and the card label',
    async (status, key) => {
      const renderer = await renderCard(taskPart(status));
      const button = findByType(renderer.root, 'Pressable')[0];
      if (!button) {
        throw new Error('card button was not rendered');
      }
      const expected = i18n.t(key);

      expect(statusBadge(renderer.root).props.children).toBe(expected);
      expect(button.props.accessibilityLabel).toContain(expected);
      expect(button.props.accessibilityLabel).not.toContain(status);
      expect(textValues(renderer.root)).not.toContain(status);
    }
  );
});

// At the display-depth cap the row is a status, not a permission: it paints the
// catalog's own sentence about the depth that was reached.
describe('ChildSessionSection model label invalidation', () => {
  const options = [
    {
      id: 'kilo/model',
      name: 'Catalog Model',
      displayId: 'model',
      variants: [],
      isPreferred: false,
      showGatewayMetadata: false,
      provider: { id: 'kilo', name: 'Kilo' },
      modelRef: { providerID: 'kilo', modelID: 'model' },
    },
    {
      id: 'anthropic/claude',
      name: 'Anthropic Model',
      displayId: 'claude',
      variants: [],
      isPreferred: false,
      showGatewayMetadata: false,
      provider: { id: 'anthropic', name: 'Anthropic' },
      modelRef: { providerID: 'anthropic', modelID: 'claude' },
    },
    {
      id: 'openai/gpt',
      name: 'OpenAI Model',
      displayId: 'gpt',
      variants: [],
      isPreferred: false,
      showGatewayMetadata: false,
      provider: { id: 'openai', name: 'OpenAI' },
      modelRef: { providerID: 'openai', modelID: 'gpt' },
    },
  ];

  function stepFinish(id: string, providerID: string, modelID: string): Part {
    return {
      id,
      sessionID: 'ses-1',
      messageID: 'msg-model',
      type: 'step-finish',
      reason: 'stop',
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      model: { providerID, modelID },
    } as unknown as Part;
  }

  function assistantWith(parts: Part[]): StoredMessage {
    return {
      info: {
        id: 'msg-model',
        sessionID: 'ses-1',
        role: 'assistant',
        time: { created: 1 },
        parentID: 'msg-user',
        modelID: 'claude',
        providerID: 'anthropic',
        mode: 'code',
        agent: 'build',
        path: { cwd: '/', root: '/' },
        cost: 0,
        tokens: { total: 0, input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      },
      parts,
    };
  }

  it('updates the live label when a routed part is replaced or removed', async () => {
    const part = taskPartForSession('prt-live-model', CHILD_SESSION);
    const text: Part = {
      id: 'text-1',
      sessionID: 'ses-1',
      messageID: 'msg-model',
      type: 'text',
      text: 'hello',
    };
    const render = (childMessages: StoredMessage[]) =>
      createElement(ChildSessionSection, {
        part,
        childMessages,
        modelOptions: options,
        onOpenChildSession: vi.fn<() => void>(),
      });
    const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
    await act(async () => {
      await Promise.resolve();
      ref.current = TestRenderer.create(
        render([assistantWith([text, stepFinish('sf-1', 'kilo', 'model')])])
      );
    });
    const renderer = ref.current;
    if (!renderer) {
      throw new Error('renderer was not created');
    }
    mountedCards.push(renderer);
    const label = () => findByType(renderer.root, 'ChildSessionModelLabel')[0];

    expect(label()?.props.modelLabel).toBe('Catalog Model');

    await act(async () => {
      renderer.update(render([assistantWith([text, stepFinish('sf-2', 'openai', 'gpt')])]));
      await Promise.resolve();
    });
    expect(label()?.props.modelLabel).toBe('OpenAI Model');

    await act(async () => {
      renderer.update(render([assistantWith([text])]));
      await Promise.resolve();
    });
    expect(label()?.props.modelLabel).toBe('Anthropic Model');
  });
});

describe('ChildSessionMessage nesting-depth status', () => {
  afterEach(async () => {
    await i18n.changeLanguage('en');
  });

  it.each(['en', 'te'] as const)('paints the %s depth sentence at the cap', async tag => {
    await i18n.changeLanguage(tag);
    const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
    act(() => {
      ref.current = TestRenderer.create(
        createElement(ChildSessionMessage, {
          message: assistantMessage('deep'),
          depth: 5,
          getChildMessages: () => [],
          renderPart: () => null,
          onOpenChildSession: vi.fn<() => void>(),
        })
      );
    });
    const renderer = ref.current;
    if (!renderer) {
      throw new Error('renderer was not created');
    }
    expect(textValues(renderer.root)).toContain(i18n.t('agentChat.childSession.maxNestingDepth'));
    act(() => {
      renderer.unmount();
    });
  });
});
