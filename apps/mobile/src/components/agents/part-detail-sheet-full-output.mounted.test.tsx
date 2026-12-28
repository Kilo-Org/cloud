/* eslint-disable max-lines -- cohesive mounted suite for previewed tool-part loading states */
import { type ToolPart } from '@kilocode/cloud-agent-sdk';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  createElement,
  type ReactElement,
  type ReactNode,
  type Ref,
  useImperativeHandle,
} from 'react';
import { act, type TestRenderer } from '@/test/renderer';
import { renderWithProviders, waitFor } from '@/test/render-with-providers';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { PartDetailSheet } from './part-detail-sheet';
import { ToolDetailScopeProvider } from './tool-detail-scope-context';
import { toolDetailQueryKey } from './tool-part-detail-state';

const { personalQuery, organizationQuery } = vi.hoisted(() => ({
  personalQuery: vi.fn(),
  organizationQuery: vi.fn(),
}));

vi.mock('@/lib/trpc', () => ({
  trpcClient: {
    cloudAgentNext: {
      getSessionToolPartDetail: { query: personalQuery },
    },
    organizations: {
      cloudAgentNext: {
        getSessionToolPartDetail: { query: organizationQuery },
      },
    },
  },
}));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({
    background: '#000',
    info: '#60a5fa',
    warn: '#f2b05f',
    destructive: '#f28b7a',
  }),
}));
const scrollMock = vi.hoisted(() => ({
  scrollToEnd: vi.fn<(params?: { animated?: boolean }) => void>(),
}));
vi.mock('react-native', () => ({
  ScrollView: (props: { children?: ReactNode; ref?: Ref<typeof scrollMock> }) => {
    useImperativeHandle(props.ref, () => scrollMock, []);
    return createElement('ScrollView', { ...props, ref: undefined });
  },
  Pressable: 'Pressable',
  View: 'View',
  Platform: { OS: 'ios' },
  I18nManager: { isRTL: false },
  Keyboard: { dismiss: vi.fn() },
  useWindowDimensions: () => ({ width: 390, height: 844 }),
}));
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0 }),
}));
vi.mock('@/components/centered-state', () => ({ CenteredState: 'CenteredState' }));
vi.mock('@/components/centered-state-surface', () => ({ StateSurface: 'StateSurface' }));
vi.mock('./vanished-part-state', () => ({ VanishedPartState: 'VanishedPartState' }));
vi.mock('./tool-card-image-cache', () => ({
  isToolCardImagePending: () => false,
  useToolCardImageUri: () => undefined,
}));
vi.mock('@/components/sheet-header', () => ({ SheetHeader: 'SheetHeader' }));
vi.mock('@/components/ui/activity-indicator', () => ({ ActivityIndicator: 'ActivityIndicator' }));
vi.mock('@/components/ui/button', () => ({
  Button: ({ children, onPress }: { children?: ReactNode; onPress?: () => void }) =>
    createElement('Button', { onPress }, children),
}));
vi.mock('@/components/ui/icons', () => ({
  AlertCircle: 'AlertCircle',
  AlertTriangle: 'AlertTriangle',
  Cpu: 'Cpu',
  Eye: 'Eye',
  FileDiff: 'FileDiff',
  FilePlus: 'FilePlus',
  FileSearch: 'FileSearch',
  FolderOpen: 'FolderOpen',
  Globe: 'Globe',
  ListTodo: 'ListTodo',
  Pencil: 'Pencil',
  Plug: 'Plug',
  Search: 'Search',
  Sparkles: 'Sparkles',
  Terminal: 'Terminal',
}));
vi.mock('@/components/ui/text', async () => {
  const React = await import('react');
  return {
    Text: 'Text',
    TextClassContext: React.createContext<string | undefined>(undefined),
  };
});
vi.mock('@/components/ui/selectable-text', () => ({ SelectableText: 'SelectableText' }));
vi.mock('expo-haptics', () => ({ selectionAsync: vi.fn() }));
vi.mock('react-native-gesture-handler', () => ({ ScrollView: 'ScrollView' }));
vi.mock('@/lib/tool-summary-translation/use-translated-tool-summary', () => ({
  useTranslatedToolSummary: (text: string) => text,
}));
vi.mock('./tool-part-detail-body', () => ({
  ToolPartDetailBody: ({ part, resultModel }: { part: ToolPart; resultModel?: unknown }) =>
    createElement('ToolPartDetailBody', { part, resultModel }),
}));

const SESSION = 'workspace_11111111-1111-4111-8111-111111111111';
const KILO_SESSION = 'ses_root';
const marker = { version: 1, revision: 7, omitted: ['output'], omittedCount: 1, omittedBytes: 9 };

function bashPart(output: string, cloudDetail?: unknown): ToolPart {
  const part: ToolPart = {
    id: 'prt_1',
    messageID: 'msg_1',
    sessionID: KILO_SESSION,
    type: 'tool',
    callID: 'call_1',
    tool: 'bash',
    state: {
      status: 'completed',
      input: { command: 'cat big.log' },
      output,
      title: 'cat',
      metadata: {},
      time: { start: 1, end: 2 },
    },
    ...(cloudDetail === undefined ? {} : { cloudDetail }),
  };
  return part;
}

const previewPart = bashPart('preview', marker);
const completePart = bashPart('complete output');
const foundDetail = {
  kind: 'found',
  source: { version: 'v1' },
  revision: 7,
  part: completePart,
};

function sheetTree(
  part: ToolPart | null,
  visible: boolean,
  options: { organizationId?: string; scoped?: boolean } = {}
): ReactElement {
  const sheet = createElement(PartDetailSheet, {
    visible,
    part,
    onClose: vi.fn<() => void>(),
  });
  if (options.scoped === false) {
    return sheet;
  }
  return (
    <ToolDetailScopeProvider
      userId="user-1"
      cloudAgentSessionId={SESSION}
      organizationId={options.organizationId}
    >
      {sheet}
    </ToolDetailScopeProvider>
  );
}

function deferred<T>() {
  let settle: (value: T) => void = () => undefined;
  const promise = new Promise<T>(resolve => {
    settle = resolve;
  });
  return {
    promise,
    resolve: (value: T) => {
      settle(value);
    },
  };
}

function nodesOfType(renderer: TestRenderer.ReactTestRenderer, type: string) {
  return renderer.root.findAll(
    node => typeof node.type === 'string' && (node.type as string) === type
  );
}

function bodyPart(renderer: TestRenderer.ReactTestRenderer): ToolPart {
  const body = nodesOfType(renderer, 'ToolPartDetailBody')[0];
  if (!body) {
    throw new Error('ToolPartDetailBody not rendered');
  }
  return (body.props as { part: ToolPart }).part;
}

function statusNode(renderer: TestRenderer.ReactTestRenderer) {
  return renderer.root.findAll(
    node =>
      (node.props as { accessibilityLiveRegion?: unknown }).accessibilityLiveRegion === 'polite'
  )[0];
}

function textNodes(renderer: TestRenderer.ReactTestRenderer): string[] {
  return nodesOfType(renderer, 'Text').map(node => {
    const children = (node.props as { children?: unknown }).children;
    return typeof children === 'string' ? children : '';
  });
}

function retryButton(renderer: TestRenderer.ReactTestRenderer) {
  return nodesOfType(renderer, 'Button')[0];
}

beforeEach(() => {
  personalQuery.mockReset();
  organizationQuery.mockReset();
});

describe('PartDetailSheet previewed tool output', () => {
  it('never fetches for complete parts or closed previews', async () => {
    const { renderer, unmount } = await renderWithProviders(sheetTree(completePart, true));
    await waitFor(() => bodyPart(renderer).state.status === 'completed');
    expect(bodyPart(renderer).state).toMatchObject({ output: 'complete output' });
    expect(personalQuery).not.toHaveBeenCalled();
    unmount();

    const closed = await renderWithProviders(sheetTree(previewPart, false));
    await act(async () => {
      await new Promise(resolve => {
        setTimeout(resolve, 0);
      });
    });
    expect(personalQuery).not.toHaveBeenCalled();
    closed.unmount();
  });

  it('shows the preview with a reserved-height loading row until the complete output arrives', async () => {
    const pending = deferred<unknown>();
    personalQuery.mockReturnValue(pending.promise);
    const { renderer, unmount } = await renderWithProviders(sheetTree(previewPart, true));

    await waitFor(() =>
      textNodes(renderer).includes('Showing a preview. Loading the full output…')
    );
    expect(personalQuery).toHaveBeenCalledWith({
      sessionId: SESSION,
      kiloSessionId: KILO_SESSION,
      messageId: 'msg_1',
      partId: 'prt_1',
      callId: 'call_1',
    });
    expect(bodyPart(renderer).state).toMatchObject({ output: 'preview' });
    const loading = statusNode(renderer);
    expect(loading).toBeDefined();
    expect((loading?.props as { className?: string } | undefined)?.className).toContain('min-h-11');

    await act(() => {
      pending.resolve(foundDetail);
    });
    await waitFor(() => {
      const state = bodyPart(renderer).state;
      return state.status === 'completed' && state.output === 'complete output';
    });
    expect(bodyPart(renderer).state).toMatchObject({ output: 'complete output' });
    expect(statusNode(renderer)).toBeUndefined();
    expect(textNodes(renderer)).not.toContain('Showing a preview. Loading the full output…');
    unmount();
  });

  it('keeps the loaded complete output while the sheet dismisses', async () => {
    personalQuery.mockResolvedValue(foundDetail);
    const { renderer, queryClient, unmount } = await renderWithProviders(
      sheetTree(previewPart, true)
    );

    await waitFor(() => {
      const state = bodyPart(renderer).state;
      return state.status === 'completed' && state.output === 'complete output';
    });
    expect(bodyPart(renderer).state).toMatchObject({ output: 'complete output' });

    act(() => {
      renderer.update(
        createElement(QueryClientProvider, { client: queryClient }, sheetTree(previewPart, false))
      );
    });
    expect(bodyPart(renderer).state).toMatchObject({ output: 'complete output' });
    expect(textNodes(renderer)).not.toContain('Showing a preview. Loading the full output…');
    expect(statusNode(renderer)).toBeUndefined();
    unmount();
  });

  it('uses the organization procedure for organization transcripts', async () => {
    organizationQuery.mockResolvedValue({ kind: 'not_found' });
    const { renderer, unmount } = await renderWithProviders(
      sheetTree(previewPart, true, { organizationId: 'org-1' })
    );

    await waitFor(() =>
      textNodes(renderer).includes('The full output is no longer available. Showing a preview.')
    );
    expect(organizationQuery).toHaveBeenCalledWith({
      sessionId: SESSION,
      kiloSessionId: KILO_SESSION,
      messageId: 'msg_1',
      partId: 'prt_1',
      callId: 'call_1',
      organizationId: 'org-1',
    });
    expect(personalQuery).not.toHaveBeenCalled();
    expect(bodyPart(renderer).state).toMatchObject({ output: 'preview' });
    unmount();
  });

  it('shows the too-large notice and keeps the preview visible', async () => {
    personalQuery.mockResolvedValue({ kind: 'too_large', bytes: 4096 });
    const { renderer, unmount } = await renderWithProviders(sheetTree(previewPart, true));

    await waitFor(() =>
      textNodes(renderer).includes('The full output is too large to show here. Showing a preview.')
    );
    expect(bodyPart(renderer).state).toMatchObject({ output: 'preview' });
    expect(retryButton(renderer)).toBeUndefined();
    unmount();
  });

  it('surfaces stale revisions as unavailable instead of showing stale output', async () => {
    personalQuery.mockResolvedValue({
      kind: 'found',
      source: { version: 'v1' },
      revision: 6,
      part: completePart,
    });
    const { renderer, unmount } = await renderWithProviders(sheetTree(previewPart, true));

    await waitFor(() =>
      textNodes(renderer).includes('The full output is no longer available. Showing a preview.')
    );
    expect(bodyPart(renderer).state).toMatchObject({ output: 'preview' });
    unmount();
  });

  it('never reads without a workspace scope', async () => {
    const { renderer, unmount } = await renderWithProviders(
      sheetTree(previewPart, true, { scoped: false })
    );

    await waitFor(() =>
      textNodes(renderer).includes('The full output is no longer available. Showing a preview.')
    );
    expect(personalQuery).not.toHaveBeenCalled();
    expect(organizationQuery).not.toHaveBeenCalled();
    unmount();
  });

  it('does not retry terminal access errors and retires inactive cached queries', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retryDelay: 0, gcTime: Infinity } },
    });
    const otherPart: ToolPart = { ...previewPart, id: 'prt_2', callID: 'call_2' };
    const cachedKey = toolDetailQueryKey(
      { userId: 'user-1', organizationId: null, cloudAgentSessionId: SESSION },
      otherPart,
      7
    );
    queryClient.setQueryData(cachedKey, { kind: 'not_found' });
    personalQuery.mockRejectedValue({ data: { code: 'FORBIDDEN' } });
    const { renderer, unmount } = await renderWithProviders(sheetTree(previewPart, true), {
      queryClient,
    });

    await waitFor(() =>
      textNodes(renderer).includes('The full output is no longer available. Showing a preview.')
    );
    expect(personalQuery).toHaveBeenCalledTimes(1);
    expect(retryButton(renderer)).toBeUndefined();
    expect(queryClient.getQueryData(cachedKey)).toBeUndefined();
    unmount();
  });

  it('retries a transient failure once and offers a Retry action', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retryDelay: 0, gcTime: Infinity } },
    });
    personalQuery.mockRejectedValue({ data: { httpStatus: 503 } });
    const { renderer, unmount } = await renderWithProviders(sheetTree(previewPart, true), {
      queryClient,
    });

    await waitFor(() =>
      textNodes(renderer).includes('Couldn’t load the full output. Showing a preview.')
    );
    expect(personalQuery).toHaveBeenCalledTimes(2);
    expect(bodyPart(renderer).state).toMatchObject({ output: 'preview' });
    const retry = retryButton(renderer);
    expect(retry).toBeDefined();

    personalQuery.mockResolvedValue(foundDetail);
    await act(() => {
      (retry?.props as { onPress?: () => void } | undefined)?.onPress?.();
    });
    await waitFor(() => {
      const state = bodyPart(renderer).state;
      return state.status === 'completed' && state.output === 'complete output';
    });
    expect(personalQuery).toHaveBeenCalledTimes(3);
    expect(bodyPart(renderer).state).toMatchObject({ output: 'complete output' });
    unmount();
  });
});
