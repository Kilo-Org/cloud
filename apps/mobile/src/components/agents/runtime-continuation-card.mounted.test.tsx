import { createElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';

import {
  RUNTIME_CONTINUATION_PROMPTS,
  type RuntimeContinuation,
  type RuntimeContinuationReason,
} from './runtime-continuation';
import { RuntimeContinuationCard } from './runtime-continuation-card';

// The node renderer never parses RN's Flow-typed sources, so primitives become
// string elements; the card's content is read from the rendered tree.
vi.mock('react-native', () => ({
  View: 'View',
}));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/icons', () => ({ RefreshCw: 'RefreshCw' }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ mutedForeground: '#6f6a61' }),
}));

const DESCRIPTION_KEYS = {
  interrupted: 'agentChat.runtimeContinuation.interrupted',
  restarted: 'agentChat.runtimeContinuation.restarted',
  'output-limit': 'agentChat.runtimeContinuation.outputLimit',
} as const satisfies Record<RuntimeContinuationReason, string>;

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

function classNames(root: TestRenderer.ReactTestInstance): string[] {
  return root
    .findAll(node => typeof node.props.className === 'string')
    .map(node => node.props.className as string);
}

describe('RuntimeContinuationCard mounted', () => {
  it.each(Object.keys(RUNTIME_CONTINUATION_PROMPTS) as RuntimeContinuationReason[])(
    'renders the localized %s continuation without the raw prompt',
    async reason => {
      const continuation: RuntimeContinuation = {
        reason,
        text: RUNTIME_CONTINUATION_PROMPTS[reason],
      };
      const renderer = await mountCard(continuation);

      const texts = textValues(renderer.root);
      expect(texts).toContain(i18n.t('agentChat.runtimeContinuation.title'));
      expect(texts).toContain(i18n.t(DESCRIPTION_KEYS[reason]));
      expect(texts.join(' ')).not.toContain(RUNTIME_CONTINUATION_PROMPTS[reason]);
      expect(
        classNames(renderer.root).some(
          name => name.includes('rounded-xl') && name.includes('w-full')
        )
      ).toBe(true);
      expect(renderer.root.findAll(node => node.props.numberOfLines !== undefined)).toHaveLength(0);
    }
  );

  it('hides the refresh icon from assistive technology', async () => {
    const renderer = await mountCard({
      reason: 'restarted',
      text: RUNTIME_CONTINUATION_PROMPTS.restarted,
    });

    expect(renderer.root.findAllByType('RefreshCw')).toHaveLength(1);
    const hiddenIcon = renderer.root.find(
      node =>
        String(node.type) === 'View' &&
        node.children.some(child => typeof child !== 'string' && String(child.type) === 'RefreshCw')
    );
    expect(hiddenIcon.props.accessibilityElementsHidden).toBe(true);
    expect(hiddenIcon.props.importantForAccessibility).toBe('no-hide-descendants');
  });
});
