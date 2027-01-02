/* eslint-disable max-lines -- one harness mounts the hint against each eligible, suppressed, connect, failure, and unmount state */
import { createElement } from 'react';
import type * as ReactI18next from 'react-i18next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { act, TestRenderer } from '@/test/renderer';

import {
  NewSessionGitHubIdentityHint,
  shouldShowGitHubIdentityHint,
} from './new-session-github-identity-hint';
import { useNewSessionGitHubIdentityHint } from './new-session-github-identity-hint-state';

type Authorization = { connected: boolean; revoked: boolean };

const queryState = vi.hoisted(() => ({
  data: undefined as Authorization | undefined,
  isLoading: false,
  isError: false,
  refetch: vi.fn(),
  connectMutateAsync: vi.fn(),
  invalidateQueries: vi.fn(),
  enabled: [] as boolean[],
  options: [] as { enabled?: boolean; networkMode?: string; refetchOnReconnect?: boolean }[],
}));

const dismissalState = vi.hoisted(() => ({
  isDismissed: false,
  hasLoaded: true,
  markDismissed: vi.fn(),
}));

const launchMock = vi.hoisted(() => vi.fn());
const toastError = vi.hoisted(() => vi.fn());
const mutationOptionsState = vi.hoisted(() => ({
  options: undefined as { networkMode?: string } | undefined,
}));

vi.mock('react-i18next', async importOriginal => {
  const actual = await importOriginal<typeof ReactI18next>();
  return {
    ...actual,
    useTranslation: () => {
      const instance = actual.getI18n();
      return { t: instance.t.bind(instance), i18n: instance };
    },
  };
});

vi.mock('react-native', () => ({ View: 'View' }));
vi.mock('@/components/ui/card', () => ({ Card: 'Card' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/icon-button', () => ({ IconButton: 'IconButton' }));
vi.mock('@/components/ui/icons', () => ({ Loader2: 'Loader2', X: 'X' }));
vi.mock('@/components/ui/spinning-icon', () => ({ SpinningIcon: 'SpinningIcon' }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ mutedForeground: '#777777', foreground: '#111111' }),
}));
vi.mock('@/lib/a11y/announcing-toast', () => ({
  announcingToast: { error: toastError },
}));
vi.mock('@/lib/pr-review/connect-gate-platform', () => ({
  launchConnectGateBrowser: launchMock,
}));
vi.mock('@/lib/hooks/use-github-identity-hint-dismissed', () => ({
  useGitHubIdentityHintDismissed: () => ({
    isDismissed: dismissalState.isDismissed,
    hasLoaded: dismissalState.hasLoaded,
  }),
  markGitHubIdentityHintDismissed: dismissalState.markDismissed,
}));
vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    githubApps: {
      getUserAuthorization: {
        queryOptions: () => ({}),
        queryKey: () => ['githubApps', 'getUserAuthorization'],
      },
      connectUserAuthorization: {
        mutationOptions: (options: object) => options,
      },
    },
  }),
}));
vi.mock('@tanstack/react-query', () => ({
  useQuery: (options: {
    enabled?: boolean;
    networkMode?: string;
    refetchOnReconnect?: boolean;
  }) => {
    queryState.enabled.push(options.enabled === true);
    queryState.options.push(options);
    return {
      data: queryState.data,
      isLoading: queryState.isLoading,
      isError: queryState.isError,
      refetch: queryState.refetch,
    };
  },
  useMutation: (options: { onError?: (error: Error) => void; networkMode?: string }) => {
    mutationOptionsState.options = options;
    return {
      mutateAsync: async () => {
        try {
          return await queryState.connectMutateAsync();
        } catch (error) {
          options.onError?.(error as Error);
          throw error;
        }
      },
    };
  },
  useQueryClient: () => ({ invalidateQueries: queryState.invalidateQueries }),
}));

const authorizationKey = ['githubApps', 'getUserAuthorization'];

type LaunchHandlers = {
  signal: AbortSignal;
  onOpenFailure: () => void;
  onReturn: () => Promise<void>;
};

type HintProps = {
  selectedRepo: string;
  selectedPlatform: 'github' | 'gitlab' | 'bitbucket' | null;
  settled: boolean;
  isCloneEntry: boolean;
};

let mounted: TestRenderer.ReactTestRenderer | undefined = undefined;
let lastReady: boolean | undefined = undefined;

function HintHarness(props: HintProps) {
  const identity = useNewSessionGitHubIdentityHint({
    selectedRepo: props.selectedRepo,
    selectedPlatform: props.selectedPlatform,
    isCloneEntry: props.isCloneEntry,
  });
  lastReady = identity.ready;
  return createElement(NewSessionGitHubIdentityHint, { ...props, identity });
}

async function mountHint(overrides: Partial<HintProps> = {}) {
  await act(async () => {
    await Promise.resolve();
    mounted = TestRenderer.create(
      createElement(HintHarness, {
        selectedRepo: 'owner/repo',
        selectedPlatform: 'github',
        settled: true,
        isCloneEntry: false,
        ...overrides,
      })
    );
  });
  if (!mounted) {
    throw new Error('hint did not mount');
  }
  return mounted;
}

function cards(renderer: TestRenderer.ReactTestRenderer) {
  return renderer.root.findAllByType('Card' as never);
}

function button(renderer: TestRenderer.ReactTestRenderer) {
  return renderer.root.findAllByType('Button' as never)[0];
}

function press(node: TestRenderer.ReactTestInstance | undefined) {
  const onPress = node?.props.onPress as (() => void) | undefined;
  if (!onPress) {
    throw new Error('control has no onPress handler');
  }
  onPress();
}

// eslint-disable-next-line typescript-eslint/promise-function-async -- conflicting require-await rule
function flushTasks(): Promise<void> {
  return new Promise(resolve => {
    setTimeout(resolve, 0);
  });
}

beforeEach(() => {
  queryState.data = { connected: false, revoked: false };
  queryState.isLoading = false;
  queryState.isError = false;
  queryState.refetch.mockReset().mockResolvedValue(undefined);
  queryState.connectMutateAsync.mockReset();
  queryState.invalidateQueries.mockReset().mockResolvedValue(undefined);
  queryState.enabled = [];
  queryState.options = [];
  lastReady = undefined;
  dismissalState.isDismissed = false;
  dismissalState.hasLoaded = true;
  dismissalState.markDismissed.mockReset();
  launchMock.mockReset().mockResolvedValue(undefined);
  toastError.mockReset();
  mutationOptionsState.options = undefined;
});

afterEach(() => {
  act(() => {
    mounted?.unmount();
  });
  mounted = undefined;
});

describe('shouldShowGitHubIdentityHint', () => {
  type Eligibility = Parameters<typeof shouldShowGitHubIdentityHint>[0];
  const eligible: Eligibility = {
    selectedRepo: 'owner/repo',
    selectedPlatform: 'github',
    settled: true,
    isCloneEntry: false,
    hasDismissedLoaded: true,
    isDismissed: false,
    authorization: { connected: false, revoked: false },
    isLoading: false,
    isError: false,
  };

  it('shows for an eligible unconnected GitHub repository', () => {
    expect(shouldShowGitHubIdentityHint(eligible)).toBe(true);
  });

  const hiddenCases: readonly (readonly [string, Partial<Eligibility>])[] = [
    ['empty selection', { selectedRepo: '' }],
    ['GitLab repository', { selectedPlatform: 'gitlab' }],
    ['Bitbucket repository', { selectedPlatform: 'bitbucket' }],
    ['unsettled repository region', { settled: false }],
    ['clone entry', { isCloneEntry: true }],
    ['dismissal still loading', { hasDismissedLoaded: false }],
    ['dismissed', { isDismissed: true }],
    ['authorization absent', { authorization: undefined }],
    ['authorization loading', { isLoading: true }],
    ['authorization error', { isError: true }],
    ['identity connected', { authorization: { connected: true, revoked: false } }],
    ['identity revoked', { authorization: { connected: false, revoked: true } }],
  ];
  it.each(hiddenCases)('hides for %s', (_label, overrides) => {
    expect(shouldShowGitHubIdentityHint({ ...eligible, ...overrides })).toBe(false);
  });
});

describe('NewSessionGitHubIdentityHint mounted', () => {
  it('renders the card and enables the authorization query for an eligible repo', async () => {
    const renderer = await mountHint();

    expect(cards(renderer)).toHaveLength(1);
    expect(renderer.root.findAllByType('Text' as never)[0]?.props.children).toBe(
      i18n.t('agentChat.newSession.githubIdentityHintBody')
    );
    expect(button(renderer)?.props.children).toBe(
      i18n.t('agentChat.newSession.githubIdentityHintConnect')
    );
    const dismiss = renderer.root.findAllByType('IconButton' as never)[0];
    expect(dismiss?.props.accessibilityLabel).toBe(
      i18n.t('agentChat.newSession.githubIdentityHintDismiss')
    );
    expect(button(renderer)?.props.accessibilityLabel).toBe(
      i18n.t('agentChat.newSession.githubIdentityHintConnect')
    );
    expect(mutationOptionsState.options?.networkMode).toBe('always');
    expect(queryState.enabled).toEqual([true]);
  });

  it('starts the authorization query before the region settles but hides the card', async () => {
    const renderer = await mountHint({ settled: false });

    expect(cards(renderer)).toHaveLength(0);
    expect(queryState.enabled).toEqual([true]);
  });

  it('derives readiness synchronously from the authorization read state', async () => {
    queryState.isLoading = true;
    let renderer = await mountHint();
    expect(lastReady).toBe(false);

    act(() => {
      renderer.unmount();
    });
    mounted = undefined;
    queryState.isLoading = false;
    queryState.enabled = [];
    queryState.options = [];
    renderer = await mountHint();
    expect(lastReady).toBe(true);
  });

  it('derives readiness synchronously when the selection becomes a GitHub repo', async () => {
    queryState.isLoading = true;
    await mountHint({ selectedRepo: '', selectedPlatform: null });
    expect(lastReady).toBe(true);

    act(() => {
      mounted?.update(
        createElement(HintHarness, {
          selectedRepo: 'owner/repo',
          selectedPlatform: 'github',
          settled: true,
          isCloneEntry: false,
        })
      );
    });
    expect(lastReady).toBe(false);
  });

  it('settles the authorization read while offline so a paused query cannot report ready', async () => {
    await mountHint();

    expect(queryState.options[0]).toMatchObject({
      enabled: true,
      networkMode: 'always',
      refetchOnReconnect: true,
    });
  });

  const ineligibleCases: readonly (readonly [string, Partial<HintProps>])[] = [
    ['empty selection', { selectedRepo: '' }],
    ['GitLab repository', { selectedPlatform: 'gitlab' }],
    ['Bitbucket repository', { selectedPlatform: 'bitbucket' }],
    ['clone entry', { isCloneEntry: true }],
  ];
  it.each(ineligibleCases)(
    'renders nothing and disables the query for %s',
    async (_label, overrides) => {
      const renderer = await mountHint(overrides);

      expect(cards(renderer)).toHaveLength(0);
      expect(queryState.enabled).toEqual([false]);
    }
  );

  it.each([
    ['dismissal loading', { hasLoaded: false, isDismissed: false }],
    ['dismissed', { hasLoaded: true, isDismissed: true }],
  ])('renders nothing and disables the query when %s', async (_label, state) => {
    dismissalState.hasLoaded = state.hasLoaded;
    dismissalState.isDismissed = state.isDismissed;
    const renderer = await mountHint();

    expect(cards(renderer)).toHaveLength(0);
    expect(queryState.enabled).toEqual([false]);
  });

  it.each([
    ['connected', { connected: true, revoked: false }],
    ['revoked', { connected: false, revoked: true }],
  ])('hides when authorization is %s', async (_label, authorization) => {
    queryState.data = authorization;
    const renderer = await mountHint();

    expect(cards(renderer)).toHaveLength(0);
    expect(queryState.enabled).toEqual([true]);
  });

  it('hides while authorization is loading or errored', async () => {
    queryState.isLoading = true;
    let renderer = await mountHint();
    expect(cards(renderer)).toHaveLength(0);

    act(() => {
      renderer.unmount();
    });
    queryState.isLoading = false;
    queryState.isError = true;
    queryState.enabled = [];
    renderer = await mountHint();
    expect(cards(renderer)).toHaveLength(0);
  });

  it('connects through the browser and refreshes authorization on return', async () => {
    queryState.connectMutateAsync.mockResolvedValue({
      authorizationUrl: 'https://github.com/login/oauth/authorize',
    });
    const captured = {
      handlers: undefined as LaunchHandlers | undefined,
      signal: undefined as AbortSignal | undefined,
    };
    launchMock.mockImplementation(async (_url: string, launchHandlers: LaunchHandlers) => {
      captured.handlers = launchHandlers;
      captured.signal = launchHandlers.signal;
      await launchHandlers.onReturn();
    });
    const renderer = await mountHint();

    await act(async () => {
      press(button(renderer));
      await flushTasks();
    });

    expect(queryState.connectMutateAsync).toHaveBeenCalledTimes(1);
    expect(launchMock).toHaveBeenCalledWith(
      'https://github.com/login/oauth/authorize',
      expect.objectContaining({ signal: expect.any(AbortSignal) })
    );
    expect(captured.signal?.aborted).toBe(false);
    expect(captured.handlers?.onReturn).toBeDefined();
    expect(queryState.refetch).toHaveBeenCalledTimes(1);
    expect(queryState.invalidateQueries).toHaveBeenCalledWith({ queryKey: authorizationKey });
    expect(toastError).not.toHaveBeenCalled();
    expect(button(renderer)?.props.accessibilityState).toMatchObject({ busy: false });
  });

  it('shows a labeled spinner while connecting', async () => {
    const pending = Promise.withResolvers<{ authorizationUrl: string }>();
    queryState.connectMutateAsync.mockReturnValue(pending.promise);
    const renderer = await mountHint();

    await act(async () => {
      press(button(renderer));
      await Promise.resolve();
    });

    expect(button(renderer)?.props.disabled).toBe(true);
    expect(button(renderer)?.props.accessibilityLabel).toBe(
      i18n.t('agentChat.newSession.githubIdentityHintConnect')
    );
    expect(button(renderer)?.props.accessibilityState).toMatchObject({ busy: true });
    expect(renderer.root.findAllByType('SpinningIcon' as never)).toHaveLength(1);
    expect(
      renderer.root
        .findAllByType('Text' as never)
        .some(node => node.props.children === i18n.t('agentChat.sessionConnection.connecting'))
    ).toBe(true);

    await act(async () => {
      pending.resolve({ authorizationUrl: 'https://github.com/login/oauth/authorize' });
      await flushTasks();
    });
  });

  it('toasts a mutation failure without launching the browser', async () => {
    queryState.connectMutateAsync.mockRejectedValue(new Error('mutation failed'));
    const renderer = await mountHint();

    await act(async () => {
      press(button(renderer));
      await flushTasks();
    });

    expect(launchMock).not.toHaveBeenCalled();
    expect(toastError).toHaveBeenCalledWith(i18n.t('common.somethingWentWrong'));
    expect(button(renderer)?.props.accessibilityState).toMatchObject({ busy: false });
  });

  it('toasts a browser-open failure', async () => {
    queryState.connectMutateAsync.mockResolvedValue({
      authorizationUrl: 'https://github.com/login/oauth/authorize',
    });
    launchMock.mockImplementation((_url: string, launchHandlers: LaunchHandlers) => {
      launchHandlers.onOpenFailure();
    });
    const renderer = await mountHint();

    await act(async () => {
      press(button(renderer));
      await flushTasks();
    });

    expect(toastError).toHaveBeenCalledWith(i18n.t('authErrors.couldNotOpenBrowser'));
  });

  it('aborts the browser wait on unmount', async () => {
    queryState.connectMutateAsync.mockResolvedValue({
      authorizationUrl: 'https://github.com/login/oauth/authorize',
    });
    const pending = Promise.withResolvers<undefined>();
    const captured = { signal: undefined as AbortSignal | undefined };
    launchMock.mockImplementation((_url: string, launchHandlers: LaunchHandlers) => {
      captured.signal = launchHandlers.signal;
      return pending.promise;
    });
    const renderer = await mountHint();

    await act(async () => {
      press(button(renderer));
      await flushTasks();
    });
    expect(captured.signal?.aborted).toBe(false);

    await act(async () => {
      renderer.unmount();
      await Promise.resolve();
    });
    mounted = undefined;
    expect(captured.signal?.aborted).toBe(true);

    await act(async () => {
      pending.resolve(undefined);
      await Promise.resolve();
    });
  });

  it('dismissing an in-flight connect aborts the browser wait', async () => {
    queryState.connectMutateAsync.mockResolvedValue({
      authorizationUrl: 'https://github.com/login/oauth/authorize',
    });
    const pending = Promise.withResolvers<undefined>();
    const captured = { signal: undefined as AbortSignal | undefined };
    launchMock.mockImplementation((_url: string, launchHandlers: LaunchHandlers) => {
      captured.signal = launchHandlers.signal;
      return pending.promise;
    });
    const renderer = await mountHint();

    await act(async () => {
      press(button(renderer));
      await flushTasks();
    });
    const dismiss = renderer.root.findAllByType('IconButton' as never)[0];
    act(() => {
      press(dismiss);
    });
    expect(dismissalState.markDismissed).toHaveBeenCalledTimes(1);
    expect(captured.signal?.aborted).toBe(true);

    await act(async () => {
      pending.resolve(undefined);
      await Promise.resolve();
    });
  });

  it('dismissing before the mutation settles never launches the browser', async () => {
    const pending = Promise.withResolvers<{ authorizationUrl: string }>();
    queryState.connectMutateAsync.mockReturnValue(pending.promise);
    const renderer = await mountHint();

    await act(async () => {
      press(button(renderer));
      await Promise.resolve();
    });
    const dismiss = renderer.root.findAllByType('IconButton' as never)[0];
    act(() => {
      press(dismiss);
    });

    await act(async () => {
      pending.resolve({ authorizationUrl: 'https://github.com/login/oauth/authorize' });
      await flushTasks();
    });
    expect(launchMock).not.toHaveBeenCalled();
  });

  it('persists dismissal when the dismiss control is pressed', async () => {
    const renderer = await mountHint();
    const dismiss = renderer.root.findAllByType('IconButton' as never)[0];

    act(() => {
      press(dismiss);
    });

    expect(dismissalState.markDismissed).toHaveBeenCalledTimes(1);
  });
});
