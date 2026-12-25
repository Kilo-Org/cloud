import { createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { act, TestRenderer } from '@/test/renderer';

import { ChildSessionCallbackCard } from './child-session-callback-card';
import { type ChildSessionCallbackPayload } from './child-session-callback';

const i18nManager = vi.hoisted(() => ({ isRTL: false }));

vi.mock('react-native', async () => {
  const { flattenStyle: flatten } = await import('@/test/style-sheet-mock');
  return {
    I18nManager: i18nManager,
    Pressable: 'Pressable',
    StyleSheet: { create: (styles: unknown) => styles, flatten },
    View: 'View',
  };
});
vi.mock('@/components/ui/icons', () => ({
  AlertCircle: 'AlertCircle',
  Bot: 'Bot',
  CheckCircle2: 'CheckCircle2',
  GitBranch: 'GitBranch',
  XCircle: 'XCircle',
}));
vi.mock('@/components/ui/row-chevron', () => ({ RowChevron: 'RowChevron' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({
    mutedForeground: '#6F6A61',
    good: '#24784A',
    destructive: '#B0483A',
    warn: '#956011',
  }),
}));
vi.mock('./chat-markdown-text', () => ({ ChatMarkdownText: 'ChatMarkdownText' }));

const renderers: TestRenderer.ReactTestRenderer[] = [];

afterEach(() => {
  i18nManager.isRTL = false;
  for (const renderer of renderers.splice(0)) {
    renderer.unmount();
  }
});

function renderCard(
  callback: ChildSessionCallbackPayload,
  onOpenChildSession?: (sessionId: string, title: string) => void
): TestRenderer.ReactTestRenderer {
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  act(() => {
    ref.current = TestRenderer.create(
      createElement(ChildSessionCallbackCard, { callback, onOpenChildSession })
    );
  });
  const renderer = ref.current;
  if (!renderer) {
    throw new Error('renderer was not created');
  }
  renderers.push(renderer);
  return renderer;
}

function textValues(renderer: TestRenderer.ReactTestRenderer): unknown[] {
  return renderer.root.findAllByType('Text').map(node => node.props.children);
}

const completed: ChildSessionCallbackPayload = {
  version: 1,
  cloudAgentSessionId: '00000000-0000-4000-8000-000000000001',
  kiloSessionId: '00000000-0000-4000-8000-000000000002',
  status: 'completed',
  branch: 'feat/mobile-parity',
  result: 'Implemented the callback card.',
};

describe('ChildSessionCallbackCard', () => {
  it('shows the completed title, status, child session, branch, and markdown result', () => {
    const renderer = renderCard(completed);
    const texts = textValues(renderer);

    expect(texts).toContain(i18n.t('agentChat.childSession.subagent'));
    expect(texts).toContain(i18n.t('common.completed'));
    expect(texts).toContain('00000000-0000-4000-8000-000000000002');
    expect(texts).toContain('feat/mobile-parity');
    const markdown = renderer.root.findAllByType('ChatMarkdownText')[0];
    expect((markdown?.props as { value?: unknown } | undefined)?.value).toBe(
      'Implemented the callback card.'
    );
    expect((markdown?.props as { alignment?: unknown } | undefined)?.alignment).toBe('interface');
    expect(texts).not.toContain(i18n.t('common.truncated'));
  });

  it('opens the child session sheet when tapped with a kilo session id', () => {
    const onOpenChildSession = vi.fn<(sessionId: string, title: string) => void>();
    const renderer = renderCard(completed, onOpenChildSession);
    const pressable = renderer.root.findAllByType('Pressable')[0];
    const onPress = (pressable?.props as { onPress?: () => void } | undefined)?.onPress;

    expect(onPress).toBeTypeOf('function');
    act(() => {
      onPress?.();
    });
    expect(onOpenChildSession).toHaveBeenCalledWith(
      '00000000-0000-4000-8000-000000000002',
      i18n.t('agentChat.childSession.subagent')
    );
  });

  it('shows the failure message and stays non-interactive without a kilo session id', () => {
    const onOpenChildSession = vi.fn<(sessionId: string, title: string) => void>();
    const renderer = renderCard(
      {
        version: 1,
        cloudAgentSessionId: '00000000-0000-4000-8000-000000000003',
        status: 'failed',
        errorMessage: 'The setup command failed.',
        failure: { message: 'Workspace setup failed.' },
      },
      onOpenChildSession
    );
    const texts = textValues(renderer);

    expect(texts).toContain(i18n.t('common.failed'));
    expect(texts).toContain('00000000-0000-4000-8000-000000000003');
    expect(texts).toContain('The setup command failed.');
    expect(texts).not.toContain('Workspace setup failed.');
    expect(renderer.root.findAllByType('Pressable')).toHaveLength(0);
  });

  it('falls back to failure.message when errorMessage is absent', () => {
    const renderer = renderCard({
      cloudAgentSessionId: '00000000-0000-4000-8000-000000000004',
      status: 'failed',
      failure: { message: 'Workspace setup failed.' },
    });

    expect(textValues(renderer)).toContain('Workspace setup failed.');
  });

  it('shows the interrupted status and truncation indicator', () => {
    const renderer = renderCard({
      version: 1,
      cloudAgentSessionId: '00000000-0000-4000-8000-000000000005',
      kiloSessionId: '00000000-0000-4000-8000-000000000006',
      status: 'interrupted',
      result: 'Partial output',
      resultTruncated: true,
    });
    const texts = textValues(renderer);

    expect(texts).toContain(i18n.t('codeReviewer.status.interrupted'));
    expect(texts).toContain(i18n.t('common.truncated'));
  });

  it('aligns a Latin failure message to the interface start edge in RTL while preserving LTR punctuation', () => {
    i18nManager.isRTL = true;
    const renderer = renderCard({
      version: 1,
      cloudAgentSessionId: '00000000-0000-4000-8000-000000000007',
      status: 'failed',
      errorMessage: 'The setup command failed with exit code 1.',
    });
    const errorNode = renderer.root
      .findAllByType('Text')
      .find(node => node.props.children === 'The setup command failed with exit code 1.');

    expect(errorNode).toBeDefined();
    expect(errorNode?.props.direction).toBeUndefined();
    expect(errorNode?.props.style).toEqual({
      direction: 'ltr',
      writingDirection: 'ltr',
      textAlign: 'right',
    });
  });

  it('keeps an Arabic failure message on the interface RTL direction and Latin messages left-aligned in LTR', () => {
    i18nManager.isRTL = true;
    const rtlRenderer = renderCard({
      version: 1,
      cloudAgentSessionId: '00000000-0000-4000-8000-000000000008',
      status: 'failed',
      errorMessage: 'فشل أمر الإعداد.',
    });
    const arabicError = rtlRenderer.root
      .findAllByType('Text')
      .find(node => node.props.children === 'فشل أمر الإعداد.');

    expect(arabicError?.props.direction).toBeUndefined();
    expect(arabicError?.props.style).toBeUndefined();

    i18nManager.isRTL = false;
    const ltrRenderer = renderCard({
      version: 1,
      cloudAgentSessionId: '00000000-0000-4000-8000-000000000009',
      status: 'failed',
      errorMessage: 'The setup command failed with exit code 1.',
    });
    const ltrError = ltrRenderer.root
      .findAllByType('Text')
      .find(node => node.props.children === 'The setup command failed with exit code 1.');

    expect(ltrError?.props.direction).toBeUndefined();
    expect(ltrError?.props.style).toEqual({
      direction: 'ltr',
      writingDirection: 'ltr',
    });
  });
});
