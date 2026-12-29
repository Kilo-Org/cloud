import { createElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { type KiloSessionId } from '@kilocode/cloud-agent-sdk';
import { type AgentBoard } from '@kilocode/session-ingest-contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { ROW_TARGET_CLASS } from '@/lib/a11y/tap-target';

import { AgentBoardRow, AgentBoardSheet, type AgentBoardSheetState } from './agent-board-sheet';

vi.mock('react-native', () => ({
  Pressable: 'Pressable',
  ScrollView: 'ScrollView',
  View: 'View',
  useWindowDimensions: () => ({ height: 800, width: 400 }),
}));
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock('react-native-svg', () => ({ default: 'Svg', Circle: 'Circle' }));
vi.mock('@/components/ui/sheet', () => ({ Sheet: 'Sheet' }));
vi.mock('@/components/sheet-header', () => ({ SheetHeader: 'SheetHeader' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/row-chevron', () => ({ RowChevron: 'RowChevron' }));
vi.mock('@/components/empty-state', () => ({ EmptyState: 'EmptyState' }));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/ui/directional-icons', () => ({
  DirectionalArrowRight: 'DirectionalArrowRight',
}));
vi.mock('@/components/ui/icons', () => ({
  Bot: 'Bot',
  MessageSquare: 'MessageSquare',
}));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({
    primary: '#111111',
    mutedForeground: '#666666',
    agentYuki: '#6B4FD6',
    agentWorkclaw: '#4F5A10',
    agentCloud: '#2F9A5F',
    agentKilocode: '#B27214',
    agentCoral: '#C25647',
    agentSky: '#2C7FB0',
    good: '#24784A',
    warn: '#956011',
  }),
}));

const CHILD_SESSION = 'ses_child_000001';

const BOARD: AgentBoard = {
  ownerSessionID: 'ses_root',
  revision: 7,
  hasMore: true,
  messages: [
    {
      id: 'm1',
      timestamp: 1,
      from: 'main',
      to: CHILD_SESSION,
      toLabel: 'Researcher',
      type: 'message',
      body: 'First body',
    },
    {
      id: 'm2',
      timestamp: 2,
      from: CHILD_SESSION,
      to: 'main',
      fromLabel: 'Researcher',
      type: 'message',
      body: 'Second body',
    },
    {
      id: 'm3',
      timestamp: 3,
      from: 'main',
      to: 'ALL',
      type: 'message',
      body: 'Third body',
    },
  ],
};

let mounted: TestRenderer.ReactTestRenderer | undefined = undefined;

afterEach(() => {
  mounted?.unmount();
  mounted = undefined;
});

function mountSheet(state: AgentBoardSheetState, onRetry = vi.fn<() => void>()) {
  const onOpenChildSession = vi.fn<(sessionId: KiloSessionId, title: string) => void>();
  const onClose = vi.fn<() => void>();
  act(() => {
    mounted = TestRenderer.create(
      createElement(AgentBoardSheet, {
        visible: true,
        state,
        onClose,
        onOpenChildSession,
        onRetry,
      })
    );
  });
  if (!mounted) {
    throw new Error('agent board sheet did not mount');
  }
  return { renderer: mounted, onOpenChildSession, onClose, onRetry };
}

function texts(root: TestRenderer.ReactTestInstance): string[] {
  return root
    .findAll(node => String(node.type) === 'Text')
    .map(node => node.children.filter(child => typeof child === 'string').join(''));
}

describe('AgentBoardSheet mounted', () => {
  it('renders loading placeholders while the board state is inactive', () => {
    const { renderer } = mountSheet({ status: 'loading' });
    expect(renderer.root.findAllByType('Skeleton' as never)).toHaveLength(9);
    expect(renderer.root.findAllByType('EmptyState' as never)).toHaveLength(0);
    expect(renderer.root.findAllByType('QueryError' as never)).toHaveLength(0);
    expect(texts(renderer.root)).toContain(i18n.t('agentChat.board.subtitle'));
  });

  it('renders the empty state when the board has no messages', () => {
    const { renderer } = mountSheet({ status: 'empty' });
    const empty = renderer.root.findByType('EmptyState' as never);
    expect(empty.props.title).toBe(i18n.t('agentChat.board.emptyTitle'));
    expect(empty.props.description).toBe(i18n.t('agentChat.board.emptyDescription'));
  });

  it('renders the error state and retries through the supplied handler', () => {
    const onRetry = vi.fn<() => void>();
    const { renderer } = mountSheet({ status: 'error' }, onRetry);
    const error = renderer.root.findByType('QueryError' as never);
    expect(error.props.title).toBe(i18n.t('agentChat.board.errorTitle'));
    expect(error.props.message).toBe(i18n.t('agentChat.board.errorDescription'));
    act(() => {
      (error.props.onRetry as () => void)();
    });
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('renders messages in order, the truncation notice, and child transcript links', () => {
    const { renderer, onOpenChildSession } = mountSheet({ status: 'current', board: BOARD });
    const values = texts(renderer.root);
    expect(values.indexOf('First body')).toBeLessThan(values.indexOf('Second body'));
    expect(values.indexOf('Second body')).toBeLessThan(values.indexOf('Third body'));
    expect(values).toContain(i18n.t('agentChat.board.hasMore', { shown: BOARD.messages.length }));
    expect(renderer.root.findAllByType('Image' as never)).toHaveLength(0);
    expect(renderer.root.findAllByType('Svg' as never)).not.toHaveLength(0);
    expect(renderer.root.findAllByType('DirectionalArrowRight' as never)).not.toHaveLength(0);

    const link = renderer.root.findAll(
      node =>
        String(node.type) === 'Pressable' &&
        node.props.accessibilityLabel ===
          i18n.t('agentChat.board.openTranscript', { agent: 'Researcher' })
    )[0];
    if (!link) {
      throw new Error('child transcript link did not render');
    }
    act(() => {
      (link.props.onPress as () => void)();
    });
    expect(onOpenChildSession).toHaveBeenCalledWith(CHILD_SESSION, 'Researcher');
  });
});

describe('AgentBoardRow mounted', () => {
  it('shows the unread indicator only while unread and opens on press', () => {
    const onPress = vi.fn<() => void>();
    act(() => {
      mounted = TestRenderer.create(createElement(AgentBoardRow, { unread: true, onPress }));
    });
    if (!mounted) {
      throw new Error('agent board row did not mount');
    }
    const renderer = mounted;
    const unreadRow = renderer.root.findByType('Pressable' as never);
    expect(String(unreadRow.props.className)).toContain(ROW_TARGET_CLASS);
    expect(String(unreadRow.props.className)).toContain('border-hair-soft');
    expect(unreadRow.props.accessibilityLabel).toBe(
      i18n.t('agentChat.board.rowUnreadAccessibility')
    );
    expect(
      renderer.root.findAll(
        node =>
          String(node.type) === 'View' && String(node.props.className).includes('bg-agent-sky')
      )
    ).toHaveLength(1);
    act(() => {
      (unreadRow.props.onPress as () => void)();
    });
    expect(onPress).toHaveBeenCalledTimes(1);

    act(() => {
      renderer.update(createElement(AgentBoardRow, { unread: false, onPress }));
    });
    expect(renderer.root.findByType('Pressable' as never).props.accessibilityLabel).toBe(
      i18n.t('agentChat.board.title')
    );
    expect(
      renderer.root.findAll(
        node =>
          String(node.type) === 'View' && String(node.props.className).includes('bg-agent-sky')
      )
    ).toHaveLength(0);
  });
});
