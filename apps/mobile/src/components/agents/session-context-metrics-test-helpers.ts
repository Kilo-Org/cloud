import * as React from 'react';
import { afterEach, expect } from 'vitest';

import { type SessionContextInfo } from '@/lib/session-context-info';
import { act, TestRenderer } from '@/test/renderer';

import { SessionContextMetrics } from './session-context-metrics';

const mountedRenderers: TestRenderer.ReactTestRenderer[] = [];

afterEach(() => {
  for (const renderer of mountedRenderers.splice(0)) {
    act(() => {
      renderer.unmount();
    });
  }
});

/**
 * Walks the rendered element tree, and returns every element the predicate
 * accepts.
 */
export function findAll(
  node: unknown,
  predicate: (el: React.ReactElement) => boolean
): React.ReactElement[] {
  const matches: React.ReactElement[] = [];

  function walk(value: unknown): void {
    if (value == null || typeof value === 'string' || typeof value === 'number') {
      return;
    }
    if (Array.isArray(value)) {
      for (const child of value) {
        walk(child);
      }
      return;
    }
    if (typeof value !== 'object' || !('type' in value) || !('props' in value)) {
      return;
    }
    const element = value as unknown as React.ReactElement<{ children?: unknown }>;
    if (predicate(element)) {
      matches.push(element);
    }
    const renderedChildren = (value as { children?: unknown }).children;
    if (Array.isArray(renderedChildren)) {
      walk(renderedChildren);
      return;
    }
    walk(element.props.children);
  }

  walk(node);
  return matches;
}

export function childrenOf(el: React.ReactElement): React.ReactElement[] {
  // TestRenderer instances expose their rendered children directly, while a
  // genuine React element keeps them under `props.children`.
  const renderedChildren = (el as unknown as { children?: unknown }).children;
  const rawChildren =
    renderedChildren === undefined
      ? (el.props as { children?: unknown } | null)?.children
      : renderedChildren;
  if (rawChildren == null) {
    return [];
  }
  const children = Array.isArray(rawChildren) ? rawChildren : [rawChildren];
  return children.filter(
    (child): child is React.ReactElement => typeof child === 'object' && child !== null
  );
}

export function info(partial: Partial<SessionContextInfo> = {}): SessionContextInfo {
  return {
    contextTokens: 32_418,
    providerID: 'kilo',
    modelID: 'anthropic/claude-sonnet-4',
    contextWindow: 200_000,
    percentage: 16,
    ...partial,
  };
}

function hostRootOf(renderer: TestRenderer.ReactTestRenderer): React.ReactElement {
  let node = renderer.root;
  while (typeof node.type !== 'string') {
    const child = node.children.find(
      (entry): entry is TestRenderer.ReactTestInstance => typeof entry !== 'string'
    );
    if (child === undefined) {
      throw new Error('expected a rendered host element');
    }
    node = child;
  }
  return node as unknown as React.ReactElement;
}

export function renderMounted(props: React.ComponentProps<typeof SessionContextMetrics>): {
  renderer: TestRenderer.ReactTestRenderer;
  root: React.ReactElement;
} {
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  act(() => {
    ref.current = TestRenderer.create(React.createElement(SessionContextMetrics, props));
  });
  const renderer = ref.current;
  if (renderer === undefined) {
    throw new Error('the context pill did not render');
  }
  mountedRenderers.push(renderer);
  return { renderer, root: hostRootOf(renderer) };
}

export function render(
  props: React.ComponentProps<typeof SessionContextMetrics>
): React.ReactElement {
  return renderMounted(props).root;
}

export type TestProps = {
  testID?: string;
  className?: string;
  accessibilityLabel?: string;
  accessibilityRole?: string;
  accessibilityElementsHidden?: boolean;
  importantForAccessibility?: string;
  numberOfLines?: number;
  children?: unknown;
  onPress?: () => void;
  arcFraction?: number;
};

/**
 * The props of an element these tests render. The host components are mocked as
 * plain strings, so React typed them as their own prop types; the assert names
 * the handful of props an assertion reads.
 */
export function propsOf(el: React.ReactElement): TestProps {
  const props: unknown = el.props;
  return props !== null && typeof props === 'object' ? (props as TestProps) : {};
}

export function classNameOf(el: React.ReactElement): string {
  return propsOf(el).className ?? '';
}

export function pillOf(root: React.ReactElement): React.ReactElement {
  const [pill] = findAll(root, el => propsOf(el).testID === 'session-context-metrics');
  if (pill === undefined) {
    throw new Error('expected the context pill');
  }
  return pill;
}

export const PILL_LAYOUT_TOKENS = [
  'min-h-[48px]',
  'flex-row',
  'items-center',
  'rounded-full',
  // The ring ends the pill: its own square button sits at the trailing edge, so
  // the padding is leading-only and the header's own cluster gap separates that
  // button from the controls beside the pill.
  'ps-2.5',
  'pe-0',
  // The header row hands the trailing cluster a capped 50% box, but RN's
  // default flexShrink is 0. Without these the pill keeps its natural width
  // and paints past the row's right edge instead of compressing.
  'shrink',
  'min-w-0',
] as const;

/**
 * The utility that keeps the border slot one dp wide in every state. It is
 * asserted as a whole class token, never as a substring: `border` is a prefix of
 * both `border-transparent` and `border-border`, so a substring check would pass
 * even if the width lived only in one of the two chrome classes — which would
 * make one chrome's box narrower than the other's. The pill and the ring button
 * each keep their own border slot and are asserted with the same token.
 */
export const PILL_BORDER_WIDTH_TOKEN = 'border';

/** True when `className` carries `token` as its own class, not as a prefix. */
export function hasClassToken(className: string, token: string): boolean {
  return className.split(/\s+/).includes(token);
}

/** The capsule a pill wears only while it paints a reading. */
export const PILL_CAPSULE_TOKENS = ['border-border', 'bg-secondary'] as const;

/**
 * The chrome a settled pill wears while it paints nothing: its own box goes
 * transparent, and the ring's trailing button carries the capsule instead.
 */
export const PILL_BARE_TOKENS = ['border-transparent'] as const;

export function expectHiddenPill(root: React.ReactElement): void {
  expect(root.type).toBe('View');
  const pill = pillOf(root);
  expect(classNameOf(pill)).toContain('opacity-0');
  for (const token of PILL_LAYOUT_TOKENS) {
    expect(classNameOf(pill)).toContain(token);
  }
  expect(findAll(root, el => el.type === 'ContextUsageRing').length).toBeGreaterThan(0);
  const props = propsOf(pill);
  expect(props.accessibilityElementsHidden).toBe(true);
  expect(props.importantForAccessibility).toBe('no');
}
