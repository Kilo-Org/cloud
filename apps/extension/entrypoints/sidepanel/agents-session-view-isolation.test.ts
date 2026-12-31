/* eslint-disable capitalized-comments, id-length, jest/max-expects, jest/no-untyped-mock-factory, max-lines, require-await, sort-keys, vitest/prefer-import-in-mock */
// @vitest-environment jsdom

import { createElement as h } from 'react';
import type * as ReactModule from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render } from '@testing-library/react';
import { Provider as JotaiProvider, createStore } from 'jotai';
import type * as JotaiModule from 'jotai';
import type { PrimitiveAtom } from 'jotai';
import type { KiloGatewayModelOption } from '@/src/shared/kilo-api-client';

const mockState = vi.hoisted(() => ({
  atoms: null as Record<string, PrimitiveAtom<unknown>> | null,
  composerRenders: 0,
  messageListRenders: 0,
  modelOptions: [] as KiloGatewayModelOption[],
}));

vi.mock('@/src/shared/kilo-api-url', () => ({
  getKiloApiBaseUrl: () => 'https://app.kilocode.com',
}));

vi.mock('./use-gateway-models', () => ({
  useGatewayModels: () => ({
    isLoading: false,
    modelLoadError: undefined,
    modelOptions: mockState.modelOptions,
    refetchModels: async () => [],
  }),
}));

vi.mock('./account-credential-context', () => ({
  useAccountCredential: () => ({
    apiBaseUrl: 'https://app.kilo.test',
    identity: 'test-account',
    tokenFor: async () => 'test-token',
  }),
}));

vi.mock('./agents-provider', async () => {
  const { atom } = await vi.importActual<typeof JotaiModule>('jotai');
  const atoms = {
    activePermission: atom<unknown>(null),
    activeQuestion: atom<unknown>(null),
    activeSessionType: atom<unknown>(null),
    activity: atom<unknown>(null),
    agentStatus: atom<unknown>(null),
    canInterrupt: atom<unknown>(true),
    canSend: atom<unknown>(true),
    cloudAgentModelOverride: atom<unknown>(null),
    contextUsage: atom<unknown>(undefined),
    dynamicMessages: atom<unknown>([]),
    error: atom<unknown>(null),
    failedPrompt: atom<unknown>(null),
    fetchedSessionData: atom<unknown>(null),
    hasOlderMessages: atom<unknown>(false),
    isReadOnly: atom<unknown>(false),
    isLoading: atom<unknown>(false),
    isLoadingOlderMessages: atom<unknown>(false),
    isStreaming: atom<unknown>(false),
    messagesList: atom<unknown>([]),
    observedModel: atom<unknown>(null),
    olderMessagesError: atom<unknown>(null),
    remoteModelOverride: atom<unknown>(null),
    remoteModelState: atom<unknown>({
      ownerConnectionId: null,
      protocol: 'unknown',
      refresh: 'idle',
    }),
    sessionConfig: atom<unknown>(null),
    staticMessages: atom<unknown>([]),
    statusIndicator: atom<unknown>(null),
    totalCost: atom<unknown>(0),
  };
  mockState.atoms = atoms;

  const manager = {
    atoms,
    answerQuestion: vi.fn(async () => {}),
    clearError: vi.fn(),
    destroy: vi.fn(),
    interrupt: vi.fn(async () => {}),
    loadOlderMessages: vi.fn(async () => {}),
    rejectQuestion: vi.fn(async () => {}),
    respondToPermission: vi.fn(async () => {}),
    send: vi.fn(async () => true),
    setCloudAgentModelOverride: vi.fn(),
    setRemoteModelOverride: vi.fn(),
    switchSession: vi.fn(async () => {}),
  };
  const store = { get: () => null };
  const userWebConnection = {
    isConnected: () => true,
    onConnectionChange: () => () => {},
    retryConnection: () => {},
  };
  const trpcClient = {
    modelPreferences: { setLastSelected: { mutate: vi.fn(async () => {}) } },
  };

  return {
    useExtensionAgents: () => ({
      manager,
      organizationId: null,
      store,
      trpcClient,
      userWebConnection,
    }),
  };
});

vi.mock('./agents-composer', async () => {
  const { createElement } = await vi.importActual<typeof ReactModule>('react');
  return {
    AgentsComposer: () => {
      mockState.composerRenders += 1;
      return createElement('div', { 'data-testid': 'composer' });
    },
  };
});

vi.mock('./agents-message-list', async () => {
  const { createElement } = await vi.importActual<typeof ReactModule>('react');
  return {
    AgentsMessageList: (props: {
      messages: readonly { text?: string }[];
      tailMessages?: readonly { text?: string }[] | undefined;
    }) => {
      mockState.messageListRenders += 1;
      return createElement(
        'div',
        { 'data-testid': 'message-list' },
        JSON.stringify({ messages: props.messages, tailMessages: props.tailMessages })
      );
    },
  };
});

vi.mock('./model-picker', async () => {
  const { createElement } = await vi.importActual<typeof ReactModule>('react');
  return { ModelPicker: () => createElement('div', { 'data-testid': 'model-picker' }) };
});

const agentsSessionView = await import('./agents-session-view');

function atomFor(name: string): PrimitiveAtom<unknown> {
  const atoms = mockState.atoms;
  if (atoms === null) {
    throw new Error('Mock atoms were not initialized');
  }
  const target = atoms[name];
  if (target === undefined) {
    throw new Error(`Unknown atom: ${name}`);
  }
  return target;
}

function renderView(init?: (store: ReturnType<typeof createStore>) => void) {
  const store = createStore();
  init?.(store);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const { AgentsSessionView } = agentsSessionView;
  const view = render(
    h(
      QueryClientProvider,
      { client },
      h(
        JotaiProvider,
        { store },
        h(AgentsSessionView, { kiloSessionId: 'ses-test-1', onBack: () => {} })
      )
    )
  );
  return { ...view, store };
}

const usage = { contextTokens: 12_000, modelID: 'a/b', providerID: 'kilo' };
const gatewayModel: KiloGatewayModelOption = {
  contextLength: 200_000,
  id: 'a/b',
  isPreferred: false,
  name: 'A B',
  variants: [],
};

describe('agents session view render isolation', () => {
  beforeEach(() => {
    mockState.composerRenders = 0;
    mockState.messageListRenders = 0;
    mockState.modelOptions = [];
  });

  it('re-renders only the message list when streaming or static messages update', () => {
    const { container, store } = renderView();
    const composerRenders = mockState.composerRenders;
    const messageListRenders = mockState.messageListRenders;

    act(() => {
      store.set(atomFor('dynamicMessages'), [{ text: 'streamed delta' }]);
    });
    expect(container.textContent).toContain('streamed delta');
    expect(mockState.messageListRenders).toBeGreaterThan(messageListRenders);
    expect(mockState.composerRenders).toBe(composerRenders);

    const afterDelta = mockState.composerRenders;
    act(() => {
      store.set(atomFor('staticMessages'), [{ text: 'settled message' }]);
    });
    expect(container.textContent).toContain('settled message');
    expect(mockState.messageListRenders).toBeGreaterThan(messageListRenders);
    expect(mockState.composerRenders).toBe(afterDelta);
  });

  it('updates context and cost in the donut without re-rendering the composer', () => {
    mockState.modelOptions = [gatewayModel];
    const { container, store } = renderView(s => {
      s.set(atomFor('fetchedSessionData'), {
        title: 'T',
        totalCostMicrodollars: 1_000_000,
      });
    });

    // Before the first assistant reply the indicator stays hidden but reserves its slot.
    expect(container.querySelector('[aria-label^="Context usage"]')).toBeNull();
    expect(container.querySelector('span[aria-hidden="true"].size-8')).not.toBeNull();

    const composerRenders = mockState.composerRenders;

    act(() => {
      store.set(atomFor('contextUsage'), usage);
    });
    expect(
      container.querySelector('[aria-label^="Context usage"]')?.getAttribute('aria-label')
    ).toBe('Context usage: 12,000 / 200,000 tokens (6%)');
    expect(mockState.composerRenders).toBe(composerRenders);

    act(() => {
      store.set(atomFor('totalCost'), 1.5);
    });
    expect(container.textContent).toContain('Session cost $1.5000');
    expect(mockState.composerRenders).toBe(composerRenders);

    act(() => {
      store.set(atomFor('totalCost'), 0.25);
    });
    expect(container.textContent).toContain('Session cost $1.0000');
    expect(mockState.composerRenders).toBe(composerRenders);

    act(() => {
      store.set(atomFor('contextUsage'), { ...usage, providerID: 'anthropic' });
    });
    expect(
      container.querySelector('[aria-label^="Context usage"]')?.getAttribute('aria-label')
    ).toBe('Context usage: 12,000 tokens');
    expect(mockState.composerRenders).toBe(composerRenders);
  });

  it('keeps the context slot reserved while loading even with usage available', () => {
    const { container } = renderView(s => {
      s.set(atomFor('isLoading'), true);
      s.set(atomFor('contextUsage'), usage);
    });

    expect(container.querySelector('[aria-label^="Context usage"]')).toBeNull();
    expect(container.querySelector('span[aria-hidden="true"].size-8')).not.toBeNull();
  });
});
