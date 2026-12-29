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
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/icons', () => ({ RefreshCw: 'RefreshCw' }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ mutedForeground: '#6F6A61' }),
}));

const REASONS: readonly RuntimeContinuationReason[] = ['interrupted', 'restarted', 'output-limit'];

const DESCRIPTION_KEYS = {
  interrupted: 'agentChat.runtimeContinuation.interrupted',
  restarted: 'agentChat.runtimeContinuation.restarted',
  'output-limit': 'agentChat.runtimeContinuation.output-limit',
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
  it.each(REASONS)('renders the localized title and description for %s', async reason => {
    const renderer = await mountCard(reason);

    const texts = textValues(renderer.root);
    expect(texts).toContain(i18n.t('agentChat.runtimeContinuation.title'));
    expect(texts).toContain(i18n.t(DESCRIPTION_KEYS[reason]));
    expect(texts).not.toContain(RUNTIME_CONTINUATION_PROMPTS[reason]);

    const description = renderer.root.find(
      node =>
        String(node.type) === 'Text' &&
        node.children.some(child => child === i18n.t(DESCRIPTION_KEYS[reason]))
    );
    expect(description.props.variant).toBe('muted');
  });

  it('renders the refresh icon inside an accessibility-hidden container', async () => {
    const renderer = await mountCard('interrupted');

    const icon = renderer.root.findByType('RefreshCw');
    expect(icon.props).toEqual({ size: 16, color: '#6F6A61' });

    const hiddenContainer = renderer.root.find(
      node =>
        String(node.type) === 'View' &&
        node.children.some(child => typeof child !== 'string' && String(child.type) === 'RefreshCw')
    );
    expect(hiddenContainer.props.accessibilityElementsHidden).toBe(true);
    expect(hiddenContainer.props.importantForAccessibility).toBe('no-hide-descendants');
  });

  it('uses the shared Card surface without border or radius overrides', async () => {
    const renderer = await mountCard('restarted');

    const classes = classNames(renderer.root);
    expect(classes).toContain('rounded-xl bg-secondary gap-3 p-4 w-full');
    expect(classes.some(name => name.includes('border'))).toBe(false);
  });
});
