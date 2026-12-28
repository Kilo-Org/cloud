import { createElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';

import { type RuntimeContinuationReason } from './runtime-continuation';
import { RuntimeContinuationCard } from './runtime-continuation-card';

vi.mock('react-native', () => ({
  I18nManager: { isRTL: false },
  Platform: { OS: 'android' },
  Pressable: 'Pressable',
  View: 'View',
}));
vi.mock('@/components/ui/card', () => ({ Card: 'Card' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/icons', () => ({ RefreshCw: 'RefreshCw' }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ mutedForeground: '#6f6a61' }),
}));

async function mountCard(
  reason: RuntimeContinuationReason
): Promise<TestRenderer.ReactTestRenderer> {
  const holder: { current?: TestRenderer.ReactTestRenderer } = {};
  await act(async () => {
    await Promise.resolve();
    holder.current = TestRenderer.create(
      createElement(RuntimeContinuationCard, {
        continuation: { reason, text: 'prompt' },
      })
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

describe('RuntimeContinuationCard mounted', () => {
  it.each([
    ['interrupted', 'agentChat.runtimeContinuation.interrupted'],
    ['restarted', 'agentChat.runtimeContinuation.restarted'],
    ['output-limit', 'agentChat.runtimeContinuation.outputLimit'],
  ] as const)('renders the %s reason with the status heading', async (reason, descriptionKey) => {
    const renderer = await mountCard(reason);

    const texts = textValues(renderer.root);
    expect(texts).toContain(i18n.t('agentChat.runtimeContinuation.title'));
    expect(texts).toContain(i18n.t(descriptionKey));
    expect(renderer.root.findAllByType('Card' as never)).toHaveLength(1);
    const icon = renderer.root.findByType('RefreshCw' as never);
    expect(icon.props.color).toBe('#6f6a61');
    const descriptionNode = renderer.root.find(
      node =>
        String(node.type) === 'Text' &&
        node.children.some(child => child === i18n.t(descriptionKey))
    );
    const headerRow = icon.parent;
    expect(headerRow).not.toBeNull();
    expect(headerRow?.parent).toBe(descriptionNode.parent);
  });
});
