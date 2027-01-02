import { displaySafeText } from '@kilocode/app-shared/display-text';
import { createElement, type ReactNode } from 'react';
import { afterEach, expect, it, vi } from 'vitest';

import { isolateLtrBidiText } from '@/lib/bidi';
import { hostTarget } from '@/lib/ssh/host-target';
import { type SshHost } from '@/lib/ssh/hosts';
import { act, type ReactTestInstance, type ReactTestRenderer, TestRenderer } from '@/test/renderer';

import { HostListRow } from './host-list-row';

function safe(text: string): string {
  return isolateLtrBidiText(displaySafeText(text));
}

function host(id: string, overrides: Partial<SshHost> = {}): SshHost {
  return {
    id,
    label: id,
    hostname: `${id}.example.test`,
    port: 22,
    username: 'dev',
    authMethod: 'key',
    password: null,
    keyId: null,
    jumpHostId: null,
    tmuxAttach: false,
    tmuxSessionName: null,
    sortOrder: 0,
    createdAt: 1,
    updatedAt: 1,
    lastConnectedAt: null,
    ...overrides,
  };
}

vi.mock('react-native', () => ({
  Pressable: (props: Record<string, unknown>) =>
    createElement('Pressable', props, props.children as ReactNode),
  View: 'View',
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { label?: string; target?: string }) =>
      [key, options?.label, options?.target]
        .filter((part): part is string => typeof part === 'string')
        .join(':'),
  }),
}));
vi.mock('@/components/ui/card', () => ({ Card: 'Card' }));
vi.mock('@/components/ui/icon-tile', () => ({ IconTile: 'IconTile' }));
vi.mock('@/components/ui/icons', () => ({ Server: 'Server' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/lib/agent-color', () => ({ NEUTRAL_TINT: {} }));

let mounted: ReactTestRenderer | null = null;
afterEach(() => {
  act(() => {
    mounted?.unmount();
  });
  mounted = null;
});
function noop(): void {
  // Callbacks are intentionally unused in row rendering tests.
}

function renderRow(item: SshHost, jumpHost: SshHost | null): ReactTestRenderer {
  act(() => {
    mounted = TestRenderer.create(
      <HostListRow host={item} jumpHost={jumpHost} onPress={noop} onLongPress={noop} />
    );
  });
  if (mounted === null) {
    throw new Error('Row did not mount');
  }
  return mounted;
}

function textContent(node: ReactTestInstance): string {
  return node.children
    .map(child => (typeof child === 'string' ? child : textContent(child)))
    .join('');
}

it('escapes untrusted host text and keeps every destination line unwrapped', () => {
  const item = host('h1', {
    label: 'Dev\n\t\u202E\\\u2800',
    username: 'alice\u0007',
    hostname: 'evil\u202E.example',
  });
  const jumpHost = host('h2', { label: 'jump\n\u00A0host' });
  const renderer = renderRow(item, jumpHost);
  const target = hostTarget(item);
  const expectedLabel = safe(item.label);
  const expectedTarget = safe(target);
  const expectedJump = safe(jumpHost.label);

  const pressable = renderer.root.findByType('Pressable');
  expect(pressable.props.accessibilityLabel).toBe(
    `ssh.hosts.rowActions:${expectedLabel}:${expectedTarget}`
  );
  expect(pressable.props.accessibilityLabel).not.toContain('\u202E');
  expect(pressable.props.accessibilityLabel).not.toContain('\u0007');

  const texts = renderer.root.findAllByType('Text');
  expect(texts.map(text => textContent(text))).toEqual([
    expectedLabel,
    expectedTarget,
    `ssh.hosts.viaJump:${expectedJump}`,
  ]);
  expect(expectedLabel).toContain('\\n');
  expect(expectedLabel).toContain('\\t');
  expect(expectedLabel).toContain('\\u202e');
  expect(expectedLabel).toContain('\\\\');
  expect(expectedLabel).toContain('\\u2800');
  expect(expectedTarget).toContain('\\x07');
  expect(expectedTarget).toContain('\\u202e');
  expect(expectedJump).toContain('\\n');
  expect(expectedJump).toContain('\\u00a0');
  for (const text of texts) {
    expect(text.props.numberOfLines).toBeUndefined();
  }
});

it('renders a normal destination and jump host as isolated left-to-right text', () => {
  const item = host('h1', {
    label: 'मेरा सर्वर',
    username: 'dev',
    hostname: 'prod.example.test',
    port: 2222,
  });
  const jumpHost = host('h2', { label: 'Bastion' });
  const renderer = renderRow(item, jumpHost);

  const expectedLabel = safe('मेरा सर्वर');
  const expectedTarget = safe('dev@prod.example.test:2222');
  const expectedJump = safe('Bastion');

  const pressable = renderer.root.findByType('Pressable');
  expect(pressable.props.accessibilityLabel).toBe(
    `ssh.hosts.rowActions:${expectedLabel}:${expectedTarget}`
  );

  const texts = renderer.root.findAllByType('Text');
  expect(texts.map(text => textContent(text))).toEqual([
    expectedLabel,
    expectedTarget,
    `ssh.hosts.viaJump:${expectedJump}`,
  ]);
  expect(expectedLabel).toContain('मेरा सर्वर');
  expect(expectedTarget).toContain('dev@prod.example.test:2222');
  for (const text of texts) {
    expect(text.props.numberOfLines).toBeUndefined();
  }
});
