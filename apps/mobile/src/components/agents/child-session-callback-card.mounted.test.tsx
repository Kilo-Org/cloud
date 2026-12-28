import { createElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { ROW_TARGET_CLASS } from '@/lib/a11y/tap-target';
import { isolateLtrBidiText } from '@/lib/bidi';
import { LTR_TEXT_DIRECTION } from '@/lib/rtl-text';

import { type ChildSessionCallback } from './child-session-callback';
import { ChildSessionCallbackCard } from './child-session-callback-card';

// The node renderer never parses RN's Flow-typed sources, so primitives become
// string elements; the card's content is read from the rendered tree.
const i18nManager = vi.hoisted(() => ({ isRTL: false }));
vi.mock('react-native', () => ({
  I18nManager: i18nManager,
  Platform: { OS: 'android' },
  Pressable: 'Pressable',
  View: 'View',
}));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/icons', () => ({
  AlertCircle: 'AlertCircle',
  Bot: 'Bot',
  CheckCircle2: 'CheckCircle2',
  GitBranch: 'GitBranch',
  XCircle: 'XCircle',
}));
vi.mock('@/components/ui/row-chevron', () => ({ RowChevron: 'RowChevron' }));
vi.mock('./text-part-renderer', () => ({ TextPartRenderer: 'TextPartRenderer' }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({
    destructive: '#dc2626',
    good: '#16a34a',
    mutedForeground: '#6f6a61',
    warn: '#d97706',
  }),
}));

const CLOUD_SESSION = '00000000-0000-4000-8000-000000000001';
const KILO_SESSION = '00000000-0000-4000-8000-000000000002';

const BASE: ChildSessionCallback = {
  version: 1,
  cloudAgentSessionId: CLOUD_SESSION,
  status: 'completed',
};

async function mountCard(
  callback: ChildSessionCallback,
  onOpenChildSession?: (sessionId: string, title: string, resumeAt?: string) => void
): Promise<TestRenderer.ReactTestRenderer> {
  const holder: { current?: TestRenderer.ReactTestRenderer } = {};
  await act(async () => {
    await Promise.resolve();
    holder.current = TestRenderer.create(
      createElement(ChildSessionCallbackCard, { callback, onOpenChildSession })
    );
  });
  if (!holder.current) {
    throw new Error('renderer was not created');
  }
  return holder.current;
}

function textValues(root: TestRenderer.ReactTestInstance): string[] {
  return root
    .findAll(node => String(node.type) === 'Text')
    .map(node =>
      node.children.filter((child): child is string => typeof child === 'string').join('')
    );
}

function classNames(root: TestRenderer.ReactTestInstance): string[] {
  return root
    .findAll(node => typeof node.props.className === 'string')
    .map(node => node.props.className as string);
}

describe('ChildSessionCallbackCard mounted', () => {
  it('keeps the branch label on the reading-leading edge in a right-to-left interface', async () => {
    i18nManager.isRTL = true;
    try {
      const callback: ChildSessionCallback = {
        ...BASE,
        kiloSessionId: KILO_SESSION,
        branch: 'feature/callback-fixture',
      };
      const renderer = await mountCard(callback, () => undefined);
      const branchText = renderer.root.find(
        node =>
          String(node.type) === 'Text' &&
          node.children.some(child => child === 'feature/callback-fixture')
      );
      expect(branchText.props.style).toEqual({
        direction: 'ltr',
        writingDirection: 'ltr',
        textAlign: 'right',
      });
      act(() => {
        renderer.unmount();
      });
    } finally {
      i18nManager.isRTL = false;
    }
  });

  it('renders a completed callback with metadata, result, and link affordance', async () => {
    const callback: ChildSessionCallback = {
      ...BASE,
      kiloSessionId: KILO_SESSION,
      branch: 'feature/callback-fixture',
      result: '## Summary\n\nFinished.',
      resultTruncated: false,
    };
    const renderer = await mountCard(callback, () => undefined);

    const texts = textValues(renderer.root);
    expect(texts).toContain(i18n.t('agentChat.childSession.subagent'));
    expect(texts).toContain(i18n.t('common.completed'));
    expect(texts).toContain(isolateLtrBidiText(KILO_SESSION));
    expect(texts).toContain('feature/callback-fixture');
    expect(texts).not.toContain(i18n.t('agentChat.childSessionCallback.resultTruncated'));

    const result = renderer.root.findByType('TextPartRenderer');
    expect(result.props).toEqual({
      text: '## Summary\n\nFinished.',
      documentDirection: 'ltr',
      compactHeadings: true,
    });

    // The branch name is an LTR identifier, but its row mirrors with the
    // interface through start/end layout so the glyph follows the reading side.
    const branchRow = renderer.root.find(
      node =>
        String(node.type) === 'View' &&
        node.children.some(child => typeof child !== 'string' && String(child.type) === 'GitBranch')
    );
    expect(branchRow.props.style).toBeUndefined();
    expect(branchRow.props.className).toContain('flex-row');
    const branchText = renderer.root.find(
      node =>
        String(node.type) === 'Text' &&
        node.children.some(child => child === 'feature/callback-fixture')
    );
    expect(branchText.props.style).toEqual(LTR_TEXT_DIRECTION);

    const pressable = renderer.root.findByType('Pressable');
    expect(String(pressable.props.className).split(' ')).toContain(ROW_TARGET_CLASS);
    expect(pressable.props.accessibilityRole).toBe('button');
    expect(pressable.props.accessibilityHint).toBe(i18n.t('agentChat.childSession.openHint'));
    expect(renderer.root.findAllByType('RowChevron')).toHaveLength(1);
    expect(classNames(renderer.root).some(name => name.includes('border-hair-soft'))).toBe(true);
  });

  it('opens the child session sheet when tapped with a Kilo session id and handler', async () => {
    const opened: [string, string][] = [];
    const callback: ChildSessionCallback = {
      ...BASE,
      kiloSessionId: KILO_SESSION,
    };
    const renderer = await mountCard(callback, (sessionId, title) => {
      opened.push([sessionId, title]);
    });

    act(() => {
      (renderer.root.findByType('Pressable').props.onPress as () => void)();
    });

    expect(opened).toEqual([[KILO_SESSION, i18n.t('agentChat.childSession.subagent')]]);
  });

  it('forwards the callback message id as the resume anchor when opening a child session', async () => {
    const opened: [string, string, string | undefined][] = [];
    const callback: ChildSessionCallback = {
      ...BASE,
      kiloSessionId: KILO_SESSION,
      messageId: 'msg-callback-completed',
    };
    const renderer = await mountCard(callback, (sessionId, title, resumeAt) => {
      opened.push([sessionId, title, resumeAt]);
    });

    act(() => {
      (renderer.root.findByType('Pressable').props.onPress as () => void)();
    });

    expect(opened).toEqual([
      [KILO_SESSION, i18n.t('agentChat.childSession.subagent'), 'msg-callback-completed'],
    ]);
  });

  it('stays non-interactive when only the cloud-agent session id is available', async () => {
    const onOpenChildSession = vi.fn<(sessionId: string, title: string) => void>();
    const renderer = await mountCard(BASE, onOpenChildSession);

    expect(renderer.root.findAllByType('Pressable')).toHaveLength(0);
    expect(renderer.root.findAllByType('RowChevron')).toHaveLength(0);
    expect(textValues(renderer.root)).toContain(isolateLtrBidiText(CLOUD_SESSION));
    expect(onOpenChildSession).not.toHaveBeenCalled();
  });

  it('stays non-interactive without an open handler even when a Kilo session id exists', async () => {
    const renderer = await mountCard({ ...BASE, kiloSessionId: KILO_SESSION });

    expect(renderer.root.findAllByType('Pressable')).toHaveLength(0);
    expect(renderer.root.findAllByType('RowChevron')).toHaveLength(0);
    expect(textValues(renderer.root)).toContain(isolateLtrBidiText(KILO_SESSION));
  });

  it('prefers errorMessage over the failure object message for failed callbacks', async () => {
    const renderer = await mountCard({
      ...BASE,
      status: 'failed',
      errorMessage: 'The subagent returned an error.',
      failure: { stage: 'agent_activity', message: 'Fallback failure text' },
    });

    const texts = textValues(renderer.root);
    expect(texts).toContain(i18n.t('common.failed'));
    expect(texts).toContain('The subagent returned an error.');
    expect(texts).not.toContain('Fallback failure text');
    expect(classNames(renderer.root).some(name => name.includes('bg-danger-tile-bg'))).toBe(true);
  });

  it('falls back to the failure object message when errorMessage is absent', async () => {
    const renderer = await mountCard({
      ...BASE,
      status: 'failed',
      failure: { stage: 'pre_dispatch', message: 'The workspace could not start.' },
    });

    expect(textValues(renderer.root)).toContain('The workspace could not start.');
  });

  it('falls back to the failure object message when errorMessage is empty', async () => {
    const renderer = await mountCard({
      ...BASE,
      status: 'failed',
      errorMessage: '',
      failure: { stage: 'pre_dispatch', message: 'The workspace could not start.' },
    });

    const texts = textValues(renderer.root);
    expect(texts).toContain('The workspace could not start.');
    expect(texts).not.toContain('');
  });

  it.each(['', '   \n\t '])('treats blank result %j as absent', async result => {
    const renderer = await mountCard({ ...BASE, result });

    expect(renderer.root.findAllByType('TextPartRenderer')).toHaveLength(0);
    expect(classNames(renderer.root).some(name => name.includes('border-hair-soft'))).toBe(false);
  });

  it('shows the truncation notice when a blank result was truncated', async () => {
    const renderer = await mountCard({ ...BASE, result: '   ', resultTruncated: true });

    expect(renderer.root.findAllByType('TextPartRenderer')).toHaveLength(0);
    expect(textValues(renderer.root)).toContain(
      i18n.t('agentChat.childSessionCallback.resultTruncated')
    );
    expect(classNames(renderer.root).some(name => name.includes('border-hair-soft'))).toBe(true);
  });

  it('renders an interrupted callback with the truncation notice', async () => {
    const renderer = await mountCard({
      ...BASE,
      status: 'interrupted',
      result: 'Partial output.',
      resultTruncated: true,
    });

    const texts = textValues(renderer.root);
    expect(texts).toContain('Interrupted');
    expect(texts).toContain(i18n.t('agentChat.childSessionCallback.resultTruncated'));
    expect(classNames(renderer.root).some(name => name.includes('bg-warn-tile-bg'))).toBe(true);
    expect(renderer.root.findAllByType('TextPartRenderer')).toHaveLength(1);
    expect(renderer.root.findByType('TextPartRenderer').props).toEqual({
      text: 'Partial output.',
      documentDirection: 'ltr',
      compactHeadings: true,
    });
  });

  it('keeps right-to-left result copy on the interface start edge', async () => {
    const renderer = await mountCard({
      ...BASE,
      result: '## الملخص\n\n- اكتمل التغيير',
    });

    expect(renderer.root.findByType('TextPartRenderer').props).toEqual({
      text: '## الملخص\n\n- اكتمل التغيير',
      documentDirection: undefined,
      compactHeadings: true,
    });
  });

  it('omits the result renderer and body divider when no result or failure is present', async () => {
    const renderer = await mountCard(BASE);

    expect(renderer.root.findAllByType('TextPartRenderer')).toHaveLength(0);
    expect(classNames(renderer.root).some(name => name.includes('border-hair-soft'))).toBe(false);
  });
});
