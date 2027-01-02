/* eslint-disable max-lines -- the sheet surface, hydration states, and incremental transcript derivation share one mounted harness */
import { createElement } from 'react';
import { act } from '@/test/renderer';
import { describe, expect, it, vi } from 'vitest';

import {
  buildProps,
  errorState,
  findByTestID,
  host,
  invalidDataState,
  makeAssistantMessage,
  reactNativeMock,
  readyState,
  renderSheet,
  retryableState,
  retryButton,
  safeAreaMock,
  sheet,
  textValues,
  tooLargeState,
  updateSheet,
} from './child-session-sheet-test-helpers';
import { QueryError } from '@/components/query-error';
import { i18n } from '@/i18n';
import { type StoredMessage } from '@kilocode/cloud-agent-sdk';

import { type SessionModelOption } from '@/lib/hooks/use-session-model-options';
import { ChildSessionMessage, type RenderPartFn } from './child-session-section';
import { ChildSessionModelLabel } from './child-session-model-label';
import { deriveChildSessionSheetMessageSnapshot } from './child-session-sheet-memo';
import { createChildSessionModelResolver, getChildSessionModelLabel } from './child-session-model';
import { partRendersContent } from './message-visibility';
import { resolveMessageDisplayModel } from './message-model-label';

vi.mock('@/components/agents/session-detail-skeleton', () => ({
  SessionSkeletonMessages: 'SessionSkeletonMessages',
}));

vi.mock('@/components/centered-state', () => ({ CenteredState: 'CenteredState' }));
vi.mock('@/components/centered-state-surface', () => ({ StateSurface: 'View' }));
vi.mock('@/components/ui/activity-indicator', () => ({ ActivityIndicator: 'ActivityIndicator' }));
vi.mock('@/components/ui/refresh-control', () => ({ RefreshControl: 'RefreshControl' }));
vi.mock('@/components/agents/use-message-copy', () => ({
  useMessageCopy: () => ({ copyMessage: vi.fn() }),
  performCopy: vi.fn(),
}));

describe('ChildSessionSheet title layout', () => {
  it.each([
    {
      state: 'loading',
      hydrationState: { status: 'loading' } as const,
      messages: [],
      sessionError: null,
      expectedText: i18n.t('agentChat.childSessionSheet.loading'),
      retryCount: 0,
    },
    {
      state: 'ready',
      hydrationState: readyState,
      messages: [makeAssistantMessage()],
      sessionError: null,
      expectedText: 'child text',
      retryCount: 0,
    },
    {
      state: 'empty',
      hydrationState: readyState,
      messages: [],
      sessionError: null,
      expectedText: i18n.t('agentChat.childSessionSheet.noMessages'),
      retryCount: 0,
    },
    {
      state: 'retryable error',
      hydrationState: errorState,
      messages: [],
      sessionError: null,
      expectedText: i18n.t('agentChat.session.connectionTrouble'),
      retryCount: 1,
    },
    // A typed retryable read failure names the outage in the sheet's own
    // sub-agent wording, not the sentence the transport forwarded, and keeps
    // its Retry.
    {
      state: 'retryable history failure',
      hydrationState: retryableState,
      messages: [],
      sessionError: null,
      expectedText: i18n.t('agentChat.childSessionSheet.historyTemporarilyUnavailable'),
      retryCount: 1,
    },
    // A terminal kind names what cannot be read and offers no Retry: the same
    // read answers the same way every time.
    {
      state: 'too large history failure',
      hydrationState: tooLargeState,
      messages: [],
      sessionError: null,
      expectedText: i18n.t('agentChat.childSessionSheet.historyTooLarge'),
      retryCount: 0,
    },
    {
      state: 'invalid history failure',
      hydrationState: invalidDataState,
      messages: [],
      sessionError: null,
      expectedText: i18n.t('agentChat.childSessionSheet.historyUnavailable'),
      retryCount: 0,
    },
    {
      state: 'terminal error',
      hydrationState: readyState,
      messages: [],
      sessionError: 'Runtime failure',
      expectedText: i18n.t('agentChat.messageFailure.assistantFailed'),
      retryCount: 0,
    },
  ])('keeps the selected title wrapped during $state', async state => {
    const props = {
      ...buildProps({
        getChildMessages: () => state.messages,
        hydrationState: state.hydrationState,
      }),
      title: 'Inspect performance child 01',
      sessionError: state.sessionError,
    };
    const renderer = await renderSheet(props);
    const header = host(renderer.root, 'SheetHeader');

    expect(header.props).toMatchObject({ title: 'Inspect performance child 01' });
    expect(header.props.onDone).toBe(props.onClose);
    expect(textValues(renderer.root)).toContain(state.expectedText);
    expect(renderer.root.findAll(node => Object.is(node.type, 'CenteredState'))).toHaveLength(
      state.messages.length === 0 ? 1 : 0
    );
    expect(
      renderer.root.findAll(
        node => (node.type as string) === 'Pressable' && node.props.accessibilityLabel === 'Retry'
      )
    ).toHaveLength(state.retryCount);
  });
});

function modelOption(name: string): SessionModelOption {
  return {
    id: 'kilo/model',
    name,
    displayId: 'model',
    variants: [],
    isPreferred: false,
    showGatewayMetadata: false,
    provider: { id: 'kilo', name: 'Kilo' },
    modelRef: { providerID: 'kilo', modelID: 'model' },
  };
}

describe('deriveChildSessionSheetMessageSnapshot', () => {
  it('keeps rowMessages identity across invisible tail updates and matches full filtering', () => {
    const visible = makeAssistantMessage('m1', 'child text');
    const hidden = makeAssistantMessage('m2', '');
    const options = [modelOption('First')];
    const resolver = createChildSessionModelResolver();
    const first = deriveChildSessionSheetMessageSnapshot(
      null,
      {
        sessionId: 'child-1',
        messages: [visible, hidden],
        modelOptions: options,
      },
      resolver
    );
    expect(first.rowMessages).toEqual([visible]);

    const hiddenUpdated = makeAssistantMessage('m2', '   ');
    const second = deriveChildSessionSheetMessageSnapshot(
      first,
      {
        sessionId: 'child-1',
        messages: [visible, hiddenUpdated],
        modelOptions: options,
      },
      resolver
    );
    expect(second.rowMessages).toBe(first.rowMessages);
    expect(second.rowMessages).toEqual([visible]);
    expect(second.modelLabel).toBe('First');

    const visibleUpdated = makeAssistantMessage('m1', 'child text updated');
    const third = deriveChildSessionSheetMessageSnapshot(
      second,
      {
        sessionId: 'child-1',
        messages: [visibleUpdated, hiddenUpdated],
        modelOptions: options,
      },
      resolver
    );
    expect(third.rowMessages).not.toBe(second.rowMessages);
    expect(third.rowMessages).toEqual([visibleUpdated]);
    expect(third.modelLabel).toBe('First');

    // A fresh array of the same rows (what the manager getter returns) reuses
    // the snapshot instead of re-running alignment and allocating new arrays.
    const equalFreshArray = deriveChildSessionSheetMessageSnapshot(
      third,
      {
        sessionId: 'child-1',
        messages: [visibleUpdated, hiddenUpdated],
        modelOptions: options,
      },
      resolver
    );
    expect(equalFreshArray).toBe(third);
  });

  it('matches full filtering and model labels across prepends, appends, session switches, and model option changes', () => {
    const optionsA = [modelOption('First')];
    const optionsB = [modelOption('Second')];
    const resolver = createChildSessionModelResolver();
    const base = makeAssistantMessage('m2', 'child text');
    const first = deriveChildSessionSheetMessageSnapshot(
      null,
      {
        sessionId: 'child-1',
        messages: [base],
        modelOptions: optionsA,
      },
      resolver
    );

    const olderHidden = makeAssistantMessage('m0', '');
    const prepended = deriveChildSessionSheetMessageSnapshot(
      first,
      {
        sessionId: 'child-1',
        messages: [olderHidden, base],
        modelOptions: optionsA,
      },
      resolver
    );
    expect(prepended.rowMessages).toBe(first.rowMessages);
    expect(prepended.rowMessages).toEqual([base]);
    expect(prepended.modelLabel).toBe('First');

    const olderVisible = makeAssistantMessage('m0v', 'older text');
    const prependedVisible = deriveChildSessionSheetMessageSnapshot(
      first,
      {
        sessionId: 'child-1',
        messages: [olderVisible, base],
        modelOptions: optionsA,
      },
      resolver
    );
    expect(prependedVisible.rowMessages).toEqual([olderVisible, base]);
    expect(prependedVisible.modelLabel).toBe('First');

    const appended = makeAssistantMessage('m3', 'appended text');
    const appendedSnapshot = deriveChildSessionSheetMessageSnapshot(
      prepended,
      {
        sessionId: 'child-1',
        messages: [olderHidden, base, appended],
        modelOptions: optionsA,
      },
      resolver
    );
    expect(appendedSnapshot.rowMessages).toEqual([base, appended]);
    expect(appendedSnapshot.modelLabel).toBe('First');

    const switched = deriveChildSessionSheetMessageSnapshot(
      appendedSnapshot,
      {
        sessionId: 'child-2',
        messages: [olderHidden, base, appended],
        modelOptions: optionsA,
      },
      resolver
    );
    expect(switched.rowMessages).toEqual([base, appended]);
    expect(switched.modelLabel).toBe('First');

    const optionsChanged = deriveChildSessionSheetMessageSnapshot(
      switched,
      {
        sessionId: 'child-2',
        messages: [olderHidden, base, appended],
        modelOptions: optionsB,
      },
      resolver
    );
    expect(optionsChanged.rowMessages).toBe(switched.rowMessages);
    expect(optionsChanged.modelLabel).toBe('Second');
  });

  function assertMatchesFullDerivation(
    snapshot: ReturnType<typeof deriveChildSessionSheetMessageSnapshot>,
    input: {
      sessionId: string;
      messages: StoredMessage[];
      modelOptions?: SessionModelOption[];
    }
  ): void {
    const { sessionId, messages, modelOptions } = input;
    const visible = messages.map(message => message.parts.some(partRendersContent));
    const rowMessages = messages.filter((_, index) => visible[index]);
    let modelSource: StoredMessage | null = null;
    let modelSourceIndex = -1;
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index];
      if (message && resolveMessageDisplayModel(message) !== null) {
        modelSource = message;
        modelSourceIndex = index;
        break;
      }
    }
    const modelLabel =
      modelSource === null ? null : getChildSessionModelLabel([modelSource], modelOptions ?? []);
    expect(snapshot.sessionId).toBe(sessionId);
    expect(snapshot.visible).toEqual(visible);
    expect(snapshot.rowMessages).toEqual(rowMessages);
    expect(snapshot.modelSource).toBe(modelSource);
    expect(snapshot.modelSourceIndex).toBe(modelSourceIndex);
    expect(snapshot.modelOptions).toBe(modelOptions);
    expect(snapshot.modelLabel).toBe(modelLabel);
  }

  function withoutDisplayModel(message: StoredMessage): StoredMessage {
    if (message.info.role !== 'assistant') {
      return message;
    }
    return {
      ...message,
      info: { ...message.info, modelID: '', providerID: '' },
    };
  }

  it('matches full derivation across every transcript update shape', () => {
    const optionsA = [modelOption('First')];
    const optionsB = [modelOption('Second')];
    const m1 = makeAssistantMessage('m1', 'first');
    const m2 = makeAssistantMessage('m2', '');
    const m3 = makeAssistantMessage('m3', 'third');

    const makeUpdate =
      (
        modelOptions: SessionModelOption[],
        resolver: ReturnType<typeof createChildSessionModelResolver>
      ) =>
      (
        previous: ReturnType<typeof deriveChildSessionSheetMessageSnapshot> | null,
        sessionId: string,
        messages: StoredMessage[]
      ) => {
        const input = { sessionId, messages, modelOptions };
        const snapshot = deriveChildSessionSheetMessageSnapshot(previous, input, resolver);
        assertMatchesFullDerivation(snapshot, input);
        return snapshot;
      };
    const sequenceResolver = createChildSessionModelResolver();
    const update = makeUpdate(optionsA, sequenceResolver);
    const updateWithOptionsB = makeUpdate(optionsB, createChildSessionModelResolver());

    const first = update(null, 'child-1', [m1, m2]);
    expect(update(first, 'child-1', [m1, m2])).toBe(first);
    expect(
      deriveChildSessionSheetMessageSnapshot(
        first,
        {
          sessionId: 'child-1',
          messages: [m1, m2],
          modelOptions: optionsA,
        },
        sequenceResolver
      )
    ).toBe(first);

    const tailHiddenChanged = update(first, 'child-1', [m1, makeAssistantMessage('m2b', '   ')]);
    const tailVisibleChanged = update(tailHiddenChanged, 'child-1', [
      m1,
      makeAssistantMessage('m2c', 'second'),
    ]);
    const appendedVisible = update(tailVisibleChanged, 'child-1', [
      m1,
      makeAssistantMessage('m2c', 'second'),
      m3,
    ]);
    const appendedHidden = update(appendedVisible, 'child-1', [
      m1,
      makeAssistantMessage('m2c', 'second'),
      m3,
      makeAssistantMessage('m4', ''),
    ]);
    const prependedHidden = update(appendedHidden, 'child-1', [
      makeAssistantMessage('m0', ''),
      m1,
      makeAssistantMessage('m2c', 'second'),
      m3,
      makeAssistantMessage('m4', ''),
    ]);
    const prependedVisible = update(prependedHidden, 'child-1', [
      makeAssistantMessage('m0v', 'older'),
      makeAssistantMessage('m0', ''),
      m1,
      makeAssistantMessage('m2c', 'second'),
      m3,
      makeAssistantMessage('m4', ''),
    ]);
    const middleEdited = update(prependedVisible, 'child-1', [
      makeAssistantMessage('m0v', 'older'),
      makeAssistantMessage('m0', ''),
      m1,
      makeAssistantMessage('m2d', 'second edit'),
      m3,
      makeAssistantMessage('m4', ''),
    ]);
    const middleDeleted = update(middleEdited, 'child-1', [
      makeAssistantMessage('m0v', 'older'),
      makeAssistantMessage('m0', ''),
      m1,
      m3,
      makeAssistantMessage('m4', ''),
    ]);
    update(middleDeleted, 'child-1', [
      makeAssistantMessage('m0e', ''),
      makeAssistantMessage('m0v', 'older'),
      makeAssistantMessage('m0', ''),
      m1,
      m3,
      makeAssistantMessage('m4', ''),
      makeAssistantMessage('m5e', ''),
    ]);

    const modeled = update(null, 'child-2', [
      makeAssistantMessage('a1', 'a1'),
      makeAssistantMessage('a2', 'a2'),
    ]);
    const modelLost = update(modeled, 'child-2', [
      makeAssistantMessage('a1', 'a1'),
      withoutDisplayModel(makeAssistantMessage('a2', 'a2')),
    ]);
    expect(modelLost.modelSource).toBe(modelLost.messages[0]);

    const optionsChanged = updateWithOptionsB(modelLost, 'child-2', [...modelLost.messages]);
    expect(optionsChanged.modelLabel).toBe('Second');

    updateWithOptionsB(optionsChanged, 'child-3', [...optionsChanged.messages]);
  });

  it('bounds transcript index reads and changed visibility during streaming updates', () => {
    const total = 128;
    const messages: StoredMessage[] = [];
    for (let index = 0; index < total; index += 1) {
      messages.push(makeAssistantMessage(`m${index}`, index === total - 1 ? '' : `text ${index}`));
    }
    const options = [modelOption('First')];
    const resolver = createChildSessionModelResolver();
    const previousReads = { indexReads: 0 };
    const initialProxy = new Proxy(messages, {
      get(target, property, receiver) {
        if (typeof property === 'string' && /^\d+$/.test(property)) {
          previousReads.indexReads += 1;
        }
        return Reflect.get(target, property, receiver);
      },
    });
    const initial = deriveChildSessionSheetMessageSnapshot(
      null,
      {
        sessionId: 'child-1',
        messages: initialProxy,
        modelOptions: options,
      },
      resolver
    );

    const nextMessages = [...messages];
    nextMessages[total - 1] = makeAssistantMessage('m-last', '   ');
    const nextReads = { indexReads: 0 };
    const nextProxy = new Proxy(nextMessages, {
      get(target, property, receiver) {
        if (typeof property === 'string' && /^\d+$/.test(property)) {
          nextReads.indexReads += 1;
        }
        return Reflect.get(target, property, receiver);
      },
    });
    previousReads.indexReads = 0;
    const updated = deriveChildSessionSheetMessageSnapshot(
      initial,
      {
        sessionId: 'child-1',
        messages: nextProxy,
        modelOptions: options,
      },
      resolver
    );

    expect(updated.rowMessages).toBe(initial.rowMessages);
    expect(nextReads.indexReads).toBeLessThan(2 * nextMessages.length);
    expect(previousReads.indexReads).toBeLessThan(2 * messages.length);
  });

  it('re-evaluates visibility only for messages in the changed window', () => {
    const visibilityReads = new Map<string, number>();
    const tracked = (id: string, text: string): StoredMessage => {
      const message = makeAssistantMessage(id, text);
      const parts = message.parts;
      visibilityReads.set(id, 0);
      Object.defineProperty(message, 'parts', {
        configurable: true,
        enumerable: true,
        get() {
          visibilityReads.set(id, (visibilityReads.get(id) ?? 0) + 1);
          return parts;
        },
      });
      return message;
    };
    const first = tracked('m1', 'first');
    const middle = tracked('m2', 'middle');
    const last = tracked('m3', 'last');
    const options = [modelOption('First')];
    const resolver = createChildSessionModelResolver();
    const initial = deriveChildSessionSheetMessageSnapshot(
      null,
      {
        sessionId: 'child-1',
        messages: [first, middle, last],
        modelOptions: options,
      },
      resolver
    );
    for (const id of ['m1', 'm2', 'm3']) {
      visibilityReads.set(id, 0);
    }
    const changed = tracked('m2b', 'middle updated');
    const updated = deriveChildSessionSheetMessageSnapshot(
      initial,
      {
        sessionId: 'child-1',
        messages: [first, changed, last],
        modelOptions: options,
      },
      resolver
    );

    expect(updated.rowMessages).toEqual([first, changed, last]);
    expect(visibilityReads.get('m1')).toBe(0);
    expect(visibilityReads.get('m3')).toBe(0);
    expect(visibilityReads.get('m2b')).toBeGreaterThan(0);
  });
});

describe('ChildSessionSheet mounted', () => {
  it('updates the model row when the source message routed model changes or is removed', async () => {
    const catalog: SessionModelOption[] = [
      modelOption('Catalog Model'),
      {
        ...modelOption('Anthropic Model'),
        id: 'anthropic/claude',
        name: 'Anthropic Model',
        modelRef: { providerID: 'anthropic', modelID: 'claude' },
        provider: { id: 'anthropic', name: 'Anthropic' },
      },
      {
        ...modelOption('OpenAI Model'),
        id: 'openai/gpt',
        name: 'OpenAI Model',
        modelRef: { providerID: 'openai', modelID: 'gpt' },
        provider: { id: 'openai', name: 'OpenAI' },
      },
    ];
    const textPart = {
      id: 'text-m1',
      sessionID: 'child-1',
      messageID: 'm1',
      type: 'text' as const,
      text: 'child text',
    };
    const info = {
      ...makeAssistantMessage().info,
      providerID: 'anthropic',
      modelID: 'claude',
    };
    const messageWith = (routed: { providerID: string; modelID: string } | null) => ({
      info,
      parts: [
        textPart,
        ...(routed
          ? [
              {
                id: `finish-${routed.modelID}`,
                sessionID: 'child-1',
                messageID: 'm1',
                type: 'step-finish' as const,
                reason: 'stop' as const,
                cost: 0,
                tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
                model: routed,
              } as unknown as StoredMessage['parts'][number],
            ]
          : []),
      ],
    });
    let messages: StoredMessage[] = [messageWith({ providerID: 'kilo', modelID: 'model' })];
    const props = {
      ...buildProps({
        getChildMessages: () => messages,
        hydrationState: readyState,
      }),
      modelOptions: catalog,
    };
    const renderer = await renderSheet(props);
    const label = () => renderer.root.findAllByType(ChildSessionModelLabel)[0];

    expect(label()?.props.modelLabel).toBe('Catalog Model');

    messages = [messageWith({ providerID: 'openai', modelID: 'gpt' })];
    await updateSheet(renderer, props);
    expect(label()?.props.modelLabel).toBe('OpenAI Model');

    messages = [messageWith(null)];
    await updateSheet(renderer, props);
    expect(label()?.props.modelLabel).toBe('Anthropic Model');
  });
  it.each([true, false])(
    'passes the child live state %s to its message parts',
    async isStreaming => {
      const renderPart = vi.fn(() => null);
      const renderer = await renderSheet({
        ...buildProps({
          getChildMessages: () => [makeAssistantMessage()],
          hydrationState: readyState,
        }),
        isStreaming,
        renderPart,
      });
      expect(renderPart).toHaveBeenCalledWith(expect.objectContaining({ isStreaming }));
      act(() => {
        renderer.unmount();
      });
    }
  );

  it('keeps the wrapped title, live rows, and Retry through hydration recovery', async () => {
    const messages = [makeAssistantMessage()];
    const props = buildProps({
      getChildMessages: () => messages,
      hydrationState: { status: 'loading' },
    });
    const renderer = await renderSheet(props);
    const list = host(renderer.root, 'FlashList');
    const header = host(renderer.root, 'SheetHeader');

    await updateSheet(renderer, { ...props, hydrationState: errorState });

    expect(textValues(renderer.root)).toContain('child text');
    expect(renderer.root.findAllByType(QueryError)).toHaveLength(1);
    expect(renderer.root.findAllByType(QueryError)[0]?.props.placement).toBe('top');
    expect(renderer.root.findAll(node => Object.is(node.type, 'CenteredState'))).toHaveLength(0);
    expect(textValues(renderer.root)).toContain(i18n.t('agentChat.session.connectionTrouble'));
    expect(retryButton(renderer.root).props.accessibilityState).toEqual({
      disabled: false,
      busy: false,
    });
    expect(host(renderer.root, 'FlashList')).toBe(list);

    await updateSheet(renderer, props);

    expect(host(renderer.root, 'SheetHeader')).toBe(header);
    expect(header.props).toMatchObject({ title: props.title });
    expect(textValues(renderer.root)).toEqual(
      expect.arrayContaining(['child text', i18n.t('agentChat.session.connectionTrouble')])
    );
    expect(retryButton(renderer.root).props.accessibilityState).toEqual({
      disabled: true,
      busy: true,
    });
    expect(host(renderer.root, 'FlashList')).toBe(list);

    await updateSheet(renderer, { ...props, hydrationState: readyState });

    expect(host(renderer.root, 'SheetHeader')).toBe(header);
    expect(header.props).toMatchObject({ title: props.title });
    expect(renderer.root.findAllByType(QueryError)).toHaveLength(0);
    expect(host(renderer.root, 'FlashList')).toBe(list);
  });
  it('renders the model row when child messages carry model data', async () => {
    const messages = [makeAssistantMessage()];
    const renderer = await renderSheet(
      buildProps({
        getChildMessages: () => messages,
        hydrationState: readyState,
      })
    );

    const labels = renderer.root.findAllByType(ChildSessionModelLabel);
    expect(labels).toHaveLength(1);
    expect(labels[0]?.props).toMatchObject({ modelLabel: 'Test Model' });

    const a11yNodes = renderer.root.findAll(
      node => node.props.accessibilityLabel === 'Model: Test Model'
    );
    expect(a11yNodes).toHaveLength(1);
  });

  it('keeps list item and footer callbacks stable when sheet state updates', async () => {
    const messages = [makeAssistantMessage()];
    const props = buildProps({
      getChildMessages: () => messages,
      hydrationState: readyState,
    });
    const renderer = await renderSheet(props);
    const list = host(renderer.root, 'FlashList');
    const data = list.props.data;
    const keyExtractor = list.props.keyExtractor;
    const renderItem = list.props.renderItem;
    const footer = list.props.ListFooterComponent;

    await updateSheet(renderer, {
      ...props,
      title: 'Updated subagent',
      // Production passes an inline renderer and a manager getter whose
      // identity churns on child projections; neither may recreate renderItem.
      renderPart: ({ part }) =>
        part.type === 'text' ? createElement('Text', null, part.text) : null,
      getIndicatorMessages: () => [...messages],
    });

    const updatedList = host(renderer.root, 'FlashList');
    expect(updatedList.props.data).toBe(data);
    expect(updatedList.props.keyExtractor).toBe(keyExtractor);
    expect(updatedList.props.renderItem).toBe(renderItem);
    expect(updatedList.props.ListFooterComponent).toBe(footer);
  });

  it('keeps mounted row callbacks stable and forwards them to the latest props', async () => {
    const messages = [makeAssistantMessage()];
    const initialRenderPart = vi.fn<RenderPartFn>(() => null);
    const nextRenderPart = vi.fn<RenderPartFn>(() => null);
    const initialIndicator = messages;
    const nextIndicator = [makeAssistantMessage('m2', 'updated indicator')];
    const initialGetIndicator = vi.fn(() => initialIndicator);
    const nextGetIndicator = vi.fn(() => nextIndicator);
    const props = {
      ...buildProps({ getChildMessages: () => messages, hydrationState: readyState }),
      renderPart: initialRenderPart,
      getIndicatorMessages: initialGetIndicator,
    };
    const renderer = await renderSheet(props);
    const row = renderer.root.findAllByType(ChildSessionMessage)[0];
    if (!row) {
      throw new Error('row was not rendered');
    }
    const rowRenderPart = row.props.renderPart as RenderPartFn;
    const rowGetIndicatorMessages = row.props.getChildMessages as (
      sessionId: string
    ) => StoredMessage[];
    const firstPart = messages[0]?.parts[0];
    if (!firstPart) {
      throw new Error('text part was not rendered');
    }
    expect(rowGetIndicatorMessages('child-1')).toBe(initialIndicator);

    await updateSheet(renderer, {
      ...props,
      renderPart: nextRenderPart,
      getIndicatorMessages: nextGetIndicator,
    });

    const updatedRow = renderer.root.findAllByType(ChildSessionMessage)[0];
    expect(updatedRow?.props.renderPart).toBe(rowRenderPart);
    expect(updatedRow?.props.getChildMessages).toBe(rowGetIndicatorMessages);

    initialRenderPart.mockClear();
    nextRenderPart.mockClear();
    nextGetIndicator.mockClear();
    void rowRenderPart({ part: firstPart });
    expect(nextRenderPart).toHaveBeenCalledTimes(1);
    expect(initialRenderPart).not.toHaveBeenCalled();
    expect(rowGetIndicatorMessages('nested')).toBe(nextIndicator);
    expect(nextGetIndicator).toHaveBeenCalledWith('nested');
    expect(initialGetIndicator).not.toHaveBeenCalledWith('nested');
  });

  it('renders no model row for an empty transcript', async () => {
    const renderer = await renderSheet(
      buildProps({
        getChildMessages: () => [],
        hydrationState: readyState,
      })
    );

    expect(renderer.root.findAllByType(ChildSessionModelLabel)).toHaveLength(0);
  });

  it('renders the QueryError and no model row when hydration fails', async () => {
    const renderer = await renderSheet(
      buildProps({
        getChildMessages: () => [],
        hydrationState: errorState,
      })
    );

    expect(renderer.root.findAllByType(ChildSessionModelLabel)).toHaveLength(0);
    const errors = renderer.root.findAllByType(QueryError);
    expect(errors).toHaveLength(1);
  });
});

describe('ChildSessionSheet sheet surface', () => {
  it('renders the native full-window sheet on iOS and preserves onDismiss', async () => {
    const onClose = vi.fn<() => void>();
    const onDismiss = vi.fn<() => void>();
    const renderer = await renderSheet({
      ...buildProps({ getChildMessages: () => [], hydrationState: readyState }),
      onClose,
      onDismiss,
    });

    const sheetNode = sheet(renderer.root);
    // One detent, the whole window, and no drag indicator: the caller's
    // SheetHeader owns the top of the surface.
    expect(sheetNode.props.snapPoints).toEqual(['100%']);
    expect(sheetNode.props.handleComponent).toBeNull();
    expect(sheetNode.props.index).toBe(0);
    act(() => {
      (sheetNode.props.onClose as () => void)();
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    const surface = findByTestID(renderer.root, 'session-page-sheet-surface');
    expect(surface).toHaveLength(1);
    // iOS presents the sheet below the status bar, so the surface pads nothing.
    expect(surface[0]?.props.style).toEqual({ paddingTop: 0 });

    // The native dismiss event flows through to the caller.
    await act(async () => {
      await Promise.resolve();
      (sheet(renderer.root).props.onDismiss as () => void)();
    });
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it('renders an opaque full-window sheet padded by the top inset on Android', async () => {
    reactNativeMock.Platform.OS = 'android';
    safeAreaMock.useSafeAreaInsets.mockReturnValue({ top: 24, bottom: 34, left: 0, right: 0 });

    const renderer = await renderSheet(
      buildProps({ getChildMessages: () => [], hydrationState: readyState })
    );

    const sheetNode = sheet(renderer.root);
    expect(sheetNode.props.snapPoints).toEqual(['100%']);
    expect(sheetNode.props.index).toBe(0);

    const surface = findByTestID(renderer.root, 'session-page-sheet-surface');
    expect(surface).toHaveLength(1);
    // flex-1 fills the window; the padding clears the system status bar.
    expect(surface[0]?.props.className).toContain('flex-1');
    expect(surface[0]?.props.style).toEqual({ paddingTop: 24 });
  });

  it('closes when the native sheet dismisses', async () => {
    reactNativeMock.Platform.OS = 'android';
    const onClose = vi.fn<() => void>();
    const renderer = await renderSheet({
      ...buildProps({ getChildMessages: () => [], hydrationState: readyState }),
      onClose,
    });

    // Android Back, a swipe down and a backdrop tap all route through the
    // native sheet's one close path.
    await act(async () => {
      await Promise.resolve();
      (sheet(renderer.root).props.onClose as () => void)();
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('closes the loading child once when Done is pressed', async () => {
    const props = {
      ...buildProps({ getChildMessages: () => [], hydrationState: { status: 'loading' } }),
    };
    let closeCount = 0;
    props.onClose = () => {
      closeCount += 1;
      props.visible = false;
    };
    const renderer = await renderSheet(props);

    await act(async () => {
      (host(renderer.root, 'SheetHeader').props.onDone as () => void)();
      await Promise.resolve();
    });
    await updateSheet(renderer, props);

    expect(sheet(renderer.root).props.index).toBe(-1);
    expect(closeCount).toBe(1);
  });
});
