/* eslint-disable max-lines -- one mounted harness drives the preview loader's states, scope dispatch, retry, and cache retirement */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { type Part, type ToolPart } from '@kilocode/cloud-agent-sdk';
import { createElement, type ReactElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';

import { PartDetailSheet } from './part-detail-sheet';
import { getPartDetailTitle } from './part-detail-model';
import { type ToolDetailScope } from './tool-part-detail-state';
import { ToolDetailScopeContext } from './tool-detail-scope-context';
import { UntrustedTranscriptContext } from './untrusted-transcript-context';

const { personalQuery, organizationQuery } = vi.hoisted(() => ({
  personalQuery: vi.fn(),
  organizationQuery: vi.fn(),
}));
vi.mock('@/lib/trpc', () => ({
  trpcClient: {
    cloudAgentNext: { getSessionToolPartDetail: { query: personalQuery } },
    organizations: { cloudAgentNext: { getSessionToolPartDetail: { query: organizationQuery } } },
  },
  useTRPC: () => ({}),
}));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ background: '#000' }),
}));
vi.mock('react-native', () => ({
  ScrollView: 'ScrollView',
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
vi.mock('@shopify/flash-list', async () => {
  const React = await import('react');
  return {
    FlashList: (props: Record<string, unknown>) => React.createElement('FlashList', props),
  };
});
vi.mock('react-native-gesture-handler', () => ({ ScrollView: 'ScrollView' }));
vi.mock('expo-haptics', () => ({ selectionAsync: vi.fn() }));
vi.mock('@/components/centered-state', () => ({ CenteredState: 'CenteredState' }));
vi.mock('@/components/centered-state-surface', () => ({ StateSurface: 'StateSurface' }));
vi.mock('@/components/sheet-header', () => ({ SheetHeader: 'SheetHeader' }));
vi.mock('@/components/ui/activity-indicator', () => ({ ActivityIndicator: 'ActivityIndicator' }));
vi.mock('@/components/ui/accessible-status', () => ({ AccessibleStatus: 'AccessibleStatus' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/text', async () => {
  const React = await import('react');
  return {
    Text: 'Text',
    TextClassContext: React.createContext<string | undefined>(undefined),
  };
});
vi.mock('@/components/ui/selectable-text', () => ({ SelectableText: 'SelectableText' }));
vi.mock('@/components/ui/icons', () => ({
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
vi.mock('@/lib/tool-summary-translation/use-translated-tool-summary', () => ({
  useTranslatedToolSummary: (text: string) => text,
}));
vi.mock('./vanished-part-state', () => ({ VanishedPartState: 'VanishedPartState' }));
vi.mock('./tool-card-image-cache', () => ({
  isToolCardImagePending: () => false,
  useToolCardImageUri: () => undefined,
}));
vi.mock('./tool-part-detail-body', async () => {
  const React = await import('react');
  return {
    ToolPartDetailBody: function MockToolPartDetailBody(props: {
      part: ToolPart;
      resultModel?: { rows: unknown[] };
    }) {
      return React.createElement('ToolPartDetailBody', props);
    },
  };
});

const SESSION = 'workspace_11111111-1111-4111-8111-111111111111';
const defaultScope: ToolDetailScope = {
  userId: 'user-1',
  organizationId: null,
  cloudAgentSessionId: SESSION,
};
const marker = { version: 1, revision: 7, omitted: ['output'], omittedCount: 1, omittedBytes: 9 };

function tool(
  output: string,
  options: { tool?: string; cloudDetail?: unknown; command?: string } = {}
): ToolPart {
  return {
    id: 'prt_1',
    messageID: 'msg_1',
    sessionID: 'ses_root',
    type: 'tool',
    callID: 'call_1',
    tool: options.tool ?? 'bash',
    state: {
      status: 'completed',
      input: { command: options.command ?? 'cat big.log' },
      output,
      title: 'cat',
      metadata: {},
      time: { start: 1, end: 2 },
    },
    ...(options.cloudDetail === undefined ? {} : { cloudDetail: options.cloudDetail }),
  } as unknown as ToolPart;
}

const preview = tool('preview', { cloudDetail: marker });
const complete = tool('complete output');

function sheetTree(
  part: Part | null,
  options: {
    visible?: boolean;
    scope?: typeof defaultScope | null;
    untrusted?: boolean;
    queryClient?: QueryClient;
    wrap?: boolean;
  } = {}
): ReactElement {
  const scope = options.scope === undefined ? defaultScope : options.scope;
  const content = createElement(
    UntrustedTranscriptContext.Provider,
    { value: options.untrusted ?? false },
    createElement(
      ToolDetailScopeContext.Provider,
      { value: scope },
      createElement(PartDetailSheet, {
        visible: options.visible ?? true,
        part,
        onClose: vi.fn<() => void>(),
      })
    )
  );
  if (options.wrap === false) {
    return content;
  }
  const client =
    options.queryClient ?? new QueryClient({ defaultOptions: { queries: { retryDelay: 0 } } });
  return createElement(QueryClientProvider, { client }, content);
}

async function flush(): Promise<void> {
  for (let index = 0; index < 4; index += 1) {
    // eslint-disable-next-line no-await-in-loop -- each round settles a query notification before the next
    await act(async () => {
      await Promise.resolve();
      await new Promise(resolve => {
        setTimeout(resolve, 0);
      });
    });
  }
}

async function mountTree(tree: ReactElement): Promise<TestRenderer.ReactTestRenderer> {
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  await act(async () => {
    await Promise.resolve();
    ref.current = TestRenderer.create(tree);
  });
  if (!ref.current) {
    throw new Error('renderer was not created');
  }
  await flush();
  return ref.current;
}

async function updateTree(
  renderer: TestRenderer.ReactTestRenderer,
  tree: ReactElement
): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    renderer.update(tree);
  });
  await flush();
}

function nodes(root: TestRenderer.ReactTestInstance, type: string) {
  return root.findAll(node => typeof node.type === 'string' && node.type === type);
}

function body(renderer: TestRenderer.ReactTestRenderer) {
  const node = nodes(renderer.root, 'ToolPartDetailBody')[0];
  return node?.props as { part: ToolPart; resultModel?: { rows: unknown[] } } | undefined;
}

function noticeMessages(renderer: TestRenderer.ReactTestRenderer): string[] {
  return nodes(renderer.root, 'AccessibleStatus').map(
    node => (node.props as { message?: string }).message ?? ''
  );
}

beforeEach(() => {
  personalQuery.mockReset();
  organizationQuery.mockReset();
});

describe('PartDetailSheet tool detail loader', () => {
  it('does not fetch closed previews or non-preview parts', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retryDelay: 0 } } });
    const closed = await mountTree(sheetTree(preview, { visible: false, queryClient }));
    expect(personalQuery).not.toHaveBeenCalled();
    expect(nodes(closed.root, 'ToolPartDetailBody')).toHaveLength(0);

    personalQuery.mockResolvedValue({ kind: 'not_found' });
    await updateTree(closed, sheetTree(preview, { visible: true, queryClient }));
    expect(personalQuery).toHaveBeenCalledTimes(1);

    const completeRenderer = await mountTree(sheetTree(complete, { wrap: false }));
    expect(body(completeRenderer)?.part.id).toBe('prt_1');
    const reasoning = {
      id: 'reason-1',
      sessionID: 'ses_root',
      messageID: 'msg_1',
      type: 'reasoning' as const,
      text: 'thinking',
      time: { start: 1, end: 2 },
    };
    const reasoningRenderer = await mountTree(sheetTree(reasoning, { wrap: false }));
    expect(nodes(reasoningRenderer.root, 'ToolPartDetailBody')).toHaveLength(0);
  });

  it('loads a previewed part into full output and keeps cached data while dismissing', async () => {
    personalQuery.mockResolvedValue({
      kind: 'found',
      source: { version: 'v1' },
      revision: 7,
      part: complete,
    });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retryDelay: 0 } } });
    const renderer = await mountTree(sheetTree(preview, { queryClient }));
    expect(personalQuery).toHaveBeenCalledWith({
      sessionId: SESSION,
      kiloSessionId: 'ses_root',
      messageId: 'msg_1',
      partId: 'prt_1',
      callId: 'call_1',
    });
    expect(body(renderer)?.part).toEqual(complete);
    expect(noticeMessages(renderer)).not.toContain(
      i18n.t('agentChat.partDetail.loadingFullOutput')
    );

    await updateTree(renderer, sheetTree(preview, { queryClient, visible: false }));
    expect(personalQuery).toHaveBeenCalledTimes(1);
    expect(body(renderer)?.part).toEqual(complete);
    expect(noticeMessages(renderer)).not.toContain(
      i18n.t('agentChat.partDetail.fullOutputUnavailable')
    );
  });

  it('shows loading, then complete, with a stable notice row and no centering', async () => {
    const pending: { resolve?: (value: unknown) => void } = {};
    personalQuery.mockReturnValue(
      new Promise(resolve => {
        pending.resolve = resolve;
      })
    );
    const renderer = await mountTree(sheetTree(preview));
    expect(noticeMessages(renderer)).toContain(i18n.t('agentChat.partDetail.loadingFullOutput'));
    expect(nodes(renderer.root, 'ActivityIndicator')).toHaveLength(1);
    expect(nodes(renderer.root, 'CenteredState')).toHaveLength(0);
    expect(body(renderer)?.part).toEqual(preview);
    const row = nodes(renderer.root, 'View').find(node =>
      ((node.props as { className?: string }).className ?? '').includes('min-h-9')
    );
    expect(row).toBeDefined();

    pending.resolve?.({
      kind: 'found',
      source: { version: 'v1' },
      revision: 7,
      part: complete,
    });
    await flush();
    expect(body(renderer)?.part).toEqual(complete);
    expect(noticeMessages(renderer)).toHaveLength(0);
    expect(nodes(renderer.root, 'CenteredState')).toHaveLength(0);
    expect(
      nodes(renderer.root, 'View').some(node =>
        ((node.props as { className?: string }).className ?? '').includes('min-h-9')
      )
    ).toBe(true);
  });

  it('dispatches organization sessions through the organization procedure', async () => {
    organizationQuery.mockResolvedValue({ kind: 'not_found' });
    const renderer = await mountTree(
      sheetTree(preview, { scope: { ...defaultScope, organizationId: 'org-1' } })
    );
    expect(organizationQuery).toHaveBeenCalledWith({
      sessionId: SESSION,
      kiloSessionId: 'ses_root',
      messageId: 'msg_1',
      partId: 'prt_1',
      callId: 'call_1',
      organizationId: 'org-1',
    });
    expect(personalQuery).not.toHaveBeenCalled();
    expect(noticeMessages(renderer)).toContain(
      i18n.t('agentChat.partDetail.fullOutputUnavailable')
    );
    expect(nodes(renderer.root, 'Button')).toHaveLength(0);
  });

  it('retires inactive cached details on a terminal access error without Retry', async () => {
    personalQuery.mockRejectedValue({ data: { code: 'FORBIDDEN', httpStatus: 403 } });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retryDelay: 0 } } });
    const removeSpy = vi.spyOn(queryClient, 'removeQueries');
    const renderer = await mountTree(sheetTree(preview, { queryClient }));
    expect(personalQuery).toHaveBeenCalledTimes(1);
    expect(removeSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        queryKey: ['cloud-agent-tool-detail'],
        type: 'inactive',
        predicate: expect.any(Function),
      })
    );
    expect(noticeMessages(renderer)).toContain(
      i18n.t('agentChat.partDetail.fullOutputUnavailable')
    );
    expect(nodes(renderer.root, 'Button')).toHaveLength(0);
  });

  it('retries a transient failure once and lets Retry fetch the recovered output', async () => {
    personalQuery
      .mockRejectedValueOnce({ data: { httpStatus: 503 } })
      .mockRejectedValueOnce({ data: { httpStatus: 503 } })
      .mockResolvedValueOnce({
        kind: 'found',
        source: { version: 'v1' },
        revision: 8,
        part: tool('recovered output'),
      });
    const renderer = await mountTree(sheetTree(preview));
    expect(personalQuery).toHaveBeenCalledTimes(2);
    expect(noticeMessages(renderer)).toContain(i18n.t('agentChat.partDetail.fullOutputFailed'));
    const retry = nodes(renderer.root, 'Button')[0];
    expect(retry).toBeDefined();
    if (!retry) {
      throw new Error('Retry button was not rendered');
    }
    act(() => {
      (retry.props as { onPress: () => void }).onPress();
    });
    await flush();
    expect(body(renderer)?.part.state).toEqual(
      expect.objectContaining({ status: 'completed', output: 'recovered output' })
    );
  });

  it('shows Retry for a malformed wire response', async () => {
    personalQuery.mockResolvedValue({ kind: 'surprise' });
    const renderer = await mountTree(sheetTree(preview));
    expect(noticeMessages(renderer)).toContain(i18n.t('agentChat.partDetail.fullOutputFailed'));
    expect(nodes(renderer.root, 'Button')).toHaveLength(1);
    expect(body(renderer)?.part).toEqual(preview);
  });

  it('never fetches without a scope or inside an untrusted transcript', async () => {
    const unscoped = await mountTree(sheetTree(preview, { scope: null }));
    expect(personalQuery).not.toHaveBeenCalled();
    expect(noticeMessages(unscoped)).toContain(
      i18n.t('agentChat.partDetail.fullOutputUnavailable')
    );
    expect(body(unscoped)?.part).toEqual(preview);

    const untrusted = await mountTree(sheetTree(preview, { untrusted: true }));
    expect(personalQuery).not.toHaveBeenCalled();
    expect(noticeMessages(untrusted)).toContain(
      i18n.t('agentChat.partDetail.fullOutputUnavailable')
    );
  });

  it('rebuilds result rows from the resolved complete part', async () => {
    const previewGlob = tool('Found 1 file\nsrc/preview.ts', {
      tool: 'glob',
      cloudDetail: marker,
    });
    const completeGlob = tool('Found 2 files\nsrc/a.ts\nsrc/b.ts', { tool: 'glob' });
    personalQuery.mockResolvedValue({
      kind: 'found',
      source: { version: 'v1' },
      revision: 7,
      part: completeGlob,
    });
    const renderer = await mountTree(sheetTree(previewGlob));
    expect(body(renderer)).toBeUndefined();
    const list = nodes(renderer.root, 'FlashList')[0];
    if (!list) {
      throw new Error('FlashList not rendered');
    }
    expect((list.props as { data?: unknown[] }).data).toHaveLength(2);
  });

  it('derives the sheet header title from the resolved complete part', async () => {
    const previewBash = tool('preview', {
      cloudDetail: marker,
      command: 'cat preview.log',
    });
    const completeBash = tool('complete output', { command: 'cat complete.log' });
    personalQuery.mockResolvedValue({
      kind: 'found',
      source: { version: 'v1' },
      revision: 7,
      part: completeBash,
    });
    const renderer = await mountTree(sheetTree(previewBash));
    const header = nodes(renderer.root, 'SheetHeader')[0];
    if (!header) {
      throw new Error('SheetHeader was not rendered');
    }
    const title = getPartDetailTitle(completeBash);
    const expected = title.prefix ? `${title.prefix}: ${title.text}` : title.text;
    expect((header.props as { title?: string }).title).toBe(expected);
    expect(expected).toContain('cat complete.log');
  });
});
