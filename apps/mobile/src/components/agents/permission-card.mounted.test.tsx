/* eslint-disable max-lines -- mounted suite covers permission card display, persistent approval gating, scope rendering, and retry flows in one harness */
import { createElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { type BlockingCardSubmissionError } from './blocking-card-state';
import { PermissionCard } from './permission-card';

vi.mock('@/components/ui/activity-indicator', () => ({ ActivityIndicator: 'ActivityIndicator' }));
vi.mock('react-native', () => ({
  ActivityIndicator: 'ActivityIndicator',
  ScrollView: 'ScrollView',
  View: 'View',
}));
vi.mock('expo-haptics', () => ({
  impactAsync: vi.fn(),
  ImpactFeedbackStyle: { Light: 'light' },
}));
vi.mock('@/components/ui/button', () => ({
  Button: 'Button',
}));
vi.mock('@/components/ui/text', () => ({
  Text: 'Text',
}));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useMutedDisabledInk: () => '#FFFFFF',
  useThemeColors: () => ({}),
}));
vi.mock('@/lib/a11y/announce', () => ({
  announceForA11y: vi.fn(),
  requestA11yFocus: vi.fn(),
}));

function findByAccessibilityLabel(
  root: TestRenderer.ReactTestInstance,
  label: string
): TestRenderer.ReactTestInstance[] {
  return root.findAll(node => node.props.accessibilityLabel === label);
}

/** Every literal string child of a rendered text node, in tree order. */
function textLines(root: TestRenderer.ReactTestInstance): string[] {
  return root
    .findAll(node => String(node.type) === 'Text')
    .flatMap(node => node.children.filter((value: unknown) => typeof value === 'string'));
}

/**
 * The characters the card puts around a displayed value, written as code points
 * so an expectation states the exact characters.
 */
const ISOLATE_OPEN = '\u2066';
const ISOLATE_CLOSE = '\u2069';

function isolated(text: string): string {
  return `${ISOLATE_OPEN}${text}${ISOLATE_CLOSE}`;
}

type CardOverrides = {
  permission?: string;
  patterns?: string[];
  metadata?: Record<string, unknown>;
  always?: string[];
  submissionError?: BlockingCardSubmissionError | null;
  onRespond?: (response: 'once' | 'always' | 'reject') => void;
};

async function renderCard(overrides: CardOverrides = {}) {
  const rendererRef: { current: TestRenderer.ReactTestRenderer | undefined } = {
    current: undefined,
  };
  await act(async () => {
    await Promise.resolve();
    rendererRef.current = TestRenderer.create(
      createElement(PermissionCard, {
        permission: 'bash',
        patterns: [],
        onRespond: () => undefined,
        requestId: 'perm-req-1',
        ...overrides,
      })
    );
  });
  const renderer = rendererRef.current;
  if (!renderer) {
    throw new Error('renderer was not created');
  }
  return renderer;
}

describe('PermissionCard mounted', () => {
  it('lists the patterns beside the command when a pattern names another text', async () => {
    const renderer = await renderCard({
      patterns: ['rg todo *', 'rg --files *'],
      metadata: { command: 'rg todo 2>/dev/null' },
    });
    const lines = textLines(renderer.root);

    expect(
      lines.filter(value => value === i18n.t('agentChat.permissionCard.appliesTo'))
    ).toHaveLength(2);
    expect(lines).toContain(isolated('rg todo *'));
    expect(lines).toContain(isolated('rg --files *'));
    expect(lines).toContain(i18n.t('profiles.commandLabel'));
    expect(lines).toContain(isolated('rg todo 2>/dev/null'));
    expect(lines).not.toContain('• ');
  });

  it('keeps a caption for the one pattern that differs from the command', async () => {
    const renderer = await renderCard({
      patterns: ['rg todo *', ' rg  todo  2>/dev/null '],
      metadata: { command: 'rg todo 2>/dev/null' },
    });
    const lines = textLines(renderer.root);

    expect(
      lines.filter(value => value === i18n.t('agentChat.permissionCard.appliesTo'))
    ).toHaveLength(1);
    expect(lines).toContain(isolated('rg todo *'));
    expect(lines).toContain(isolated('rg todo 2>/dev/null'));
    expect(lines).not.toContain(isolated(' rg  todo  2>/dev/null '));
  });

  it('shows the standalone scope when the command is whitespace only', async () => {
    const renderer = await renderCard({
      patterns: ['pnpm test *'],
      metadata: { command: '   ' },
    });
    const lines = textLines(renderer.root);

    expect(lines).toContain(i18n.t('agentChat.permissionCard.appliesTo'));
    expect(lines).toContain(isolated('pnpm test *'));
    expect(lines).not.toContain(i18n.t('profiles.commandLabel'));
  });

  it('lists only the command when every pattern reads the same after whitespace normalization', async () => {
    const renderer = await renderCard({
      patterns: ['pnpm test'],
      metadata: { command: 'pnpm test' },
    });
    const lines = textLines(renderer.root);

    expect(lines).not.toContain(i18n.t('agentChat.permissionCard.appliesTo'));
    expect(lines).toContain(i18n.t('profiles.commandLabel'));
    expect(lines).toContain(isolated('pnpm test'));
  });

  it('reads a whitespace-only difference as the same text', async () => {
    const renderer = await renderCard({
      patterns: [' pnpm  test '],
      metadata: { command: 'pnpm test' },
    });
    const lines = textLines(renderer.root);

    expect(lines).not.toContain(i18n.t('agentChat.permissionCard.appliesTo'));
    expect(lines).toContain(i18n.t('profiles.commandLabel'));
    expect(lines).toContain(isolated('pnpm test'));
  });

  it('renders an ordinary command unchanged', async () => {
    const renderer = await renderCard({ metadata: { command: 'pnpm test --filter api' } });
    const lines = textLines(renderer.root);

    expect(lines).toContain(isolated('pnpm test --filter api'));
  });

  it('wraps a displayed command', async () => {
    const command = 'echo \u202Ehello\u0000';

    const renderer = await renderCard({ metadata: { command } });
    const lines = textLines(renderer.root);

    expect(lines).toContain(`${ISOLATE_OPEN}echo \\u202ehello\\x00${ISOLATE_CLOSE}`);
    expect(lines).not.toContain(command);
  });

  it('wraps a displayed pattern when the request has no command', async () => {
    const renderer = await renderCard({
      permission: 'external_directory',
      patterns: ['/var/tmp/\u200Escope/**'],
    });
    const lines = textLines(renderer.root);

    expect(lines).toContain(i18n.t('agentChat.permissionCard.appliesTo'));
    expect(lines).not.toContain('• ');
    expect(lines).toContain(`${ISOLATE_OPEN}/var/tmp/\\u200escope/**${ISOLATE_CLOSE}`);
    expect(lines).not.toContain('/var/tmp/\u200Escope/**');
  });

  it('keeps the patterns for a request that has no command', async () => {
    const renderer = await renderCard({
      permission: 'external_directory',
      patterns: ['/var/tmp/scope/**'],
    });
    const lines = textLines(renderer.root);

    expect(lines).toContain(i18n.t('agentChat.permissionCard.appliesTo'));
    expect(lines).not.toContain('• ');
    expect(lines).toContain(isolated('/var/tmp/scope/**'));
    expect(lines).not.toContain(i18n.t('profiles.commandLabel'));
  });

  it('marks each pattern with a bullet when a no-command request has two patterns', async () => {
    const renderer = await renderCard({
      permission: 'external_directory',
      patterns: ['/var/tmp/**', '/tmp/**'],
    });
    const lines = textLines(renderer.root);

    expect(lines).toContain(i18n.t('agentChat.permissionCard.appliesTo'));
    expect(lines).toContain('• ');
    expect(lines).toContain(isolated('/var/tmp/**'));
    expect(lines).toContain(isolated('/tmp/**'));
    expect(lines).not.toContain(i18n.t('profiles.commandLabel'));
  });

  it('shows neither block when the request has no patterns and no command', async () => {
    const renderer = await renderCard({ permission: 'external_directory' });
    const lines = textLines(renderer.root);

    expect(lines).not.toContain(i18n.t('agentChat.permissionCard.appliesTo'));
    expect(lines).not.toContain(i18n.t('profiles.commandLabel'));
  });

  it('hides Always allow for a skillShell request and keeps Allow once and Deny', async () => {
    const renderer = await renderCard({
      metadata: { skillShell: true, skill: 'e2e', commands: ['echo hi'] },
    });

    expect(findByAccessibilityLabel(renderer.root, 'Always allow')).toHaveLength(0);
    expect(findByAccessibilityLabel(renderer.root, 'Allow once')).toHaveLength(1);
    expect(findByAccessibilityLabel(renderer.root, 'Deny permission')).toHaveLength(1);
  });

  it.each([
    ['sandboxEscalation metadata', { metadata: { sandboxEscalation: true } }],
    ['sandbox_escalation permission', { permission: 'sandbox_escalation' }],
  ] as const)('hides Always allow for a %s request', async (_label, overrides) => {
    const renderer = await renderCard(overrides);

    expect(findByAccessibilityLabel(renderer.root, 'Always allow')).toHaveLength(0);
    expect(findByAccessibilityLabel(renderer.root, 'Allow once')).toHaveLength(1);
    expect(findByAccessibilityLabel(renderer.root, 'Deny permission')).toHaveLength(1);
  });

  it('renders persistent always scopes wrapped for display', async () => {
    const renderer = await renderCard({
      patterns: ['git status'],
      always: ['git *', 'read <scope>\u202E'],
    });
    const lines = textLines(renderer.root);

    expect(
      lines.filter(value => value === i18n.t('agentChat.permissionCard.alwaysAllow'))
    ).toHaveLength(2);
    expect(lines).toContain(isolated('git *'));
    expect(lines).toContain(isolated(String.raw`read <scope>\u202e`));
    expect(lines).not.toContain('read <scope>\u202E');
  });

  it('omits the always scope block when always is empty', async () => {
    const renderer = await renderCard({
      patterns: ['git status'],
      always: [],
    });
    const lines = textLines(renderer.root);

    expect(
      lines.filter(value => value === i18n.t('agentChat.permissionCard.alwaysAllow'))
    ).toHaveLength(1);
  });

  it('hides the always scope block when Always allow is not offered', async () => {
    const renderer = await renderCard({
      metadata: { sandboxEscalation: true },
      always: ['bash *'],
    });
    const lines = textLines(renderer.root);

    expect(lines).not.toContain(i18n.t('agentChat.permissionCard.alwaysAllow'));
    expect(lines).not.toContain(isolated('bash *'));
  });

  it('offers the decision controls when a persistent retry response is unavailable', async () => {
    const onRespond = vi.fn<(response: 'once' | 'always' | 'reject') => void>();
    const renderer = await renderCard({
      metadata: { sandboxEscalation: true },
      onRespond,
      submissionError: {
        kind: 'retryable',
        message: 'Failed to respond to permission. Please try again.',
        action: 'respond',
        permissionResponse: 'always',
      },
    });

    expect(findByAccessibilityLabel(renderer.root, 'Retry always allow')).toHaveLength(0);
    expect(findByAccessibilityLabel(renderer.root, 'Always allow')).toHaveLength(0);
    const [deny] = findByAccessibilityLabel(renderer.root, 'Deny permission');
    const [allowOnce] = findByAccessibilityLabel(renderer.root, 'Allow once');
    if (!deny || !allowOnce) {
      throw new Error('missing decision controls');
    }
    act(() => {
      (deny.props.onPress as () => void)();
    });
    expect(onRespond).toHaveBeenCalledExactlyOnceWith('reject');
    act(() => {
      (allowOnce.props.onPress as () => void)();
    });
    expect(onRespond).toHaveBeenCalledTimes(2);
    expect(onRespond).toHaveBeenLastCalledWith('once');
  });

  it('keeps Always allow when metadata is undefined', async () => {
    const renderer = await renderCard();

    expect(findByAccessibilityLabel(renderer.root, 'Always allow')).toHaveLength(1);
    expect(findByAccessibilityLabel(renderer.root, 'Allow once')).toHaveLength(1);
    expect(findByAccessibilityLabel(renderer.root, 'Deny permission')).toHaveLength(1);
  });

  it('keeps Always allow when metadata is empty', async () => {
    const renderer = await renderCard({ metadata: {} });

    expect(findByAccessibilityLabel(renderer.root, 'Always allow')).toHaveLength(1);
    expect(findByAccessibilityLabel(renderer.root, 'Allow once')).toHaveLength(1);
    expect(findByAccessibilityLabel(renderer.root, 'Deny permission')).toHaveLength(1);
  });

  it.each([
    ['reject', 'Retry deny'],
    ['once', 'Retry allow once'],
    ['always', 'Retry always allow'],
  ] as const)(
    'retries the recorded %s decision after a failure',
    async (permissionResponse, label) => {
      const onRespond = vi.fn<(response: 'once' | 'always' | 'reject') => void>();
      const renderer = await renderCard({
        onRespond,
        submissionError: {
          kind: 'retryable',
          message: 'Failed to respond to permission. Please try again.',
          action: 'respond',
          permissionResponse,
        },
      });

      expect(
        renderer.root.findByProps({
          children: 'Failed to respond to permission. Please try again.',
        })
      ).toBeDefined();
      const [retry] = findByAccessibilityLabel(renderer.root, label);
      if (!retry) {
        throw new Error(`missing retry control: ${label}`);
      }
      act(() => {
        (retry.props.onPress as () => void)();
      });

      expect(onRespond).toHaveBeenCalledExactlyOnceWith(permissionResponse);
      expect(findByAccessibilityLabel(renderer.root, 'Deny permission')).toHaveLength(0);
      expect(findByAccessibilityLabel(renderer.root, 'Allow once')).toHaveLength(0);
    }
  );

  it('offers the decision controls again when the failure recorded no decision', async () => {
    const renderer = await renderCard({
      submissionError: {
        kind: 'retryable',
        message: 'Failed to respond to permission. Please try again.',
        action: 'respond',
        permissionResponse: null,
      },
    });

    expect(findByAccessibilityLabel(renderer.root, 'Retry deny')).toHaveLength(0);
    expect(findByAccessibilityLabel(renderer.root, 'Retry allow once')).toHaveLength(0);
    expect(findByAccessibilityLabel(renderer.root, 'Retry always allow')).toHaveLength(0);
    expect(findByAccessibilityLabel(renderer.root, 'Deny permission')).toHaveLength(1);
    expect(findByAccessibilityLabel(renderer.root, 'Allow once')).toHaveLength(1);
    expect(findByAccessibilityLabel(renderer.root, 'Always allow')).toHaveLength(1);
  });
});
