import { type ToolPart } from '@kilocode/cloud-agent-sdk';
import { act, TestRenderer } from '@/test/renderer';
import { describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';

import { PartDetailTransitionFixture } from './part-detail-transition-fixture';

const { personalQuery, organizationQuery } = vi.hoisted(() => ({
  personalQuery: vi.fn(),
  organizationQuery: vi.fn(),
}));
vi.mock('@/lib/trpc', () => ({
  trpcClient: {
    cloudAgentNext: {
      getSessionToolPartDetail: { query: personalQuery },
      getSessionMessagesPage: { query: vi.fn() },
      getSession: { query: vi.fn() },
    },
    organizations: {
      cloudAgentNext: {
        getSessionToolPartDetail: { query: organizationQuery },
        getSessionMessagesPage: { query: vi.fn() },
      },
    },
  },
  useTRPC: () => ({}),
}));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ background: '#000' }),
}));
vi.mock('expo-file-system', () => ({
  Directory: vi.fn(),
  File: vi.fn(),
  Paths: { cache: '/cache' },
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
vi.mock('@shopify/flash-list', async () => {
  const React = await import('react');
  return {
    FlashList: (props: Record<string, unknown>) => React.createElement('FlashList', props),
  };
});
vi.mock('react-native-gesture-handler', () => ({ ScrollView: 'ScrollView' }));
vi.mock('@/components/keyboard-follow-pane', () => ({
  KeyboardFollowPane: 'KeyboardFollowPane',
  useInsideKeyboardFollowPane: () => false,
}));
vi.mock('@/components/screen-header', () => ({ ScreenHeader: 'ScreenHeader' }));
vi.mock('./chat-composer', () => ({ ChatComposer: 'ChatComposer' }));
vi.mock('./message-bubble', () => ({ MessageBubble: 'MessageBubble' }));
vi.mock('./session-message-list', () => ({ SessionMessageList: 'SessionMessageList' }));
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
vi.mock('./tool-card-image-cache', () => ({
  cacheToolAttachment: vi.fn(),
  clearToolCardImageCache: vi.fn(),
  isToolCardImagePending: () => false,
  useToolCardImageUri: () => undefined,
}));
vi.mock('./vanished-part-state', () => ({ VanishedPartState: 'VanishedPartState' }));
vi.mock('./tool-part-detail-body', () => ({ ToolPartDetailBody: 'ToolPartDetailBody' }));

function nodes(root: TestRenderer.ReactTestInstance, type: string) {
  return root.findAll(node => typeof node.type === 'string' && node.type === type);
}

function noticeMessages(renderer: TestRenderer.ReactTestRenderer): string[] {
  return nodes(renderer.root, 'AccessibleStatus').map(
    node => (node.props as { message?: string }).message ?? ''
  );
}

async function mountFixture(toolDetail: 'complete' | 'too-large' | 'unavailable' | 'error') {
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  await act(async () => {
    await Promise.resolve();
    ref.current = TestRenderer.create(<PartDetailTransitionFixture toolDetail={toolDetail} />);
  });
  for (let index = 0; index < 4; index += 1) {
    // eslint-disable-next-line no-await-in-loop -- settle the opened sheet and query notification
    await act(async () => {
      await Promise.resolve();
      await new Promise(resolve => {
        setTimeout(resolve, 0);
      });
    });
  }
  if (!ref.current) {
    throw new Error('renderer was not created');
  }
  return ref.current;
}

describe('PartDetailTransitionFixture tool detail route', () => {
  it('renders the complete stored call without an unavailable notice', async () => {
    const renderer = await mountFixture('complete');
    const body = nodes(renderer.root, 'ToolPartDetailBody')[0];
    if (!body) {
      throw new Error('ToolPartDetailBody was not rendered');
    }
    const part = (body.props as { part: ToolPart }).part;
    expect(part.state.status).toBe('completed');
    expect(part.state.status === 'completed' ? part.state.output : undefined).toBe(
      'Complete build log output loaded from storage.'
    );
    expect(noticeMessages(renderer)).toHaveLength(0);
    expect(personalQuery).not.toHaveBeenCalled();
  });

  it('renders the loader notices for the seeded states', async () => {
    const tooLarge = await mountFixture('too-large');
    expect(noticeMessages(tooLarge)).toContain(i18n.t('agentChat.partDetail.fullOutputTooLarge'));

    const unavailable = await mountFixture('unavailable');
    expect(noticeMessages(unavailable)).toContain(
      i18n.t('agentChat.partDetail.fullOutputUnavailable')
    );

    const failed = await mountFixture('error');
    expect(noticeMessages(failed)).toContain(i18n.t('agentChat.partDetail.fullOutputFailed'));
    expect(nodes(failed.root, 'Button')).toHaveLength(1);
  });
});
