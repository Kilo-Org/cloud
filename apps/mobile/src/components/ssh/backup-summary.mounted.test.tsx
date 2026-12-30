import { displaySafeText } from '@kilocode/app-shared/display-text';
import { type ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { SshBackupConflicts, SshBackupOutcome } from '@/components/ssh/backup-summary';
import { isolateLtrBidiText } from '@/lib/bidi';
import { type SshBackupPlan } from '@/lib/ssh/backup-merge';
import { act, type ReactTestInstance, type ReactTestRenderer, TestRenderer } from '@/test/renderer';

function untrusted(text: string): string {
  return isolateLtrBidiText(displaySafeText(text));
}

type FlashListProps = {
  data?: readonly { id: string }[];
  renderItem?: (info: { item: { id: string } | undefined; index: number }) => ReactNode;
  keyExtractor?: (item: { id: string } | undefined, index: number) => string;
  ItemSeparatorComponent?: () => ReactNode;
  nestedScrollEnabled?: boolean;
  style?: { flex?: number; height?: number };
  [key: string]: unknown;
};

const FLASH_LIST_VIEWPORT_ROWS = 4;

const testState = vi.hoisted(() => ({ flashRenders: [] as { props: FlashListProps }[] }));

vi.mock('@shopify/flash-list', async () => {
  const { createElement, Fragment } = await import('react');
  return {
    FlashList: (props: FlashListProps) => {
      testState.flashRenders.push({ props });
      const visible = (props.data ?? []).slice(0, FLASH_LIST_VIEWPORT_ROWS);
      return createElement(
        'FlashList',
        props,
        ...visible.map((item, index) =>
          createElement(
            Fragment,
            { key: props.keyExtractor?.(item, index) ?? index },
            props.renderItem?.({ item, index }) ?? null
          )
        )
      );
    },
  };
});

vi.mock('react-i18next', () => {
  const t = (key: string) => key;
  return { useTranslation: () => ({ t }) };
});
vi.mock('react-native', () => ({ View: 'View' }));
vi.mock('expo-crypto', () => ({ randomUUID: () => 'id-fixture' }));
vi.mock('@/components/ui/card', () => ({ Card: 'Card' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));

function plan(): SshBackupPlan {
  const backup: SshBackupPlan['additions'] = {
    format: 'kilo-ssh',
    version: 1,
    hosts: [
      {
        id: 'incoming-host',
        label: 'target-host',
        hostname: 'target.test',
        port: 2222,
        username: 'test',
        authMethod: 'password',
        password: null,
        keyId: null,
        jumpHostId: null,
        tmuxAttach: false,
        tmuxSessionName: null,
        sortOrder: 0,
        createdAt: 1,
        updatedAt: 1,
        lastConnectedAt: null,
      },
    ],
    keys: [],
    knownHosts: [
      {
        id: 'incoming-known-host',
        hostPattern: '[target.test]:2222',
        keyAlgorithm: 'ssh-ed25519',
        publicKeyBase64: 'fixture',
        fingerprintSha256: 'SHA256:backup-fingerprint',
        addedAt: 2,
      },
    ],
    snippets: [
      {
        id: 'incoming-local-snippet',
        label: 'local-snippet-label',
        command: 'local-command',
        appendNewline: true,
        hostId: 'incoming-host',
        sortOrder: 0,
        createdAt: 3,
        updatedAt: 3,
      },
      {
        id: 'incoming-global-snippet',
        label: 'global-snippet-label',
        command: 'global-command',
        appendNewline: true,
        hostId: null,
        sortOrder: 0,
        createdAt: 4,
        updatedAt: 4,
      },
    ],
    forwards: [
      {
        id: 'incoming-forward',
        hostId: 'incoming-host',
        direction: 'local',
        bindHost: '127.0.0.1',
        bindPort: 8080,
        destinationHost: 'localhost',
        destinationPort: 80,
        autoStart: true,
        label: 'forward-label',
      },
    ],
  };
  return { incoming: backup, additions: backup, conflicts: [] };
}

beforeEach(() => {
  testState.flashRenders.length = 0;
});

let mounted: ReactTestRenderer | null = null;
afterEach(() => {
  act(() => {
    mounted?.unmount();
  });
  mounted = null;
});

function renderOutcome() {
  act(() => {
    mounted = TestRenderer.create(<SshBackupOutcome plan={plan()} />);
  });
  if (mounted === null) {
    throw new Error('Outcome did not mount');
  }
  return mounted;
}

function textContent(node: ReactTestInstance): string {
  return node.children
    .map(child => (typeof child === 'string' ? child : textContent(child)))
    .join('');
}

function renderedTexts(renderer: ReactTestRenderer): string[] {
  return renderer.root.findAllByType('Text').map(node => textContent(node));
}

function withLabel(
  forward: SshBackupPlan['additions']['forwards'][number],
  label: string
): SshBackupPlan['additions']['forwards'][number] {
  return { ...forward, label };
}

function largePlan(): SshBackupPlan {
  const additions = plan().additions;
  const host = additions.hosts[0];
  const knownHost = additions.knownHosts[0];
  const snippet = additions.snippets[0];
  const forward = additions.forwards[0];
  if (!host || !knownHost || !snippet || !forward) {
    throw new Error('Missing fixture row');
  }
  const large = {
    ...additions,
    hosts: [host],
    knownHosts: Array.from({ length: 12 }, (_, index) => ({
      ...knownHost,
      id: `known-${index}`,
      hostPattern: `host-${index}.test`,
      fingerprintSha256: `SHA256:${index}`,
    })),
    snippets: Array.from({ length: 12 }, (_, index) => ({
      ...snippet,
      id: `snippet-${index}`,
      label: `snippet-${index}`,
      command: `command-${index}`,
    })),
    forwards: Array.from({ length: 12 }, (_, index) => ({
      ...forward,
      id: `forward-${index}`,
      label: `forward-${index}`,
    })),
  };
  return { incoming: large, additions: large, conflicts: [] };
}

it('previews the exact added known hosts, forwards and snippets before import', () => {
  const renderer = renderOutcome();
  expect(renderedTexts(renderer)).toEqual([
    'ssh.backup.outcomeTitle',
    'profiles.importConfigAdded',
    '5',
    'ssh.backup.toSkip',
    '0',
    'ssh.knownHosts.title',
    untrusted('target.test:2222'),
    untrusted('SHA256:backup-fingerprint'),
    untrusted('ssh-ed25519'),
    'ssh.forwards.title',
    untrusted('forward-label'),
    `${untrusted('target-host')} · ssh.forwards.localLine · ssh.forwards.autoStartShort`,
    'ssh.backup.counts.snippets',
    untrusted('local-snippet-label'),
    untrusted('target-host'),
    untrusted('local-command'),
    untrusted('global-snippet-label'),
    'ssh.snippets.everyHost',
    untrusted('global-command'),
  ]);
});

it('bounds large known-host, forward and snippet sections in scrolling viewports', () => {
  testState.flashRenders.length = 0;
  const large = largePlan();
  act(() => {
    mounted = TestRenderer.create(<SshBackupOutcome plan={large} />);
  });

  expect(testState.flashRenders).toHaveLength(3);
  const expectedIds = [
    Array.from({ length: 12 }, (_, index) => `known-${index}`),
    Array.from({ length: 12 }, (_, index) => `forward-${index}`),
    Array.from({ length: 12 }, (_, index) => `snippet-${index}`),
  ];
  for (const [sectionIndex, { props }] of testState.flashRenders.entries()) {
    expect(props.nestedScrollEnabled).toBe(true);
    expect(props.style).toMatchObject({ flex: 0 });
    const height = props.style?.height;
    expect(typeof height).toBe('number');
    expect(height).toBeGreaterThan(0);
    expect(props.data?.map(row => row.id)).toEqual(expectedIds[sectionIndex]);
    const last = props.data?.[11];
    expect(props.renderItem?.({ item: last, index: 11 })).not.toBeNull();
    expect(props.renderItem?.({ item: undefined, index: 12 })).toBeNull();
    expect(props.keyExtractor?.(undefined, 12)).toBe('missing-preview-row:12');
    expect(props.ItemSeparatorComponent).toBeDefined();
  }

  const texts = mounted?.root.findAllByType('Text') ?? [];
  expect(texts).toHaveLength(5 + 3 + FLASH_LIST_VIEWPORT_ROWS * 8);

  const before = testState.flashRenders.slice(0, 3).map(entry => entry.props);
  act(() => {
    mounted?.update(<SshBackupOutcome plan={large} />);
  });
  const after = testState.flashRenders.slice(-3).map(entry => entry.props);
  for (const [index, props] of after.entries()) {
    expect(props.renderItem).toBe(before[index]?.renderItem);
    expect(props.keyExtractor).toBe(before[index]?.keyExtractor);
    expect(props.ItemSeparatorComponent).toBe(before[index]?.ItemSeparatorComponent);
  }
});

it('separates virtualized preview rows with the section gap', () => {
  const large = largePlan();
  act(() => {
    mounted = TestRenderer.create(<SshBackupOutcome plan={large} />);
  });
  for (const { props } of testState.flashRenders) {
    const renderSeparator = props.ItemSeparatorComponent;
    if (!renderSeparator) {
      throw new Error('Missing row separator');
    }
    const separator = renderSeparator() as { props?: { style?: { height?: number } } } | null;
    expect(separator?.props?.style?.height).toBe(8);
  }
});

it('escapes control and bidi characters in untrusted preview and conflict text', () => {
  const base = plan();
  const malicious = '\u202Ehidden\nrow';
  const additions = {
    ...base.additions,
    knownHosts: base.additions.knownHosts.map(entry => ({
      ...entry,
      hostPattern: malicious,
      fingerprintSha256: malicious,
      keyAlgorithm: malicious,
    })),
    snippets: base.additions.snippets.map(snippet => ({
      ...snippet,
      label: malicious,
      command: malicious,
    })),
    forwards: base.additions.forwards.map(forward => withLabel(forward, malicious)),
  };
  const dangerous = { incoming: additions, additions, conflicts: [] };
  act(() => {
    mounted = TestRenderer.create(
      <>
        <SshBackupOutcome plan={dangerous} />
        <SshBackupConflicts
          plan={{
            incoming: additions,
            additions,
            conflicts: [{ collection: 'snippets', label: malicious }],
          }}
        />
      </>
    );
  });
  if (mounted === null) {
    throw new Error('Outcome did not mount');
  }
  const texts = renderedTexts(mounted);
  expect(texts).toContain(untrusted(malicious));
  expect(texts.join('\n')).not.toContain('\u202E');
  expect(texts.join('\n')).not.toContain('hidden\nrow');
  expect(texts.join('\n')).toContain('\\u202e');
});
