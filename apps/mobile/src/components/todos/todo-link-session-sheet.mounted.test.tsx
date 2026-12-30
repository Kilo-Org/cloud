// The link-session sheet is a half-detent sheet whose body is a scroll view, so
// the native sheet cannot dismiss it on a gesture: the title row's close control
// is the one exit a sighted or screen-reader user can rely on, in every state
// (loading, error, empty, list). Android Back and the scrim stay armed through
// `enablePanDownToClose`, which the sheet wrapper hardcodes.
import { QueryClientProvider } from '@tanstack/react-query';
import type * as TanStackQuery from '@tanstack/react-query';
import { createContext, createElement, type ReactNode } from 'react';
import { act } from '@/test/renderer';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { TodoLinkSessionSheet } from './todo-link-session-sheet';
import { i18n } from '@/i18n';
import {
  renderWithProviders,
  type RenderWithProvidersResult,
  waitFor,
} from '@/test/render-with-providers';

type SessionCandidate = {
  sessionId: string;
  title: string | null;
  gitUrl: string | null;
};

const fetchCandidates = vi.hoisted(() => vi.fn<() => Promise<SessionCandidate[]>>());
const onClose = vi.hoisted(() => vi.fn<() => void>());
const onLink = vi.hoisted(() => vi.fn<(sessionId: string) => void>());
const sheetWork = vi.hoisted(() => ({
  observerCalls: 0,
  fetchCalls: 0,
  queryOptionsCalls: [] as [unknown, unknown][],
}));

type Mounted = RenderWithProvidersResult;

vi.mock('react-native', () => ({
  BackHandler: {
    addEventListener: () => ({ remove: () => undefined }),
  },
  Platform: { OS: 'ios' },
  Pressable: 'Pressable',
  ScrollView: 'ScrollView',
  View: 'View',
}));
vi.mock('@expo/ui/community/bottom-sheet', () => ({
  BottomSheet: (props: { children?: ReactNode }) =>
    createElement('BottomSheet', props, props.children),
}));
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/ui/activity-indicator', () => ({ ActivityIndicator: 'ActivityIndicator' }));
vi.mock('@/components/ui/icons', () => ({ X: 'X' }));
vi.mock('@/components/ui/text', () => ({
  Text: 'Text',
  // The text-class context is a real context, not a host tag; the real module is
  // not loadable under the react-native mock above.
  TextClassContext: createContext(''),
}));
// The row copy helpers reach native-backed storage and the intl cache; the
// close control does not depend on either, so they stay trivial here.
vi.mock('@/components/agents/session-detail-rename-state', () => ({
  namedSessionTitle: (title: string | null) => title,
}));
vi.mock('@kilocode/app-shared/git-url-project', () => ({
  formatGitUrlProject: (gitUrl: string) => gitUrl,
}));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ foreground: '#000', mutedForeground: '#666' }),
}));
vi.mock('@tanstack/react-query', async importOriginal => {
  const actual = (await importOriginal()) as typeof TanStackQuery;
  const { useEffect } = await import('react');
  const useQuery = (...args: unknown[]) => {
    useEffect(() => {
      sheetWork.observerCalls += 1;
    }, []);
    return (actual.useQuery as (...inner: unknown[]) => unknown)(...args);
  };
  return { ...actual, useQuery: useQuery as typeof actual.useQuery };
});
vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    todos: {
      items: {
        sessionCandidates: {
          queryOptions: (input: unknown, options: unknown) => {
            sheetWork.queryOptionsCalls.push([input, options]);
            return {
              queryKey: ['todo-session-candidates', input],
              queryFn: () => {
                sheetWork.fetchCalls += 1;
                return fetchCandidates();
              },
              retryDelay: 0,
            };
          },
        },
      },
    },
  }),
}));

type ControlProps = {
  accessibilityRole?: string;
  accessibilityLabel?: string;
  onPress?: () => void;
};

function controls(mounted: Mounted) {
  return (
    mounted.renderer.root
      // The renderer types `node.type` as RN's host-tag union, which does not
      // include the test's string stubs, so the tag reads as the unknown it is.
      .findAll(node => (node.type as string) === 'Pressable')
      .map(node => node.props as ControlProps)
  );
}

function closeControl(mounted: Mounted): ControlProps | undefined {
  return controls(mounted).find(control => control.accessibilityLabel === i18n.t('common.close'));
}

function sheetProps(mounted: Mounted) {
  return mounted.renderer.root.find(node => (node.type as string) === 'BottomSheet').props as {
    dismissGestures?: boolean;
  };
}

function bodyText(mounted: Mounted): string {
  return mounted.renderer.root
    .findAll(node => (node.type as string) === 'Text')
    .flatMap(node => node.children.filter(child => typeof child === 'string'))
    .join('\n');
}

function sheetElement(
  visible: boolean,
  gitUrl: string | null,
  linkedSessionIds: readonly string[] = []
) {
  return createElement(TodoLinkSessionSheet, {
    visible,
    todo: {
      id: 'todo-1',
      sessions: linkedSessionIds.map(sessionId => ({
        sessionId,
        title: null,
        status: null,
        prUrl: null,
        prVerified: false,
        lastActivityAt: null,
        origin: 'linked' as const,
        linkedAt: '2026-01-01T00:00:00.000Z',
      })),
    },
    list: { organizationId: 'org-1', gitUrl },
    onLink,
    onClose,
  });
}

async function mountSheet(
  gitUrl: string | null = null,
  visible = true,
  linkedSessionIds: readonly string[] = []
) {
  const mounted = await renderWithProviders(sheetElement(visible, gitUrl, linkedSessionIds));
  onTestFinished(mounted.unmount);
  return mounted;
}

async function updateSheetVisible(
  mounted: Mounted,
  visible: boolean,
  gitUrl: string | null = null
) {
  await act(async () => {
    mounted.renderer.update(
      createElement(
        QueryClientProvider,
        { client: mounted.queryClient },
        sheetElement(visible, gitUrl)
      )
    );
    await Promise.resolve();
  });
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  onClose.mockReset();
  onLink.mockReset();
  fetchCandidates.mockReset();
  sheetWork.observerCalls = 0;
  sheetWork.fetchCalls = 0;
  sheetWork.queryOptionsCalls = [];
});

describe('TodoLinkSessionSheet', () => {
  it('closes from the empty state, where no session row offers an exit', async () => {
    fetchCandidates.mockResolvedValue([]);
    const mounted = await mountSheet();
    await waitFor(() => bodyText(mounted).includes(i18n.t('todos.linkSession.empty')));

    const close = closeControl(mounted);
    expect(close).toBeDefined();
    act(() => {
      close?.onPress?.();
    });
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('closes from the candidate list and still links a picked session', async () => {
    fetchCandidates.mockResolvedValue([
      { sessionId: 'session-1', title: 'Refactor the parser', gitUrl: null },
      { sessionId: 'session-2', title: 'Fix the flake', gitUrl: null },
    ]);
    const mounted = await mountSheet();
    await waitFor(() => bodyText(mounted).includes('Fix the flake'));

    const close = closeControl(mounted);
    expect(close).toBeDefined();
    act(() => {
      close?.onPress?.();
    });
    expect(onClose).toHaveBeenCalledOnce();

    // The close control is one control among the rows, not a replacement for
    // them: picking a session still reports the choice and never closes first.
    const row = controls(mounted).find(control => control.accessibilityLabel === 'Fix the flake');
    act(() => {
      row?.onPress?.();
    });
    expect(onLink).toHaveBeenCalledWith('session-2');
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('keeps the close control while the sessions are still loading', async () => {
    fetchCandidates.mockReturnValue(new Promise(() => undefined));
    const mounted = await mountSheet();
    await waitFor(() => bodyText(mounted).includes(i18n.t('todos.linkSession.title')));

    const close = closeControl(mounted);
    expect(close).toBeDefined();
    act(() => {
      close?.onPress?.();
    });
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('mounts the query and rows only while presented and keeps them through dismissal', async () => {
    fetchCandidates.mockResolvedValue([
      { sessionId: 'session-1', title: 'Refactor the parser', gitUrl: null },
    ]);
    const mounted = await mountSheet(null, false);

    expect(sheetWork.observerCalls).toBe(0);
    expect(sheetWork.fetchCalls).toBe(0);
    expect(bodyText(mounted)).not.toContain('Refactor the parser');
    expect(
      mounted.renderer.root.findAll(node => (node.type as string) === 'BottomSheet')
    ).toHaveLength(0);

    await updateSheetVisible(mounted, true);
    await waitFor(() => bodyText(mounted).includes('Refactor the parser'));
    expect(sheetWork.observerCalls).toBe(1);
    expect(sheetWork.fetchCalls).toBe(1);

    await updateSheetVisible(mounted, false);
    // The presentation is still dismissing, so its content stays available.
    expect(bodyText(mounted)).toContain('Refactor the parser');
    expect(sheetWork.observerCalls).toBe(1);

    const bottomSheet = mounted.renderer.root.find(node => (node.type as string) === 'BottomSheet');
    await act(async () => {
      (bottomSheet.props as { onDismiss?: () => void }).onDismiss?.();
      await Promise.resolve();
    });
    await waitFor(
      () =>
        mounted.renderer.root.findAll(node => (node.type as string) === 'BottomSheet').length === 0
    );
    expect(bodyText(mounted)).not.toContain('Refactor the parser');
    expect(sheetWork.observerCalls).toBe(1);

    await updateSheetVisible(mounted, true);
    await waitFor(() => bodyText(mounted).includes('Refactor the parser'));
    expect(sheetWork.observerCalls).toBe(2);
  });

  it('turns off the native drag dismissal, because the body scrolls', async () => {
    fetchCandidates.mockResolvedValue([]);
    const mounted = await mountSheet('kilo-org/cloud');
    await waitFor(() => closeControl(mounted) !== undefined);

    // An enabled drag is claimed by the native sheet over the scroll view, so
    // dragging the list back up would dismiss the sheet mid-pick.
    expect(sheetProps(mounted).dismissGestures).toBe(false);
  });

  it('asks the narrow candidate query with a fresh cache and no infinite query', async () => {
    fetchCandidates.mockResolvedValue([]);
    const mounted = await mountSheet('kilo-org/cloud');
    await waitFor(() => closeControl(mounted) !== undefined);

    expect(sheetWork.queryOptionsCalls.length).toBeGreaterThan(0);
    expect(sheetWork.queryOptionsCalls).toEqual(
      sheetWork.queryOptionsCalls.map(() => [{ id: 'todo-1' }, { staleTime: 0 }])
    );
    expect(sheetWork.observerCalls).toBe(1);
  });

  it('hides rows already linked to the to-do while a refetch is in flight', async () => {
    fetchCandidates.mockResolvedValue([
      { sessionId: 'linked-1', title: 'Already linked', gitUrl: null },
      { sessionId: 'free-1', title: 'Still free', gitUrl: null },
    ]);
    const mounted = await mountSheet('kilo-org/cloud', true, ['linked-1']);
    await waitFor(() => bodyText(mounted).includes('Still free'));

    expect(bodyText(mounted)).not.toContain('Already linked');
  });
});
