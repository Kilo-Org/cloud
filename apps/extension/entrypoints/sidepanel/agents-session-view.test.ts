/* eslint-disable capitalized-comments, id-length, jest/max-expects, max-lines, sort-keys */
// @vitest-environment jsdom

import { createElement as h, StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render } from '@testing-library/react';
import type { ReactElement } from 'react';
import type {
  StandalonePermission,
  StandaloneQuestion,
  StoredMessage,
} from '@kilocode/cloud-agent-sdk';
import type { KiloGatewayModelOption } from '@/src/shared/kilo-api-client';
import { AgentsBlockingCards } from './agents-blocking-cards';
import { AgentsComposer } from './agents-composer';
import { AgentsMessageList } from './agents-message-list';

describe('agents message list rendering', () => {
  /*
   * Transcript rendering is covered elsewhere: the pure mapping in
   * agents-conversation-adapter.test.ts, the shared item markup in
   * agent-conversation-events.test.tsx, and the composed result in the Chrome
   * E2E (tests/e2e/agents-mode.test.ts). The virtualizer produces no rows
   * under jsdom, so no unit test asserts message text through AgentsMessageList.
   */
  it('renders empty state when no messages', () => {
    const { container } = render(h(AgentsMessageList, { messages: [] }));
    expect(container.textContent).toContain('No messages yet');
  });
});

describe('agents composer rendering', () => {
  it('renders read-only banner when isReadOnly is true', () => {
    const { container } = render(
      h(AgentsComposer, {
        canSend: false,
        canInterrupt: false,
        isStreaming: false,
        isReadOnly: true,
        isLoading: false,
        onSend: () => {},
        onStop: () => {},
      })
    );
    expect(container.textContent).toContain('This session is read-only');
  });

  it('renders loading skeleton when isLoading is true', () => {
    const { container } = render(
      h(AgentsComposer, {
        canSend: false,
        canInterrupt: false,
        isStreaming: false,
        isReadOnly: false,
        isLoading: true,
        onSend: () => {},
        onStop: () => {},
      })
    );
    expect(container.querySelector('.animate-pulse')).not.toBeNull();
  });

  it('renders Send button when not streaming', () => {
    const { container } = render(
      h(AgentsComposer, {
        canSend: true,
        canInterrupt: true,
        isStreaming: false,
        isReadOnly: false,
        isLoading: false,
        onSend: () => {},
        onStop: () => {},
      })
    );
    expect(container.textContent).toContain('Send message');
  });

  it('renders the model picker slot when provided', () => {
    const { container } = render(
      h(AgentsComposer, {
        canSend: true,
        canInterrupt: true,
        isStreaming: false,
        isReadOnly: false,
        isLoading: false,
        modelPicker: h('button', { type: 'button' }, 'Model slot'),
        onSend: () => {},
        onStop: () => {},
      })
    );
    expect(container.textContent).toContain('Model slot');
  });

  it('omits the model picker slot when not provided', () => {
    const { container } = render(
      h(AgentsComposer, {
        canSend: true,
        canInterrupt: true,
        isStreaming: false,
        isReadOnly: false,
        isLoading: false,
        onSend: () => {},
        onStop: () => {},
      })
    );
    expect(container.textContent).not.toContain('Model slot');
    expect(container.textContent).toContain('Send message');
  });

  it('drops the model picker slot in the read-only state', () => {
    const { container } = render(
      h(AgentsComposer, {
        canSend: false,
        canInterrupt: false,
        isStreaming: false,
        isReadOnly: true,
        isLoading: false,
        modelPicker: h('button', { type: 'button' }, 'Model slot'),
        onSend: () => {},
        onStop: () => {},
      })
    );
    expect(container.textContent).toContain('This session is read-only');
    expect(container.textContent).not.toContain('Model slot');
  });

  it('renders Stop button when isStreaming is true', () => {
    const { container } = render(
      h(AgentsComposer, {
        canSend: false,
        canInterrupt: true,
        isStreaming: true,
        isReadOnly: false,
        isLoading: false,
        onSend: () => {},
        onStop: () => {},
      })
    );
    expect(container.textContent).toContain('Stop');
  });

  it('enables Send while streaming when canSend is true and the draft is non-empty', () => {
    const { container } = render(
      h(AgentsComposer, {
        canSend: true,
        canInterrupt: true,
        isStreaming: true,
        isReadOnly: false,
        isLoading: false,
        onSend: () => {},
        onStop: () => {},
      })
    );
    const textarea = container.querySelector('textarea');
    expect(textarea).not.toBeNull();
    fireEvent.change(textarea!, { target: { value: 'hello' } });

    const sendBtn = [...container.querySelectorAll('button')].find(
      b => b.textContent === 'Send message'
    );
    expect(sendBtn).not.toBeNull();
    expect(sendBtn!.getAttribute('disabled')).toBeNull();

    const stopBtn = [...container.querySelectorAll('button')].find(b => b.textContent === 'Stop');
    expect(stopBtn).not.toBeNull();
    expect(stopBtn!.getAttribute('disabled')).toBeNull();
  });

  it('disables Send while streaming with a blank draft and keeps Stop enabled', () => {
    const { container } = render(
      h(AgentsComposer, {
        canSend: true,
        canInterrupt: true,
        isStreaming: true,
        isReadOnly: false,
        isLoading: false,
        onSend: () => {},
        onStop: () => {},
      })
    );

    const sendBtn = [...container.querySelectorAll('button')].find(
      b => b.textContent === 'Send message'
    );
    expect(sendBtn).not.toBeNull();
    expect(sendBtn!.getAttribute('disabled')).not.toBeNull();

    const stopBtn = [...container.querySelectorAll('button')].find(b => b.textContent === 'Stop');
    expect(stopBtn).not.toBeNull();
    expect(stopBtn!.getAttribute('disabled')).toBeNull();
  });

  it('renders Stop button when isStreaming is true regardless of canSend', () => {
    const { container } = render(
      h(AgentsComposer, {
        canSend: true,
        canInterrupt: false,
        isStreaming: true,
        isReadOnly: false,
        isLoading: false,
        onSend: () => {},
        onStop: () => {},
      })
    );
    expect(container.textContent).toContain('Stop');
  });

  it('disables Send when canSend is false', () => {
    const { container } = render(
      h(AgentsComposer, {
        canSend: false,
        canInterrupt: false,
        isStreaming: false,
        isReadOnly: false,
        isLoading: false,
        onSend: () => {},
        onStop: () => {},
      })
    );
    const btn = container.querySelector('button');
    expect(btn).not.toBeNull();
    expect(btn!.getAttribute('disabled')).not.toBeNull();
  });

  it('disables Stop when isStreaming is true and canInterrupt is false', () => {
    const { container } = render(
      h(AgentsComposer, {
        canSend: false,
        canInterrupt: false,
        isStreaming: true,
        isReadOnly: false,
        isLoading: false,
        onSend: () => {},
        onStop: () => {},
      })
    );
    const btn = [...container.querySelectorAll('button')].find(b => b.textContent === 'Stop');
    expect(btn).not.toBeNull();
    expect(btn!.getAttribute('disabled')).not.toBeNull();
  });

  it('enables Stop when isStreaming is true and canInterrupt is true', () => {
    const { container } = render(
      h(AgentsComposer, {
        canSend: false,
        canInterrupt: true,
        isStreaming: true,
        isReadOnly: false,
        isLoading: false,
        onSend: () => {},
        onStop: () => {},
      })
    );
    const btn = [...container.querySelectorAll('button')].find(b => b.textContent === 'Stop');
    expect(btn).not.toBeNull();
    expect(btn!.getAttribute('disabled')).toBeNull();
  });

  it('handles rejected onSend without unhandled rejection', async () => {
    // eslint-disable-next-line require-await -- async makes throw a promise rejection
    const rejectingSend = vi.fn(async () => {
      throw new Error('send failed');
    });

    const { container } = render(
      h(AgentsComposer, {
        canSend: true,
        canInterrupt: false,
        isStreaming: false,
        isReadOnly: false,
        isLoading: false,
        onSend: rejectingSend,
        onStop: () => {},
      })
    );

    const textarea = container.querySelector('textarea');
    expect(textarea).not.toBeNull();
    fireEvent.change(textarea!, { target: { value: 'hello' } });

    const sendBtn = [...container.querySelectorAll('button')].find(
      b => b.textContent === 'Send message'
    );
    expect(sendBtn).not.toBeNull();
    fireEvent.click(sendBtn!);

    // onSend was called with the trimmed text
    await vi.waitFor(() => {
      expect(rejectingSend).toHaveBeenCalledWith('hello');
    });

    // Composer clears the draft regardless of rejection
    expect(textarea!.value).toBe('');

    // Give microtasks time to flush — unhandled rejection would surface here
    await vi.waitFor(() => {
      // No unhandled rejection — test completes without Vitest error
      // eslint-disable-next-line vitest/prefer-called-once
      expect(rejectingSend).toHaveBeenCalledTimes(1);
    });
  });
});

const asyncNoop = async () => {};

describe('agents blocking cards rendering', () => {
  it('renders nothing when no active question or permission', () => {
    const { container } = render(
      h(AgentsBlockingCards, {
        activePermission: null,
        activeQuestion: null,
        onAnswerQuestion: asyncNoop,
        onRejectQuestion: asyncNoop,
        onRespondToPermission: asyncNoop,
      })
    );
    expect(container.firstChild).toBeNull();
  });

  it('renders permission card with Once/Always/Reject buttons', () => {
    const permission: StandalonePermission = {
      requestId: 'perm-1',
      permission: 'read_file permission',
      patterns: ['src/**/*.ts'],
      metadata: {},
      always: ['src/**/*.ts'],
    };

    const { container } = render(
      h(AgentsBlockingCards, {
        activePermission: permission,
        activeQuestion: null,
        onAnswerQuestion: asyncNoop,
        onRejectQuestion: asyncNoop,
        onRespondToPermission: asyncNoop,
      })
    );

    expect(container.textContent).toContain('Permission required');
    expect(container.textContent).toContain('read_file permission');
    expect(container.textContent).toContain('src/**/*.ts');
    expect(container.textContent).toContain('Yes, once');
    expect(container.textContent).toContain('Yes, always');
    expect(container.textContent).toContain('No');
  });

  it('renders question card with option buttons', () => {
    const question: StandaloneQuestion = {
      requestId: 'q-1',
      questions: [
        {
          question: 'Which file?',
          header: 'File selection',
          options: [
            { label: 'file-a.ts', description: 'First option' },
            { label: 'file-b.ts', description: 'Second option' },
          ],
        },
      ],
    };

    const { container } = render(
      h(AgentsBlockingCards, {
        activePermission: null,
        activeQuestion: question,
        onAnswerQuestion: asyncNoop,
        onRejectQuestion: asyncNoop,
        onRespondToPermission: asyncNoop,
      })
    );

    expect(container.textContent).toContain('File selection');
    expect(container.textContent).toContain('file-a.ts');
    expect(container.textContent).toContain('file-b.ts');
    expect(container.textContent).not.toContain('Answer');
    expect(container.textContent).toContain('Dismiss');
  });

  it('submits a single-question single-select prompt immediately on option click', () => {
    const onAnswer = vi.fn(async () => {});
    const question: StandaloneQuestion = {
      requestId: 'q-instant',
      questions: [
        {
          question: 'Which file?',
          header: 'File selection',
          options: [
            { label: 'file-a.ts', description: 'First option' },
            { label: 'file-b.ts', description: 'Second option' },
          ],
        },
      ],
    };

    const { container } = render(
      h(AgentsBlockingCards, {
        activePermission: null,
        activeQuestion: question,
        onAnswerQuestion: onAnswer,
        onRejectQuestion: asyncNoop,
        onRespondToPermission: asyncNoop,
      })
    );

    const optionButton = [...container.querySelectorAll('button')].find(b =>
      b.textContent?.includes('file-a.ts')
    );
    expect(optionButton).not.toBeNull();
    fireEvent.click(optionButton!);

    expect(onAnswer).toHaveBeenCalledWith('q-instant', [['file-a.ts']]);
  });

  it('ignores duplicate option clicks while an instant submission is in flight', () => {
    const pending = Promise.withResolvers<void>();
    const onAnswer = vi.fn(() => pending.promise);
    const question: StandaloneQuestion = {
      requestId: 'q-dedupe',
      questions: [
        {
          question: 'Which file?',
          header: 'File selection',
          options: [{ label: 'file-a.ts', description: 'First option' }],
        },
      ],
    };

    const { container } = render(
      h(AgentsBlockingCards, {
        activePermission: null,
        activeQuestion: question,
        onAnswerQuestion: onAnswer,
        onRejectQuestion: asyncNoop,
        onRespondToPermission: asyncNoop,
      })
    );

    const optionButton = [...container.querySelectorAll('button')].find(b =>
      b.textContent?.includes('file-a.ts')
    );
    expect(optionButton).not.toBeNull();
    fireEvent.click(optionButton!);
    fireEvent.click(optionButton!);

    // eslint-disable-next-line vitest/prefer-called-once -- a duplicate call would fail this count
    expect(onAnswer).toHaveBeenCalledTimes(1);
    pending.resolve();
  });

  it('requires explicit Answer for multi-question prompts', () => {
    const onAnswer = vi.fn(async () => {});
    const question: StandaloneQuestion = {
      requestId: 'q-multi',
      questions: [
        {
          question: 'Which file?',
          header: 'File selection',
          options: [{ label: 'file-a.ts', description: 'First option' }],
        },
        {
          question: 'Which mode?',
          header: 'Mode',
          options: [{ label: 'fast', description: 'Fast mode' }],
        },
      ],
    };

    const { container } = render(
      h(AgentsBlockingCards, {
        activePermission: null,
        activeQuestion: question,
        onAnswerQuestion: onAnswer,
        onRejectQuestion: asyncNoop,
        onRespondToPermission: asyncNoop,
      })
    );

    const optionButtons = [...container.querySelectorAll('button')];
    fireEvent.click(optionButtons.find(b => b.textContent?.includes('file-a.ts'))!);
    fireEvent.click(optionButtons.find(b => b.textContent?.includes('fast'))!);
    expect(onAnswer).not.toHaveBeenCalled();

    const answerButton = [...container.querySelectorAll('button')].find(
      b => b.textContent?.trim() === 'Answer'
    );
    expect(answerButton).not.toBeNull();
    fireEvent.click(answerButton!);

    expect(onAnswer).toHaveBeenCalledWith('q-multi', [['file-a.ts'], ['fast']]);
  });

  it('requires explicit Answer when the single question allows multiple selections', () => {
    const onAnswer = vi.fn(async () => {});
    const question: StandaloneQuestion = {
      requestId: 'q-multiple',
      questions: [
        {
          question: 'Which files?',
          header: 'File selection',
          multiple: true,
          options: [{ label: 'file-a.ts', description: 'First option' }],
        },
      ],
    };

    const { container } = render(
      h(AgentsBlockingCards, {
        activePermission: null,
        activeQuestion: question,
        onAnswerQuestion: onAnswer,
        onRejectQuestion: asyncNoop,
        onRespondToPermission: asyncNoop,
      })
    );

    const optionButton = [...container.querySelectorAll('button')].find(b =>
      b.textContent?.includes('file-a.ts')
    );
    fireEvent.click(optionButton!);
    expect(onAnswer).not.toHaveBeenCalled();

    const answerButton = [...container.querySelectorAll('button')].find(
      b => b.textContent?.trim() === 'Answer'
    );
    expect(answerButton).not.toBeNull();
    fireEvent.click(answerButton!);

    expect(onAnswer).toHaveBeenCalledWith('q-multiple', [['file-a.ts']]);
  });
});

describe('permission card error handling', () => {
  it('shows error and re-enables buttons after a failed respondToPermission', async () => {
    // eslint-disable-next-line require-await -- async makes throw a promise rejection
    const failingRespond = vi.fn(async () => {
      throw new Error('boom');
    });

    const permission: StandalonePermission = {
      requestId: 'perm-err',
      permission: 'write_file permission',
      patterns: ['/etc/hosts'],
      metadata: {},
      always: [],
    };

    const { container } = render(
      h(AgentsBlockingCards, {
        activePermission: permission,
        activeQuestion: null,
        onAnswerQuestion: async () => {},
        onRejectQuestion: async () => {},
        onRespondToPermission: failingRespond,
      })
    );

    const onceBtn = [...container.querySelectorAll('button')].find(b =>
      b.textContent?.includes('Yes, once')
    );
    expect(onceBtn).not.toBeNull();

    fireEvent.click(onceBtn!);

    await vi.waitFor(() => {
      expect(container.textContent).toContain('Failed to respond');
    });

    const buttons = container.querySelectorAll('button');
    buttons.forEach(b => {
      expect(b.getAttribute('disabled')).toBeNull();
    });
  });
});

describe('question card error handling', () => {
  it('shows error and re-enables after a failed answerQuestion', async () => {
    // eslint-disable-next-line require-await -- async makes throw a promise rejection
    const failingAnswer = vi.fn(async () => {
      throw new Error('boom');
    });

    const question: StandaloneQuestion = {
      requestId: 'q-err',
      questions: [
        {
          question: 'Which file?',
          header: 'File',
          options: [{ label: 'a.ts', description: '' }],
        },
      ],
    };

    const { container } = render(
      h(AgentsBlockingCards, {
        activePermission: null,
        activeQuestion: question,
        onAnswerQuestion: failingAnswer,
        onRejectQuestion: async () => {},
        onRespondToPermission: async () => {},
      })
    );

    const optionBtn = [...container.querySelectorAll('button')].find(b =>
      b.textContent?.includes('a.ts')
    );
    expect(optionBtn).not.toBeNull();
    fireEvent.click(optionBtn!);

    expect(failingAnswer).toHaveBeenCalledWith('q-err', [['a.ts']]);

    await vi.waitFor(() => {
      expect(container.textContent).toContain('Failed to submit answer');
    });

    const buttons = container.querySelectorAll('button');
    buttons.forEach(b => {
      expect(b.getAttribute('disabled')).toBeNull();
    });
  });

  it('shows error and re-enables after a failed rejectQuestion', async () => {
    // eslint-disable-next-line require-await -- async makes throw a promise rejection
    const failingReject = vi.fn(async () => {
      throw new Error('boom');
    });

    const question: StandaloneQuestion = {
      requestId: 'q-dismiss-err',
      questions: [
        {
          question: 'Proceed?',
          header: 'Confirm',
          options: [{ label: 'yes', description: '' }],
        },
      ],
    };

    const { container } = render(
      h(AgentsBlockingCards, {
        activePermission: null,
        activeQuestion: question,
        onAnswerQuestion: async () => {},
        onRejectQuestion: failingReject,
        onRespondToPermission: async () => {},
      })
    );

    const dismissBtn = [...container.querySelectorAll('button')].find(b =>
      b.textContent?.includes('Dismiss')
    );
    expect(dismissBtn).not.toBeNull();
    fireEvent.click(dismissBtn!);

    await vi.waitFor(() => {
      expect(container.textContent).toContain('Failed to dismiss');
    });

    const dismissBtnAfter = [...container.querySelectorAll('button')].find(b =>
      b.textContent?.includes('Dismiss')
    );
    expect(dismissBtnAfter?.getAttribute('disabled')).toBeNull();
  });
});

const atomMap = new Map<object, string>();
const atomListeners = vi.hoisted(() => new Map<string, Set<() => void>>());

function notifyAtom(label: string): void {
  for (const listener of atomListeners.get(label) ?? []) {
    listener();
  }
}

function createAtom(label: string) {
  const a = {};
  atomMap.set(a, label);
  return a;
}

const mockAtoms = {
  messagesList: createAtom('messagesList'),
  staticMessages: createAtom('staticMessages'),
  dynamicMessages: createAtom('dynamicMessages'),
  isLoading: createAtom('isLoading'),
  isReadOnly: createAtom('isReadOnly'),
  canSend: createAtom('canSend'),
  canInterrupt: createAtom('canInterrupt'),
  isStreaming: createAtom('isStreaming'),
  statusIndicator: createAtom('statusIndicator'),
  error: createAtom('error'),
  failedPrompt: createAtom('failedPrompt'),
  activeQuestion: createAtom('activeQuestion'),
  activePermission: createAtom('activePermission'),
  fetchedSessionData: createAtom('fetchedSessionData'),
  sessionConfig: createAtom('sessionConfig'),
  hasOlderMessages: createAtom('hasOlderMessages'),
  isLoadingOlderMessages: createAtom('isLoadingOlderMessages'),
  olderMessagesError: createAtom('olderMessagesError'),
  contextUsage: createAtom('contextUsage'),
  totalCost: createAtom('totalCost'),
  activeSessionType: createAtom('activeSessionType'),
  remoteModelState: createAtom('remoteModelState'),
  remoteModelOverride: createAtom('remoteModelOverride'),
  cloudAgentModelOverride: createAtom('cloudAgentModelOverride'),
};

const mockManager = {
  atoms: mockAtoms,
  switchSession: vi.fn(),
  send: vi.fn(),
  interrupt: vi.fn(),
  clearError: vi.fn(),
  answerQuestion: vi.fn(),
  rejectQuestion: vi.fn(),
  respondToPermission: vi.fn(),
  loadOlderMessages: vi.fn(),
  destroy: vi.fn(),
  setRemoteModelOverride: vi.fn(),
  setCloudAgentModelOverride: vi.fn(),
};

const mockSetLastSelected = vi.fn();
const mockTrpcClient = {
  modelPreferences: { setLastSelected: { mutate: mockSetLastSelected } },
};

/* Reads the same fixture map the jotai mock reads, so a retry sees the failure
   that is still present after it re-dials. */
const mockStore = {
  get: (atom: object): unknown => {
    const label = atomMap.get(atom);
    return label === undefined ? null : (storedAtomValues[label] ?? null);
  },
};
const mockUserWebConnection = {
  isConnected: vi.fn(() => true),
  onConnectionChange: vi.fn(() => () => {}),
  retryConnection: vi.fn(),
};

/* The view reads the account credential and the gateway catalog through react-query. */
const withQueryClient = (node: ReactElement): ReactElement =>
  h(
    QueryClientProvider,
    { client: new QueryClient({ defaultOptions: { queries: { retry: false } } }) },
    node
  );

let storedModelOptions: KiloGatewayModelOption[] = [];

let storedAtomValues: Record<string, unknown> = {};
let storedOrganizationId: string | null = null;

const mockGetKiloApiBaseUrl = vi.fn(() => 'https://app.kilocode.com');
const mockUseModelPreferences = vi.fn(() => ({
  favorites: new Set<string>(),
  lastSelected: null,
  refetch: () => resolved(),
  status: 'ready',
  toggleError: false,
  toggleFavorite: () => {},
}));

// A promise-returning stub the mock factories share, so no factory resolves inline.
function resolved<Value>(value?: Value): Promise<Value | undefined> {
  return Promise.resolve(value);
}

// eslint-disable-next-line jest/no-untyped-mock-factory, vitest/prefer-import-in-mock -- mock type inference is sufficient; dynamic import changes factory signature
vi.mock('@/src/shared/kilo-api-url', () => ({
  getKiloApiBaseUrl: () => mockGetKiloApiBaseUrl(),
}));

// eslint-disable-next-line jest/no-untyped-mock-factory, vitest/prefer-import-in-mock -- mock type inference is sufficient; dynamic import changes factory signature
vi.mock('./use-gateway-models', () => ({
  useGatewayModels: () => ({
    isLoading: false,
    modelLoadError: undefined,
    modelOptions: storedModelOptions,
    refetchModels: () => resolved(),
  }),
}));

// The embedded picker's favorites query would otherwise hit the network.
// eslint-disable-next-line jest/no-untyped-mock-factory, vitest/prefer-import-in-mock -- mock type inference is sufficient; dynamic import changes factory signature
vi.mock('./use-model-preferences', () => ({
  useModelPreferences: mockUseModelPreferences,
}));

// eslint-disable-next-line jest/no-untyped-mock-factory, vitest/prefer-import-in-mock -- mock type inference is sufficient; dynamic import changes factory signature
vi.mock('./account-credential-context', () => ({
  useAccountCredential: () => ({
    apiBaseUrl: 'https://app.kilo.test',
    identity: 'test-account',
    tokenFor: () => Promise.resolve('test-token'),
  }),
}));

const mockUseExtensionAgents = vi.fn(() => ({
  manager: mockManager,
  organizationId: storedOrganizationId,
  store: mockStore,
  trpcClient: mockTrpcClient,
  userWebConnection: mockUserWebConnection,
}));

// eslint-disable-next-line jest/no-untyped-mock-factory, vitest/prefer-import-in-mock -- mock type inference is sufficient; dynamic import changes factory signature
vi.mock('./agents-provider', () => ({
  useExtensionAgents: () => mockUseExtensionAgents(),
}));

// eslint-disable-next-line jest/no-untyped-mock-factory, vitest/prefer-import-in-mock -- mock type inference is sufficient; dynamic import changes factory signature
vi.mock('jotai', async () => {
  const actual = await vi.importActual('jotai');
  const React = await import('react');
  return {
    ...(actual as object),
    useAtomValue: (atom: object) => {
      const label = atomMap.get(atom);
      const subscribe = React.useCallback(
        (listener: () => void) => {
          if (label === undefined) {
            return () => {};
          }
          let listeners = atomListeners.get(label);
          if (listeners === undefined) {
            listeners = new Set();
            atomListeners.set(label, listeners);
          }
          listeners.add(listener);
          return () => {
            listeners.delete(listener);
          };
        },
        [label]
      );
      const getSnapshot = () => {
        if (label !== undefined && label in storedAtomValues) {
          return storedAtomValues[label];
        }
        return null;
      };
      return React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
    },
  };
});

// Load the view during collection so test timeouts measure its behavior, not its import.
const agentsSessionView = await import('./agents-session-view');

describe('agents session view integration', () => {
  // eslint-disable-next-line jest/no-hooks -- beforeEach is standard for test setup
  beforeEach(() => {
    vi.clearAllMocks();
    storedOrganizationId = null;
    storedAtomValues = {
      messagesList: [],
      staticMessages: [],
      dynamicMessages: [],
      isLoading: false,
      isReadOnly: false,
      canSend: false,
      canInterrupt: false,
      isStreaming: false,
      statusIndicator: null,
      error: null,
      failedPrompt: null,
      activeQuestion: null,
      activePermission: null,
      sessionConfig: null,
      hasOlderMessages: false,
      isLoadingOlderMessages: false,
      olderMessagesError: null,
      contextUsage: undefined,
      totalCost: 0,
      activeSessionType: null,
      remoteModelState: { ownerConnectionId: null, protocol: 'unknown', refresh: 'idle' },
      remoteModelOverride: null,
      cloudAgentModelOverride: null,
    };
    storedModelOptions = [];
    /* eslint-disable unicorn/no-useless-undefined -- void-returning mock placValue */
    mockManager.switchSession.mockResolvedValue(undefined);
    mockManager.send.mockResolvedValue(true);
    mockManager.answerQuestion.mockResolvedValue(undefined);
    mockManager.rejectQuestion.mockResolvedValue(undefined);
    mockManager.respondToPermission.mockResolvedValue(undefined);
    /* eslint-enable unicorn/no-useless-undefined */
  });

  function renderView(onBack: () => void = () => {}) {
    const { AgentsSessionView } = agentsSessionView;
    return render(withQueryClient(h(AgentsSessionView, { kiloSessionId: 'ses-test-1', onBack })));
  }

  it('shows Retry button when status indicator type is error', () => {
    storedAtomValues['statusIndicator'] = {
      type: 'error',
      message: 'Failed to load session',
      timestamp: Date.now(),
    };
    storedAtomValues['isStreaming'] = false;

    const { container } = renderView();
    expect(container.textContent).toContain('Failed to load session');
    expect(container.textContent).toContain('Retry');
    expect(container.textContent).toContain('Dismiss');
  });

  it('shows Add credits link when error contains credits message', () => {
    storedAtomValues['error'] =
      'Insufficient credits. Please add at least $1 to continue using Cloud Agent.';
    storedAtomValues['isStreaming'] = false;

    const { container } = renderView();
    expect(container.textContent).toContain('Insufficient credits');
    expect(container.textContent).toContain('Add credits');
    expect([...container.querySelectorAll('button')].every(b => b.textContent !== 'Retry')).toBe(
      true
    );
  });

  it('shows Retry button for non-credits errors', () => {
    storedAtomValues['error'] = 'Connection lost. Please retry in a moment.';
    storedAtomValues['isStreaming'] = false;

    const { container } = renderView();
    expect(container.textContent).toContain('Connection lost');
    const retryBtn = [...container.querySelectorAll('button')].find(b => b.textContent === 'Retry');
    expect(retryBtn).not.toBeNull();
  });

  it('shows no Retry button when status indicator is a credits error', () => {
    storedAtomValues['statusIndicator'] = {
      type: 'error',
      message: 'Insufficient credits. Add at least $1.',
      timestamp: Date.now(),
    };
    storedAtomValues['isStreaming'] = false;

    const { container } = renderView();
    expect(container.textContent).toContain('Insufficient credits');
    expect([...container.querySelectorAll('button')].every(b => b.textContent !== 'Retry')).toBe(
      true
    );
  });

  it('uses getKiloApiBaseUrl() for credits link', () => {
    mockGetKiloApiBaseUrl.mockReturnValue('https://custom.api.example.com');
    storedAtomValues['error'] = 'Insufficient credits. Please add at least $1 to continue.';

    const { container } = renderView();
    const link = container.querySelector('a');
    expect(link).not.toBeNull();
    expect(link!.getAttribute('href')).toContain('https://custom.api.example.com/credits');
  });

  it('shows Retrying… state on failed prompt while send is pending', async () => {
    // eslint-disable-next-line init-declarations -- resolved inside Promise constructor
    let resolveSend!: (value: boolean | PromiseLike<boolean>) => void;
    // eslint-disable-next-line promise/avoid-new -- Promise is the standard pattern for delayed resolution in tests
    const sendPromise = new Promise<boolean>(resolve => {
      resolveSend = resolve;
    });
    mockManager.send.mockReturnValue(sendPromise);

    storedAtomValues['failedPrompt'] = 'hello world';
    storedAtomValues['isStreaming'] = false;
    storedAtomValues['sessionConfig'] = { mode: 'code', model: 'gpt-4' };

    const { container } = renderView();
    expect(container.textContent).toContain('Message failed to send');

    const retryBtn = [...container.querySelectorAll('button')].find(b => b.textContent === 'Retry');
    expect(retryBtn).not.toBeNull();
    fireEvent.click(retryBtn!);

    await vi.waitFor(() => {
      const updated = container.querySelector('button[disabled]');
      expect(updated?.textContent).toBe('Retrying…');
    });

    resolveSend(true);
    await sendPromise;
  });

  it('hides failed prompt row when retry succeeds (send returns true)', async () => {
    mockManager.send.mockResolvedValue(true);

    storedAtomValues['failedPrompt'] = 'hello world';
    storedAtomValues['isStreaming'] = false;
    storedAtomValues['sessionConfig'] = { mode: 'code', model: 'gpt-4' };

    const { container } = renderView();
    expect(container.textContent).toContain('Message failed to send');

    const retryBtn = [...container.querySelectorAll('button')].find(b => b.textContent === 'Retry');
    fireEvent.click(retryBtn!);

    await vi.waitFor(() => {
      // Row should be hidden after successful retry
      expect(container.textContent).not.toContain('Message failed to send');
    });

    expect(mockManager.clearError).toHaveBeenCalledWith();
  });

  it('keeps failed prompt row when retry fails (send returns false)', async () => {
    mockManager.send.mockResolvedValue(false);

    storedAtomValues['failedPrompt'] = 'hello world';
    storedAtomValues['isStreaming'] = false;
    storedAtomValues['sessionConfig'] = { mode: 'code', model: 'gpt-4' };

    const { container } = renderView();
    expect(container.textContent).toContain('Message failed to send');

    const retryBtn = [...container.querySelectorAll('button')].find(b => b.textContent === 'Retry');
    fireEvent.click(retryBtn!);

    // Row should remain visible and button should be re-enabled after failed retry.
    await vi.waitFor(() => {
      expect(container.textContent).toContain('Message failed to send');
      const retryBtnAfter = [...container.querySelectorAll('button')].find(
        b => b.textContent === 'Retry'
      );
      expect(retryBtnAfter).not.toBeNull();
      expect(retryBtnAfter!.getAttribute('disabled')).toBeNull();
    });
  });

  it('shows Retrying… on error atom Retry while switchSession is pending', async () => {
    // eslint-disable-next-line init-declarations -- resolved inside Promise constructor
    let resolveSwitch!: (value: void | PromiseLike<void>) => void;
    // eslint-disable-next-line promise/avoid-new -- Promise is the standard pattern for delayed resolution in tests
    const switchPromise = new Promise<void>(resolve => {
      resolveSwitch = resolve;
    });
    mockManager.switchSession.mockReturnValue(switchPromise);

    storedAtomValues['error'] = 'Connection lost.';
    storedAtomValues['isStreaming'] = false;

    const { container } = renderView();
    const retryBtn = [...container.querySelectorAll('button')].find(b => b.textContent === 'Retry');
    expect(retryBtn).not.toBeNull();
    fireEvent.click(retryBtn!);

    await vi.waitFor(() => {
      const updated = container.querySelector('button[disabled]');
      expect(updated?.textContent).toBe('Retrying…');
    });

    resolveSwitch();
    await switchPromise;
  });

  it('shows blocking card error inline when answerQuestion fails', async () => {
    mockManager.answerQuestion.mockRejectedValue(new Error('boom'));

    storedAtomValues['activeQuestion'] = {
      requestId: 'q-v',
      questions: [
        {
          question: 'Which file?',
          header: 'File',
          options: [{ label: 'a.ts', description: '' }],
        },
      ],
    };

    const { container } = renderView();
    expect(container.textContent).toContain('File');

    // Clicking the option submits the single-question prompt immediately.
    const optionBtn = [...container.querySelectorAll('button')].find(b =>
      b.textContent?.includes('a.ts')
    );
    expect(optionBtn).not.toBeNull();
    fireEvent.click(optionBtn!);

    // Card component catches the error and shows its own inline message
    await vi.waitFor(() => {
      expect(container.textContent).toContain('Failed to submit answer');
    });

    // Buttons should be re-enabled (card component re-enables after error)
    const optionBtnAfter = [...container.querySelectorAll('button')].find(b =>
      b.textContent?.includes('a.ts')
    );
    expect(optionBtnAfter?.getAttribute('disabled')).toBeNull();
  });

  it('shows blocking card error inline when rejectQuestion fails', async () => {
    mockManager.rejectQuestion.mockRejectedValue(new Error('boom'));

    storedAtomValues['activeQuestion'] = {
      requestId: 'q-v',
      questions: [
        {
          question: 'Proceed?',
          header: 'Confirm',
          options: [{ label: 'yes', description: '' }],
        },
      ],
    };

    const { container } = renderView();
    const dismissBtn = [...container.querySelectorAll('button')].find(b =>
      b.textContent?.includes('Dismiss')
    );
    expect(dismissBtn).not.toBeNull();
    fireEvent.click(dismissBtn!);

    // Card component catches error and shows inline message
    await vi.waitFor(() => {
      expect(container.textContent).toContain('Failed to dismiss');
    });
  });

  it('shows blocking card error inline when respondToPermission fails', async () => {
    mockManager.respondToPermission.mockRejectedValue(new Error('boom'));

    storedAtomValues['activePermission'] = {
      requestId: 'perm-v',
      permission: 'read_file permission',
      patterns: ['src/**/*.ts'],
      metadata: {},
      always: [],
    };

    const { container } = renderView();
    const onceBtn = [...container.querySelectorAll('button')].find(b =>
      b.textContent?.includes('Yes, once')
    );
    expect(onceBtn).not.toBeNull();
    fireEvent.click(onceBtn!);

    // Card component catches error and shows inline message
    await vi.waitFor(() => {
      expect(container.textContent).toContain('Failed to respond');
    });
  });

  it('hides status error Retry when failedPrompt is set (keeps Dismiss)', () => {
    storedAtomValues['statusIndicator'] = {
      type: 'error',
      message: 'Connection lost. Please retry.',
      timestamp: Date.now(),
    };
    storedAtomValues['failedPrompt'] = 'hello world';
    storedAtomValues['isStreaming'] = false;

    const { container } = renderView();

    // Dismiss is still present
    expect(container.textContent).toContain('Dismiss');
    // Retry from the status indicator must NOT be present
    const retryBtns = [...container.querySelectorAll('button')].filter(
      b => b.textContent === 'Retry'
    );
    // The only Retry button should be the failed-prompt one
    expect(retryBtns).toHaveLength(1);
    // Verify it's the failed-prompt retry (not the status retry)
    expect(container.textContent).toContain('Message failed to send');
  });

  it('shows Retry in status error when failedPrompt is null', () => {
    storedAtomValues['statusIndicator'] = {
      type: 'error',
      message: 'Connection lost. Please retry.',
      timestamp: Date.now(),
    };
    storedAtomValues['failedPrompt'] = null;
    storedAtomValues['isStreaming'] = false;

    const { container } = renderView();

    expect(container.textContent).toContain('Dismiss');
    expect(container.textContent).toContain('Retry');
  });

  it('reports that a retry re-dialed into the same failure', async () => {
    /* The open-failure path raises the status indicator without an error atom;
       this is the sequence the browser showed (open fails → Retry → same bar). */
    storedAtomValues['statusIndicator'] = {
      type: 'error',
      message: 'Service is unavailable right now. Please try again.',
      code: 'service-unavailable',
      timestamp: Date.now(),
    };
    storedAtomValues['failedPrompt'] = null;
    storedAtomValues['isStreaming'] = false;

    const { container } = renderView();
    const retryBtn = [...container.querySelectorAll('button')].find(b => b.textContent === 'Retry');
    expect(retryBtn).not.toBeNull();

    fireEvent.click(retryBtn!);

    await vi.waitFor(() => {
      expect(container.textContent).toContain('Retrying did not help');
    });
    expect(container.textContent?.match(/Retrying did not help/g)).toHaveLength(1);
    const labels = [...container.querySelectorAll('button')].map(button => button.textContent);
    expect(labels).not.toContain('Retry');
    expect(labels).toContain('Dismiss');
  });

  it('offers the way back instead of Retry when the session is gone', () => {
    storedAtomValues['statusIndicator'] = {
      type: 'error',
      message: 'This session is no longer available.',
      code: 'child-session-not-found',
      timestamp: Date.now(),
    };
    storedAtomValues['failedPrompt'] = null;
    storedAtomValues['isStreaming'] = false;

    const onBack = vi.fn();
    const { container } = renderView(onBack);

    const labels = [...container.querySelectorAll('button')].map(button => button.textContent);
    expect(labels).toContain('Back to sessions');
    expect(labels).not.toContain('Retry');

    const backBtn = [...container.querySelectorAll('button')].find(
      button => button.textContent === 'Back to sessions'
    );
    fireEvent.click(backBtn!);
    expect(onBack).toHaveBeenCalledWith();
  });

  it('includes sessionConfig.variant in send payload when present', () => {
    storedAtomValues['sessionConfig'] = { mode: 'code', model: 'gpt-4', variant: 'high' };
    storedAtomValues['canSend'] = true;
    storedAtomValues['isStreaming'] = false;

    const { container } = renderView();

    // Type text and send
    const textarea = container.querySelector('textarea');
    expect(textarea).not.toBeNull();
    fireEvent.change(textarea!, { target: { value: 'hello' } });

    const sendBtn = [...container.querySelectorAll('button')].find(
      b => b.textContent === 'Send message'
    );
    expect(sendBtn).not.toBeNull();
    fireEvent.click(sendBtn!);

    expect(mockManager.send).toHaveBeenCalledWith({
      payload: { type: 'prompt', prompt: 'hello', mode: 'code', model: 'gpt-4', variant: 'high' },
    });
  });

  it('omits variant from send payload when sessionConfig.variant is absent', () => {
    storedAtomValues['sessionConfig'] = { mode: 'code', model: 'gpt-4' };
    storedAtomValues['canSend'] = true;
    storedAtomValues['isStreaming'] = false;

    const { container } = renderView();

    const textarea = container.querySelector('textarea');
    fireEvent.change(textarea!, { target: { value: 'hello' } });

    const sendBtn = [...container.querySelectorAll('button')].find(
      b => b.textContent === 'Send message'
    );
    fireEvent.click(sendBtn!);

    expect(mockManager.send.mock.calls.length).toBeGreaterThan(0);
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access -- test validates shape via assertions
    const payload = mockManager.send.mock.calls[0]?.[0]?.payload;
    expect(payload).toBeDefined();
    expect(payload).not.toHaveProperty('variant');
  });

  it('includes sessionConfig.variant in failed-prompt retry payload when present', () => {
    storedAtomValues['sessionConfig'] = { mode: 'code', model: 'gpt-4', variant: 'high' };
    storedAtomValues['failedPrompt'] = 'hello world';
    storedAtomValues['isStreaming'] = false;

    const { container } = renderView();

    const retryBtn = [...container.querySelectorAll('button')].find(b => b.textContent === 'Retry');
    fireEvent.click(retryBtn!);

    expect(mockManager.send).toHaveBeenCalledWith({
      payload: {
        type: 'prompt',
        prompt: 'hello world',
        mode: 'code',
        model: 'gpt-4',
        variant: 'high',
      },
    });
  });

  it('hides failed-prompt banner after a new composer send', async () => {
    storedAtomValues['failedPrompt'] = 'old failed message';
    storedAtomValues['sessionConfig'] = { mode: 'code', model: 'gpt-4' };
    storedAtomValues['canSend'] = true;
    storedAtomValues['isStreaming'] = false;

    const { container } = renderView();

    // Banner is visible initially
    expect(container.textContent).toContain('Message failed to send');

    // Type text and send
    const textarea = container.querySelector('textarea');
    fireEvent.change(textarea!, { target: { value: 'new message' } });

    const sendBtn = [...container.querySelectorAll('button')].find(
      b => b.textContent === 'Send message'
    );
    fireEvent.click(sendBtn!);

    await vi.waitFor(() => {
      expect(container.textContent).not.toContain('Message failed to send');
    });
  });

  it('shows Working while a send is in flight, before the stream starts', async () => {
    storedAtomValues['sessionConfig'] = { mode: 'code', model: 'gpt-4' };
    storedAtomValues['canSend'] = true;
    storedAtomValues['isStreaming'] = false;

    const { container } = renderView();
    expect(container.textContent).not.toContain('Working');

    const textarea = container.querySelector('textarea');
    fireEvent.change(textarea!, { target: { value: 'run the tests' } });
    const sendBtn = [...container.querySelectorAll('button')].find(
      b => b.textContent === 'Send message'
    );
    fireEvent.click(sendBtn!);

    // The agent has the prompt but has not streamed yet: say so rather than
    // Leaving a dead composer and an unchanged transcript.
    await vi.waitFor(() => {
      expect(container.textContent).toContain('Working');
    });
  });

  it('stops claiming work when the send fails', async () => {
    mockManager.send.mockResolvedValue(false);
    storedAtomValues['sessionConfig'] = { mode: 'code', model: 'gpt-4' };
    storedAtomValues['canSend'] = true;
    storedAtomValues['isStreaming'] = false;

    const { container } = renderView();
    const textarea = container.querySelector('textarea');
    fireEvent.change(textarea!, { target: { value: 'run the tests' } });
    fireEvent.click(
      [...container.querySelectorAll('button')].find(b => b.textContent === 'Send message')!
    );

    await vi.waitFor(() => {
      expect(container.textContent).not.toContain('Working');
    });
  });

  it('keeps failed-prompt banner when composer send returns false', async () => {
    mockManager.send.mockResolvedValue(false);

    storedAtomValues['failedPrompt'] = 'old failed message';
    storedAtomValues['sessionConfig'] = { mode: 'code', model: 'gpt-4' };
    storedAtomValues['canSend'] = true;
    storedAtomValues['isStreaming'] = false;

    const { container } = renderView();

    // Banner is visible initially
    expect(container.textContent).toContain('Message failed to send');

    // Type text and send
    const textarea = container.querySelector('textarea');
    fireEvent.change(textarea!, { target: { value: 'new message' } });

    const sendBtn = [...container.querySelectorAll('button')].find(
      b => b.textContent === 'Send message'
    );
    fireEvent.click(sendBtn!);

    await vi.waitFor(() => {
      // eslint-disable-next-line jest/prefer-called-with -- checking call count not args
      expect(mockManager.send).toHaveBeenCalled();
    });

    expect(container.textContent).toContain('Message failed to send');
  });

  it('keeps failed-prompt banner when composer send rejects', async () => {
    mockManager.send.mockRejectedValue(new Error('send failed'));

    storedAtomValues['failedPrompt'] = 'old failed message';
    storedAtomValues['sessionConfig'] = { mode: 'code', model: 'gpt-4' };
    storedAtomValues['canSend'] = true;
    storedAtomValues['isStreaming'] = false;

    const { container } = renderView();

    // Banner is visible initially
    expect(container.textContent).toContain('Message failed to send');

    // Type text and send
    const textarea = container.querySelector('textarea');
    fireEvent.change(textarea!, { target: { value: 'new message' } });

    const sendBtn = [...container.querySelectorAll('button')].find(
      b => b.textContent === 'Send message'
    );
    fireEvent.click(sendBtn!);

    await vi.waitFor(() => {
      // eslint-disable-next-line jest/prefer-called-with -- checking call count not args
      expect(mockManager.send).toHaveBeenCalled();
    });

    expect(container.textContent).toContain('Message failed to send');
  });

  it('reshows failed-prompt banner when a different failed prompt arrives after send', async () => {
    storedAtomValues['failedPrompt'] = 'old failed message';
    storedAtomValues['sessionConfig'] = { mode: 'code', model: 'gpt-4' };
    storedAtomValues['canSend'] = true;
    storedAtomValues['isStreaming'] = false;

    const { container, rerender } = renderView();
    expect(container.textContent).toContain('Message failed to send');

    // Send a new message — banner hides
    const textarea = container.querySelector('textarea');
    fireEvent.change(textarea!, { target: { value: 'new message' } });
    const sendBtn = [...container.querySelectorAll('button')].find(
      b => b.textContent === 'Send message'
    );
    fireEvent.click(sendBtn!);

    await vi.waitFor(() => {
      expect(container.textContent).not.toContain('Message failed to send');
    });

    // A new failed prompt arrives — banner should reappear
    storedAtomValues['failedPrompt'] = 'another failure';
    const { AgentsSessionView } = agentsSessionView;
    rerender(
      withQueryClient(h(AgentsSessionView, { kiloSessionId: 'ses-test-1', onBack: () => {} }))
    );
    await vi.waitFor(() => {
      expect(container.textContent).toContain('Message failed to send');
    });
  });

  it('includes organizationId in status indicator credits link as org route', () => {
    storedOrganizationId = 'org-test-123';

    storedAtomValues['statusIndicator'] = {
      type: 'error',
      message: 'Insufficient credits. Please add at least $1.',
      timestamp: Date.now(),
    };
    storedAtomValues['isStreaming'] = false;

    const { container } = renderView();
    const link = container.querySelector('a');
    expect(link).not.toBeNull();
    expect(link!.getAttribute('href')).toContain('/organizations/org-test-123');
  });

  it('uses /credits route in status indicator link when no org', () => {
    storedOrganizationId = null;

    storedAtomValues['statusIndicator'] = {
      type: 'error',
      message: 'Insufficient credits. Please add at least $1.',
      timestamp: Date.now(),
    };
    storedAtomValues['isStreaming'] = false;

    const { container } = renderView();
    const link = container.querySelector('a');
    expect(link).not.toBeNull();
    expect(link!.getAttribute('href')).toContain('/credits');
    expect(link!.getAttribute('href')).not.toContain('/organizations/');
  });

  it('includes organizationId in error row credits link as org route', () => {
    storedOrganizationId = 'org-test-123';
    storedAtomValues['error'] =
      'Insufficient credits. Please add at least $1 to continue using Cloud Agent.';

    const { container } = renderView();
    const link = container.querySelector('a');
    expect(link).not.toBeNull();
    expect(link!.getAttribute('href')).toContain('/organizations/org-test-123');
  });

  it('uses /credits route in error row credits link when no org', () => {
    storedOrganizationId = null;
    storedAtomValues['error'] =
      'Insufficient credits. Please add at least $1 to continue using Cloud Agent.';

    const { container } = renderView();
    const link = container.querySelector('a');
    expect(link).not.toBeNull();
    expect(link!.getAttribute('href')).toContain('/credits');
    expect(link!.getAttribute('href')).not.toContain('/organizations/');
  });

  it('reshows failed-prompt banner when composer re-sends same text that then fails', async () => {
    mockManager.send.mockResolvedValue(true);
    storedAtomValues['failedPrompt'] = 'hello world';
    storedAtomValues['isStreaming'] = false;
    storedAtomValues['sessionConfig'] = { mode: 'code', model: 'gpt-4' };
    storedAtomValues['canSend'] = true;

    const { container } = renderView();
    expect(container.textContent).toContain('Message failed to send');

    const retryBtn = [...container.querySelectorAll('button')].find(b => b.textContent === 'Retry');
    fireEvent.click(retryBtn!);
    await vi.waitFor(() => {
      expect(container.textContent).not.toContain('Message failed to send');
    });

    mockManager.send.mockResolvedValue(false);

    const textarea = container.querySelector('textarea');
    fireEvent.change(textarea!, { target: { value: 'hello world' } });
    const sendBtn = [...container.querySelectorAll('button')].find(
      b => b.textContent === 'Send message'
    );
    fireEvent.click(sendBtn!);

    // Row should reappear — retrySucceeded was reset before send, and send returned false
    await vi.waitFor(() => {
      expect(container.textContent).toContain('Message failed to send');
    });
  });

  it('re-exposes status indicator Retry after failed-prompt retry succeeds', async () => {
    mockManager.send.mockResolvedValue(true);
    storedAtomValues['statusIndicator'] = {
      type: 'error',
      message: 'Connection lost. Please retry.',
      timestamp: Date.now(),
    };
    storedAtomValues['failedPrompt'] = 'hello world';
    storedAtomValues['isStreaming'] = false;
    storedAtomValues['sessionConfig'] = { mode: 'code', model: 'gpt-4' };

    const { container } = renderView();

    // Both rows visible: status indicator and failed-prompt banner
    expect(container.textContent).toContain('Connection lost');
    expect(container.textContent).toContain('Message failed to send');

    // Status Retry is suppressed while failed-prompt row is visible
    let retryBtns = [...container.querySelectorAll('button')].filter(
      b => b.textContent === 'Retry'
    );
    // only the failed-prompt Retry
    expect(retryBtns).toHaveLength(1);

    // Click failed-prompt Retry — succeeds, row hides
    fireEvent.click(retryBtns[0]!);
    await vi.waitFor(() => {
      expect(container.textContent).not.toContain('Message failed to send');
    });

    // Now status indicator Retry should reappear (retrySucceeded is true)
    retryBtns = [...container.querySelectorAll('button')].filter(b => b.textContent === 'Retry');
    expect(retryBtns).toHaveLength(1);
    expect(container.textContent).toContain('Dismiss');
  });

  it('shows Add credits instead of Retry and suppresses failed-prompt banner for credits errors', () => {
    storedAtomValues['error'] = 'Insufficient credits. Please add at least $1 to continue.';
    storedAtomValues['failedPrompt'] = 'hello world';
    storedAtomValues['isStreaming'] = false;

    const { container } = renderView();

    expect(container.textContent).toContain('Add credits');
    expect(container.textContent).not.toContain('Message failed to send');
    expect([...container.querySelectorAll('button')].every(b => b.textContent !== 'Retry')).toBe(
      true
    );
  });

  it('suppresses error atom Retry while failed-prompt recovery is active', () => {
    storedAtomValues['error'] = 'Connection lost. Please retry in a moment.';
    storedAtomValues['failedPrompt'] = 'hello world';
    storedAtomValues['isStreaming'] = false;

    const { container } = renderView();

    // Both rows visible
    expect(container.textContent).toContain('Connection lost');
    expect(container.textContent).toContain('Message failed to send');

    // Error atom Retry must not appear — only the failed-prompt Retry should be present
    const retryBtns = [...container.querySelectorAll('button')].filter(
      b => b.textContent === 'Retry'
    );
    expect(retryBtns).toHaveLength(1);
    expect(container.textContent).toContain('Message failed to send');
  });

  it('re-exposes error atom Retry after failed-prompt retry succeeds', async () => {
    mockManager.send.mockResolvedValue(true);
    storedAtomValues['error'] = 'Connection lost. Please retry in a moment.';
    storedAtomValues['failedPrompt'] = 'hello world';
    storedAtomValues['isStreaming'] = false;
    storedAtomValues['sessionConfig'] = { mode: 'code', model: 'gpt-4' };

    const { container } = renderView();

    // Error Retry is suppressed while failed-prompt recovery row is visible
    let retryBtns = [...container.querySelectorAll('button')].filter(
      b => b.textContent === 'Retry'
    );
    // only the failed-prompt Retry
    expect(retryBtns).toHaveLength(1);

    // Click failed-prompt Retry — succeeds, row hides
    fireEvent.click(retryBtns[0]!);
    await vi.waitFor(() => {
      expect(container.textContent).not.toContain('Message failed to send');
    });

    // Now error atom Retry should reappear (retrySucceeded is true)
    retryBtns = [...container.querySelectorAll('button')].filter(b => b.textContent === 'Retry');
    expect(retryBtns).toHaveLength(1);
    expect(container.textContent).toContain('Connection lost');
  });

  it('keeps failed-prompt Retry visible even when error atom is also set', () => {
    storedAtomValues['error'] = 'Connection lost. Please retry in a moment.';
    storedAtomValues['failedPrompt'] = 'hello world';
    storedAtomValues['isStreaming'] = false;

    const { container } = renderView();

    // The failed-prompt retry row is still shown with its Retry button
    expect(container.textContent).toContain('Message failed to send');
    const retryBtns = [...container.querySelectorAll('button')].filter(
      b => b.textContent === 'Retry'
    );
    expect(retryBtns).toHaveLength(1);
  });

  it('defaults mode to code when sessionConfig.mode is empty string', () => {
    storedAtomValues['sessionConfig'] = { mode: '', model: 'gpt-4' };
    storedAtomValues['canSend'] = true;
    storedAtomValues['isStreaming'] = false;

    const { container } = renderView();

    const textarea = container.querySelector('textarea');
    fireEvent.change(textarea!, { target: { value: 'hello' } });

    const sendBtn = [...container.querySelectorAll('button')].find(
      b => b.textContent === 'Send message'
    );
    fireEvent.click(sendBtn!);

    expect(mockManager.send).toHaveBeenCalledWith({
      payload: { type: 'prompt', prompt: 'hello', mode: 'code', model: 'gpt-4' },
    });
  });

  it('defaults mode to code on failed-prompt retry when sessionConfig.mode is empty string', () => {
    storedAtomValues['sessionConfig'] = { mode: '', model: 'gpt-4' };
    storedAtomValues['failedPrompt'] = 'hello world';
    storedAtomValues['isStreaming'] = false;

    const { container } = renderView();

    const retryBtn = [...container.querySelectorAll('button')].find(b => b.textContent === 'Retry');
    fireEvent.click(retryBtn!);

    expect(mockManager.send).toHaveBeenCalledWith({
      payload: {
        type: 'prompt',
        prompt: 'hello world',
        mode: 'code',
        model: 'gpt-4',
      },
    });
  });

  it('normalizes a missing sessionConfig for composer send', () => {
    storedAtomValues['sessionConfig'] = null;
    storedAtomValues['canSend'] = true;
    storedAtomValues['isStreaming'] = false;

    const { container } = renderView();
    const textarea = container.querySelector('textarea');
    fireEvent.change(textarea!, { target: { value: 'hello' } });
    fireEvent.click(
      [...container.querySelectorAll('button')].find(b => b.textContent === 'Send message')!
    );

    expect(mockManager.send).toHaveBeenLastCalledWith({
      payload: { type: 'prompt', prompt: 'hello', mode: 'code', model: '' },
    });
  });

  it('normalizes a missing sessionConfig for failed-prompt retry', () => {
    storedAtomValues['sessionConfig'] = null;
    storedAtomValues['failedPrompt'] = 'hello world';
    storedAtomValues['isStreaming'] = false;

    const { container } = renderView();
    const retryBtn = [...container.querySelectorAll('button')].find(b => b.textContent === 'Retry');
    fireEvent.click(retryBtn!);

    expect(mockManager.send).toHaveBeenLastCalledWith({
      payload: { type: 'prompt', prompt: 'hello world', mode: 'code', model: '' },
    });
  });

  it('defaults title to Session when fetchedSessionData.title is empty string', () => {
    storedAtomValues['fetchedSessionData'] = { title: '', gitUrl: null, gitBranch: null };

    const { container } = renderView();
    const h1 = container.querySelector('h1');
    expect(h1).not.toBeNull();
    expect(h1!.textContent).toBe('Session');
  });

  it('calls manager.destroy() on unmount', () => {
    vi.useFakeTimers();
    const { unmount } = renderView();
    expect(mockManager.destroy).not.toHaveBeenCalled();

    unmount();
    // destroy is deferred via setTimeout(0) — not called synchronously
    expect(mockManager.destroy).not.toHaveBeenCalled();
    vi.advanceTimersByTime(0);
    // eslint-disable-next-line vitest/prefer-called-times -- current linter also requires CalledOnce.
    expect(mockManager.destroy).toHaveBeenCalledOnce();
    vi.useRealTimers();
  });

  it('calls switchSession again after cleanup/re-setup (StrictMode simulation)', () => {
    vi.useFakeTimers();

    const { unmount } = renderView();
    // eslint-disable-next-line vitest/prefer-called-times -- current linter requires CalledOnce; avoiding contradiction
    expect(mockManager.switchSession).toHaveBeenCalledOnce();
    expect(mockManager.destroy).not.toHaveBeenCalled();

    // StrictMode cleanup: destroy is deferred via setTimeout(0)
    unmount();
    // Deferred by setTimeout — not called synchronously
    expect(mockManager.destroy).not.toHaveBeenCalled();

    // Advance timers — deferred destroy fires for the first StrictMode cycle
    vi.advanceTimersByTime(0);
    // eslint-disable-next-line vitest/prefer-called-times -- current linter requires CalledOnce; avoiding contradiction
    expect(mockManager.destroy).toHaveBeenCalledOnce();

    // Re-mount the same session — must reconnect rather than skip via stale guard.
    const { unmount: unmount2 } = renderView();
    expect(mockManager.switchSession).toHaveBeenCalledTimes(2);
    expect(mockManager.clearError).toHaveBeenCalledTimes(2);

    unmount2();
    vi.advanceTimersByTime(0);
    expect(mockManager.destroy).toHaveBeenCalledTimes(2);

    vi.useRealTimers();
  });

  it('preserves transport through StrictMode re-mount by cancelling deferred destroy', () => {
    vi.useFakeTimers();
    const { AgentsSessionView } = agentsSessionView;

    // Wrap in React StrictMode so React double-mounts the component.
    // This simulates the production/dev StrictMode cycle where:
    //   mount → effect (switchSession) → cleanup (defer destroy) → remount → effect (cancel + switchSession)
    const { unmount } = render(
      h(
        StrictMode,
        {},
        withQueryClient(h(AgentsSessionView, { kiloSessionId: 'ses-test-1', onBack: () => {} }))
      )
    );

    // StrictMode causes double mount: switchSession fires twice within the same component instance.
    // The first cleanup's deferred destroy was cancelled by the second effect's clearTimeout.
    expect(mockManager.switchSession).toHaveBeenCalledTimes(2);
    expect(mockManager.clearError).toHaveBeenCalledTimes(2);

    // Advance timers — no destroy should have fired because the first cleanup's
    // setTimeout was cancelled by the second effect (shared destroyTimerRef).
    vi.advanceTimersByTime(0);
    expect(mockManager.destroy).not.toHaveBeenCalled();

    // Final unmount: the second effect's cleanup defers destroy
    unmount();
    vi.advanceTimersByTime(0);
    // eslint-disable-next-line vitest/prefer-called-times -- current linter requires CalledOnce; avoiding contradiction
    expect(mockManager.destroy).toHaveBeenCalledOnce();

    vi.useRealTimers();
  });

  const usageAtom = { contextTokens: 12_000, modelID: 'a/b', providerID: 'kilo' };
  const gatewayModel: KiloGatewayModelOption = {
    contextLength: 200_000,
    id: 'a/b',
    isPreferred: false,
    name: 'A B',
    variants: [],
  };

  it('hides the context indicator and reserves its slot before the first assistant reply', () => {
    const { container } = renderView();

    expect(container.querySelector('[aria-label^="Context usage"]')).toBeNull();
    expect(container.querySelector('span[aria-hidden="true"].size-8')).not.toBeNull();
  });

  it('hides the context indicator while the session is loading', () => {
    storedAtomValues['isLoading'] = true;
    storedAtomValues['contextUsage'] = usageAtom;
    const { container } = renderView();

    expect(container.querySelector('[aria-label^="Context usage"]')).toBeNull();
  });

  it('shows the context percentage when the gateway catalog knows the window', () => {
    storedAtomValues['contextUsage'] = usageAtom;
    storedModelOptions = [gatewayModel];
    const { container } = renderView();

    const summary = container.querySelector('[aria-label^="Context usage"]');
    expect(summary?.getAttribute('aria-label')).toBe('Context usage: 12,000 / 200,000 tokens (6%)');
  });

  it('shows tokens only when the context window is unknown', () => {
    storedAtomValues['contextUsage'] = { ...usageAtom, providerID: 'anthropic' };
    storedModelOptions = [gatewayModel];
    const { container } = renderView();

    const summary = container.querySelector('[aria-label^="Context usage"]');
    expect(summary?.getAttribute('aria-label')).toBe('Context usage: 12,000 tokens');
  });

  it('shows the larger of the persisted and live session cost, with compaction disabled', () => {
    storedAtomValues['contextUsage'] = usageAtom;
    storedAtomValues['totalCost'] = 1.5;
    storedAtomValues['fetchedSessionData'] = { title: 'T', totalCostMicrodollars: 2_500_000 };
    const { container } = renderView();

    expect(container.textContent).toContain('Session cost $2.5000');
    const compactBtn = [...container.querySelectorAll('button')].find(
      b => b.textContent === 'Compact now'
    );
    expect(compactBtn?.getAttribute('disabled')).not.toBeNull();
  });

  it('isolates transcript and context atom updates from the parent session view', () => {
    const storedMessage = (id: string): StoredMessage => ({
      info: {
        agent: '',
        cost: 0,
        id,
        mode: 'code',
        modelID: 'test',
        parentID: 'msg-parent',
        path: { cwd: '/', root: '/' },
        providerID: 'kilo',
        role: 'assistant',
        sessionID: 'ses-1',
        time: { completed: 3000, created: 2000 },
        tokens: { cache: { read: 0, write: 0 }, input: 0, output: 0, reasoning: 0 },
      },
      parts: [
        {
          id: `part-${id}`,
          messageID: id,
          sessionID: 'ses-1',
          text: 'Hello',
          type: 'text',
        },
      ],
    });
    storedModelOptions = [gatewayModel];
    storedAtomValues['contextUsage'] = usageAtom;
    storedAtomValues['fetchedSessionData'] = { title: 'T', totalCostMicrodollars: 0 };
    const { container } = renderView();
    const parentRenders = mockUseExtensionAgents.mock.calls.length;

    expect(container.textContent).toContain('No messages yet');
    expect(
      container.querySelector('[aria-label^="Context usage"]')?.getAttribute('aria-label')
    ).toBe('Context usage: 12,000 / 200,000 tokens (6%)');

    const setAtom = (label: string, value: unknown): void => {
      act(() => {
        storedAtomValues[label] = value;
        notifyAtom(label);
      });
    };

    setAtom('dynamicMessages', [storedMessage('msg-tail')]);
    expect(container.textContent).not.toContain('No messages yet');
    expect(mockUseExtensionAgents).toHaveBeenCalledTimes(parentRenders);

    setAtom('dynamicMessages', []);
    expect(container.textContent).toContain('No messages yet');
    expect(mockUseExtensionAgents).toHaveBeenCalledTimes(parentRenders);

    setAtom('staticMessages', [storedMessage('msg-1')]);
    expect(container.textContent).not.toContain('No messages yet');
    expect(mockUseExtensionAgents).toHaveBeenCalledTimes(parentRenders);

    setAtom('contextUsage', { ...usageAtom, contextTokens: 24_000 });
    expect(
      container.querySelector('[aria-label^="Context usage"]')?.getAttribute('aria-label')
    ).toBe('Context usage: 24,000 / 200,000 tokens (12%)');
    expect(mockUseExtensionAgents).toHaveBeenCalledTimes(parentRenders);

    setAtom('totalCost', 3.5);
    expect(container.textContent).toContain('Session cost $3.5000');
    expect(mockUseExtensionAgents).toHaveBeenCalledTimes(parentRenders);
  });

  const originalScrollIntoView = Object.getOwnPropertyDescriptor(
    Element.prototype,
    'scrollIntoView'
  );
  const originalOffsetHeight = Object.getOwnPropertyDescriptor(
    HTMLElement.prototype,
    'offsetHeight'
  );
  const originalScrollTo = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTo');

  const restoreProperty = (
    target: object,
    key: string,
    descriptor: PropertyDescriptor | undefined
  ): void => {
    if (descriptor) {
      Object.defineProperty(target, key, descriptor);
    } else {
      Reflect.deleteProperty(target, key);
    }
  };

  const restorePickerDomStubs = (): void => {
    restoreProperty(Element.prototype, 'scrollIntoView', originalScrollIntoView);
    restoreProperty(HTMLElement.prototype, 'offsetHeight', originalOffsetHeight);
    restoreProperty(Element.prototype, 'scrollTo', originalScrollTo);
  };

  function renderWithPicker(sessionType: string, protocol: string) {
    // Jsdom has no layout or scrolling; the virtualized picker needs the dialog
    // to report a viewport height before it mounts any rows.
    Element.prototype.scrollIntoView = () => {};
    Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
      configurable: true,
      get(this: HTMLElement) {
        return this.getAttribute('role') === 'dialog' ? 600 : 0;
      },
    });
    Object.defineProperty(Element.prototype, 'scrollTo', {
      configurable: true,
      value: () => {},
      writable: true,
    });
    storedModelOptions = [gatewayModel, { ...gatewayModel, id: 'c/d', name: 'C D' }];
    storedAtomValues['activeSessionType'] = sessionType;
    storedAtomValues['remoteModelState'] = {
      ownerConnectionId: null,
      protocol,
      refresh: 'idle',
    };
    storedAtomValues['canSend'] = true;
    const { AgentsSessionView } = agentsSessionView;
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const tree = () =>
      h(
        QueryClientProvider,
        { client },
        h(AgentsSessionView, { kiloSessionId: 'ses-test-1', onBack: () => {} })
      );
    const view = render(tree());
    return {
      ...view,
      rerenderView: () => {
        view.rerender(tree());
      },
    };
  }

  // eslint-disable-next-line vitest/no-hooks, vitest/prefer-hooks-on-top -- restore DOM stubs after picker tests
  afterEach(() => {
    restorePickerDomStubs();
  });

  it('shows the session model in the composer picker for a cloud-agent session', async () => {
    storedAtomValues['sessionConfig'] = { mode: 'code', model: 'a/b' };
    const { container } = renderWithPicker('cloud-agent', 'unknown');

    await vi.waitFor(() => {
      expect(container.querySelector('[aria-label="Model"]')).not.toBeNull();
    });
    expect(container.querySelector<HTMLElement>('[aria-label="Model"]')?.dataset['modelId']).toBe(
      'a/b'
    );
  });

  it('keeps the model picker memoized across unrelated streaming updates', async () => {
    storedAtomValues['sessionConfig'] = { mode: 'code', model: 'a/b' };
    const { container, rerenderView } = renderWithPicker('cloud-agent', 'unknown');

    await vi.waitFor(() => {
      expect(container.querySelector('[aria-label="Model"]')).not.toBeNull();
    });
    const pickerRenders = mockUseModelPreferences.mock.calls.length;
    expect(pickerRenders).toBeGreaterThan(0);

    storedAtomValues['isStreaming'] = true;
    rerenderView();

    expect(container.textContent).toContain('Stop');
    expect(mockUseModelPreferences).toHaveBeenCalledTimes(pickerRenders);
  });

  it('shows the in-session override instead of the session model', async () => {
    storedAtomValues['sessionConfig'] = { mode: 'code', model: 'a/b' };
    storedAtomValues['cloudAgentModelOverride'] = { model: 'c/d' };
    const { container } = renderWithPicker('cloud-agent', 'unknown');

    await vi.waitFor(() => {
      expect(container.querySelector<HTMLElement>('[aria-label="Model"]')?.dataset['modelId']).toBe(
        'c/d'
      );
    });
  });

  it('applies a pick to the cloud-agent override and persists it', async () => {
    storedAtomValues['sessionConfig'] = { mode: 'code', model: 'a/b' };
    const { container } = renderWithPicker('cloud-agent', 'unknown');

    await vi.waitFor(() => {
      expect(container.querySelector('[aria-label="Model"]')).not.toBeNull();
    });
    fireEvent.click(container.querySelector('[aria-label="Model"]')!);
    fireEvent.click(container.querySelector('[aria-label="C D"]')!);

    expect(mockManager.setCloudAgentModelOverride).toHaveBeenCalledWith({ model: 'c/d' });
    expect(mockManager.setRemoteModelOverride).not.toHaveBeenCalled();
    // The tRPC call runs inside the mutation, one microtask after the click.
    await vi.waitFor(() => {
      expect(mockSetLastSelected).toHaveBeenCalledWith({ model: 'c/d' });
    });
  });

  it('applies a pick to the legacy remote override', async () => {
    const { container } = renderWithPicker('remote', 'legacy');

    await vi.waitFor(() => {
      expect(container.querySelector('[aria-label="Model"]')).not.toBeNull();
    });
    fireEvent.click(container.querySelector('[aria-label="Model"]')!);
    fireEvent.click(container.querySelector('[aria-label="C D"]')!);

    expect(mockManager.setRemoteModelOverride).toHaveBeenCalledWith({
      selection: { model: { modelID: 'c/d', providerID: 'kilo' } },
      source: 'legacy-gateway',
    });
    expect(mockManager.setCloudAgentModelOverride).not.toHaveBeenCalled();
  });

  it('waits for the catalog of a remote session whose CLI owns the picker', async () => {
    const { container } = renderWithPicker('remote', 'v1');

    await vi.waitFor(() => {
      expect(container.textContent).toContain('Send message');
    });
    const picker = container.querySelector('[aria-label="Model"]');
    expect(picker).not.toBeNull();
    expect(picker?.hasAttribute('disabled')).toBe(true);
    expect(container.textContent).toContain('Loading models...');
  });

  it('renders the picker without a stored legacy session', async () => {
    storedAtomValues['activeSessionType'] = 'cloud-agent';
    storedAtomValues['canSend'] = true;
    const { container } = renderView();

    await vi.waitFor(() => {
      expect(container.textContent).toContain('Send message');
    });
    expect(container.querySelector('[aria-label="Model"]')).not.toBeNull();
  });
});
