import { createElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';

import { RUNTIME_CONTINUATION_PROMPTS, type RuntimeContinuation } from './runtime-continuation';
import { RuntimeContinuationCard } from './runtime-continuation-card';

// The node renderer never parses RN's Flow-typed sources, so primitives become
// string elements; the card's content is read from the rendered tree.
vi.mock('react-native', () => ({
  I18nManager: { isRTL: false },
  Platform: { OS: 'android' },
  View: 'View',
}));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/icons', () => ({ RefreshCw: 'RefreshCw' }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ mutedForeground: '#6f6a61' }),
}));

async function mountCard(
  continuation: RuntimeContinuation
): Promise<TestRenderer.ReactTestRenderer> {
  const holder: { current?: TestRenderer.ReactTestRenderer } = {};
  await act(async () => {
    await Promise.resolve();
    holder.current = TestRenderer.create(createElement(RuntimeContinuationCard, { continuation }));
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
    { reason: 'interrupted', descriptionKey: 'agentChat.runtimeContinuation.interrupted' },
    { reason: 'restarted', descriptionKey: 'agentChat.runtimeContinuation.restarted' },
    { reason: 'output-limit', descriptionKey: 'agentChat.runtimeContinuation.outputLimit' },
  ] as const)(
    'renders the $reason status with its description',
    async ({ reason, descriptionKey }) => {
      const continuation: RuntimeContinuation = {
        reason,
        text: RUNTIME_CONTINUATION_PROMPTS[reason],
      };
      const renderer = await mountCard(continuation);

      const texts = textValues(renderer.root);
      expect(texts).toContain(i18n.t('agentChat.runtimeContinuation.title'));
      expect(texts).toContain(i18n.t(descriptionKey));
      expect(texts).not.toContain(continuation.text);

      const icon = renderer.root.findByType('RefreshCw');
      expect(icon.props).toMatchObject({ color: '#6f6a61' });

      const hiddenIcon = renderer.root.find(
        node =>
          String(node.type) === 'View' &&
          node.children.some(
            child => typeof child !== 'string' && String(child.type) === 'RefreshCw'
          )
      );
      expect(hiddenIcon.props.accessibilityElementsHidden).toBe(true);
      expect(hiddenIcon.props.importantForAccessibility).toBe('no-hide-descendants');

      const card = renderer.root.find(
        node =>
          typeof node.props.className === 'string' &&
          node.props.className.includes('rounded-xl') &&
          node.props.className.includes('w-full')
      );
      expect(card).toBeDefined();
    }
  );
});
