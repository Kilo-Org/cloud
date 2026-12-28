import { createElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';

import {
  RUNTIME_CONTINUATION_PROMPTS,
  type RuntimeContinuationReason,
} from './runtime-continuation';
import { RuntimeContinuationCard } from './runtime-continuation-card';

// The node renderer never parses RN's Flow-typed sources, so primitives become
// string elements; the card's content is read from the rendered tree.
vi.mock('react-native', () => ({
  I18nManager: { isRTL: false },
  Platform: { OS: 'android' },
  View: 'View',
}));
vi.mock('@/components/ui/card', () => ({ Card: 'Card' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/icons', () => ({ RefreshCw: 'RefreshCw' }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ mutedForeground: '#6f6a61' }),
}));

const REASONS: RuntimeContinuationReason[] = ['interrupted', 'restarted', 'output-limit'];

const REASON_COPY_KEYS = {
  interrupted: 'agentChat.runtimeContinuation.interrupted',
  restarted: 'agentChat.runtimeContinuation.restarted',
  'output-limit': 'agentChat.runtimeContinuation.outputLimit',
} satisfies Record<RuntimeContinuationReason, string>;

async function mountCard(
  reason: RuntimeContinuationReason
): Promise<TestRenderer.ReactTestRenderer> {
  const holder: { current?: TestRenderer.ReactTestRenderer } = {};
  await act(async () => {
    await Promise.resolve();
    holder.current = TestRenderer.create(
      createElement(RuntimeContinuationCard, {
        continuation: { reason, text: RUNTIME_CONTINUATION_PROMPTS[reason] },
      })
    );
  });
  if (!holder.current) {
    throw new Error('renderer was not created');
  }
  return holder.current;
}

function textNode(root: TestRenderer.ReactTestInstance, value: string) {
  return root.find(
    node =>
      String(node.type) === 'Text' &&
      node.children.filter((child): child is string => typeof child === 'string').join('') === value
  );
}

describe('RuntimeContinuationCard mounted', () => {
  it.each(REASONS)('renders the localized %s card copy and layout', async reason => {
    const renderer = await mountCard(reason);
    const title = i18n.t('agentChat.runtimeContinuation.title');
    const description = i18n.t(REASON_COPY_KEYS[reason]);

    const card = renderer.root.findByType('Card');
    expect(card.props.padding).toBe('none');
    expect(String(card.props.className).split(' ')).toContain('w-full');

    const titleNode = textNode(renderer.root, title);
    expect(String(titleNode.props.className).split(' ')).toEqual(
      expect.arrayContaining(['text-sm', 'font-medium'])
    );
    const descriptionNode = textNode(renderer.root, description);
    expect(descriptionNode.props.variant).toBe('caption');

    const renderedTexts = renderer.root
      .findAll(node => String(node.type) === 'Text')
      .map(node =>
        node.children.filter((child): child is string => typeof child === 'string').join('')
      );
    expect(renderedTexts).not.toContain(RUNTIME_CONTINUATION_PROMPTS[reason]);
  });

  it('hides the RefreshCw icon from accessibility and exposes one text stop', async () => {
    const renderer = await mountCard('interrupted');
    const title = i18n.t('agentChat.runtimeContinuation.title');
    const description = i18n.t('agentChat.runtimeContinuation.interrupted');

    const icon = renderer.root.findByType('RefreshCw');
    expect(icon.props.size).toBe(16);
    expect(icon.props.color).toBe('#6f6a61');
    const hiddenWrap = renderer.root.find(
      node => String(node.type) === 'View' && node.props.accessibilityElementsHidden === true
    );
    expect(hiddenWrap.props.importantForAccessibility).toBe('no-hide-descendants');
    expect(hiddenWrap.findAllByType('RefreshCw')).toHaveLength(1);

    const stops = renderer.root.findAll(node => node.props.accessible === true);
    expect(stops).toHaveLength(1);
    expect(stops[0]?.props.accessibilityRole).toBe('text');
    expect(stops[0]?.props.accessibilityLabel).toBe([title, description].join('. '));
  });
});
