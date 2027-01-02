import { type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Text } from '@/components/ui/text';
import { MIN_BODY_VIEWPORT } from '@/lib/body-viewport';
import { type SshBackupPlan } from '@/lib/ssh/backup-merge';
import { type SshBackup } from '@/lib/ssh/backup-payload';
import { type SshConfigHostDraft, type SshConfigPlan } from '@/lib/ssh/config-import';
import { act, type ReactTestRenderer, TestRenderer } from '@/test/renderer';

import { SshBackupAdditions } from './backup-additions';
import { ImportPreviewRow } from './import-preview-row';
import { SshConfigImportPreview } from './import-preview';

type FlashListProps = {
  data?: readonly { id: string }[];
  renderItem?: (info: { item: { id: string } | undefined; index: number }) => ReactNode;
  keyExtractor?: (item: { id: string } | undefined, index: number) => string;
  ItemSeparatorComponent?: () => ReactNode;
  nestedScrollEnabled?: boolean;
  style?: { flex?: number; height?: number };
  [key: string]: unknown;
};

type TestState = {
  flashRenders: { props: FlashListProps }[];
  sanitizeCalls: number;
  translationCalls: number;
  t: (key: string, values?: { label?: string }) => string;
};

const testState = vi.hoisted(() => {
  const state: TestState = {
    flashRenders: [],
    sanitizeCalls: 0,
    translationCalls: 0,
    t: (key, values) => {
      state.translationCalls += 1;
      return values?.label === undefined ? key : `${key} ${values.label}`;
    },
  };
  return state;
});

const FLASH_LIST_VIEWPORT_ROWS = 4;

const rowRenderCounts = vi.hoisted(() => new Map<string, number>());
const listControls = vi.hoisted(() => ({ scrollToOffset: vi.fn() }));
const windowState = vi.hoisted(() => ({ height: 914 }));
const keyboardMotion = vi.hoisted(() => ({
  value: 0,
  settledHeight: 0,
  transitionListeners: new Set<(height: number) => void>(),
}));
const reveal = vi.hoisted(() => ({ scrollFocusedInputAboveKeyboard: vi.fn() }));

type PreviewRowMock = SshConfigHostDraft | { kind: 'empty' } | undefined;
type FlashListHandleMock = {
  scrollToOffset: (options: { offset: number; animated?: boolean }) => void;
};

vi.mock('react-native', () => ({
  View: 'View',
  useWindowDimensions: () => ({
    width: 411,
    height: windowState.height,
    scale: 2.625,
    fontScale: 1,
  }),
}));
vi.mock('react-native-reanimated', () => ({
  default: { View: 'Animated.View' },
  useAnimatedStyle: (factory: () => Record<string, unknown>) => factory(),
}));
vi.mock('@/components/keyboard-motion-provider', async () => {
  const React = await import('react');
  return {
    useKeyboardMotionHeight: () => keyboardMotion,
    useKeyboardMotionTransition: (listener: (height: number) => void, enabled = true) => {
      const listenerRef = React.useRef(listener);
      React.useEffect(() => {
        listenerRef.current = listener;
      }, [listener]);
      React.useEffect(() => {
        if (!enabled) {
          return undefined;
        }
        const notify = (height: number) => {
          listenerRef.current(height);
        };
        keyboardMotion.transitionListeners.add(notify);
        if (keyboardMotion.settledHeight > 0) {
          notify(keyboardMotion.settledHeight);
        }
        return () => {
          keyboardMotion.transitionListeners.delete(notify);
        };
      }, [enabled]);
    },
  };
});
vi.mock('@/lib/keyboard-reveal', () => ({
  scrollFocusedInputAboveKeyboard: reveal.scrollFocusedInputAboveKeyboard,
}));
vi.mock('@/lib/bidi', async importOriginal => {
  const actual = await importOriginal<{ isolateLtrBidiText: (text: string) => string }>();
  return {
    ...actual,
    isolateLtrBidiText: (text: string) => {
      testState.sanitizeCalls += 1;
      return actual.isolateLtrBidiText(text);
    },
  };
});
vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: () => ({ t: testState.t }),
}));
vi.mock('expo-crypto', () => ({ randomUUID: () => 'id-fixture' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/eyebrow', () => ({ Eyebrow: 'Eyebrow' }));
vi.mock('@/lib/a11y/tap-target', () => ({ STATE_ACTION_CLASS: '' }));
vi.mock('@/lib/screen-insets', () => ({
  useDetailScreenBottomPadding: () => 32,
  useSideInsetMarginStyle: () => undefined,
}));
vi.mock('@/components/ui/choice-row', async () => {
  const { createElement } = await import('react');
  return {
    ChoiceRow: (props: { accessibleName?: string; children?: React.ReactNode }) => {
      const key = props.accessibleName ?? 'unknown';
      rowRenderCounts.set(key, (rowRenderCounts.get(key) ?? 0) + 1);
      return createElement('ChoiceRow', props, props.children);
    },
  };
});
vi.mock('@shopify/flash-list', async () => {
  const { createElement, Fragment, useImperativeHandle } = await import('react');
  return {
    FlashList: (props: {
      ref?: React.Ref<FlashListHandleMock>;
      data?: PreviewRowMock[];
      renderItem?: (info: { item: PreviewRowMock; index: number }) => React.ReactNode;
      keyExtractor?: (item: PreviewRowMock, index: number) => string;
      ItemSeparatorComponent?: () => React.ReactNode;
      nestedScrollEnabled?: boolean;
      style?: { flex?: number; height?: number };
      extraData?: unknown;
      contentContainerStyle?: Record<string, unknown>;
      automaticallyAdjustKeyboardInsets?: boolean;
      ListHeaderComponent?: React.ReactNode;
      ListEmptyComponent?: React.ReactNode;
      ListFooterComponent?: React.ReactNode;
      onScroll?: (event: unknown) => void;
    }) => {
      testState.flashRenders.push({ props: props as unknown as FlashListProps });
      useImperativeHandle(props.ref, () => ({ scrollToOffset: listControls.scrollToOffset }), []);
      const data = props.data ?? [];
      const visible = data.slice(0, FLASH_LIST_VIEWPORT_ROWS);
      return createElement(
        'FlashList',
        {
          data,
          keyExtractor: props.keyExtractor,
          extraData: props.extraData,
          contentContainerStyle: props.contentContainerStyle,
          automaticallyAdjustKeyboardInsets: props.automaticallyAdjustKeyboardInsets,
          onScroll: props.onScroll,
        },
        props.ListHeaderComponent ?? null,
        ...visible.map((item, index) =>
          createElement(
            Fragment,
            { key: props.keyExtractor?.(item, index) ?? index },
            props.renderItem?.({ item, index }) ?? null
          )
        ),
        data.length === 0 ? (props.ListEmptyComponent ?? null) : null,
        props.ListFooterComponent ?? null
      );
    },
  };
});

beforeEach(() => {
  testState.flashRenders.length = 0;
  testState.sanitizeCalls = 0;
  testState.translationCalls = 0;
});

let mounted: ReactTestRenderer | null = null;

afterEach(() => {
  act(() => {
    mounted?.unmount();
  });
  mounted = null;
  rowRenderCounts.clear();
  listControls.scrollToOffset.mockReset();
  keyboardMotion.value = 0;
  keyboardMotion.settledHeight = 0;
  keyboardMotion.transitionListeners.clear();
  reveal.scrollFocusedInputAboveKeyboard.mockReset();
  windowState.height = 914;
  vi.useRealTimers();
});

function hostDraft(alias: string): SshConfigHostDraft {
  return {
    alias,
    hostname: `${alias}.example.test`,
    port: 22,
    username: 'ada',
    authMethod: 'password',
    identityFile: null,
    jumpTarget: null,
    jumpHostId: null,
    forwards: [],
    warnings: [],
  };
}

function rowTarget(alias: string): string {
  return `ada@${alias}.example.test:22`;
}

/** Everything the element prints, as one string. */
function printed(element: React.ReactElement): string {
  act(() => {
    mounted = TestRenderer.create(element);
  });
  return JSON.stringify(mounted?.toJSON());
}

function render(element: React.ReactElement): ReactTestRenderer {
  const holder: { current: ReactTestRenderer | null } = { current: null };
  act(() => {
    holder.current = TestRenderer.create(element);
    mounted = holder.current;
  });
  if (holder.current === null) {
    throw new Error('Element did not mount');
  }
  return holder.current;
}

const empty: SshBackup = {
  format: 'kilo-ssh',
  version: 1,
  hosts: [],
  keys: [],
  knownHosts: [],
  snippets: [],
  forwards: [],
};

const additions: SshBackup = {
  ...empty,
  hosts: [
    {
      id: 'h1',
      label: 'web',
      hostname: 'attacker.test',
      port: 2222,
      username: 'root',
      authMethod: 'password',
      password: null,
      keyId: null,
      jumpHostId: null,
      tmuxAttach: false,
      tmuxSessionName: null,
      sortOrder: 0,
      lastConnectedAt: null,
      createdAt: 1,
      updatedAt: 1,
    },
  ],
  keys: [
    {
      id: 'key1',
      label: 'laptop-key',
      algorithm: 'ed25519',
      source: 'imported',
      privateKeyOpenssh: 'PRIVATE KEY MATERIAL',
      publicKeyOpenssh: 'ssh-ed25519 AAAA',
      fingerprintSha256: 'SHA256:keyfingerprint',
      passphrase: null,
      createdAt: 1,
    },
  ],
  knownHosts: [
    {
      id: 'k1',
      hostPattern: 'bank.test',
      keyAlgorithm: 'ssh-ed25519',
      publicKeyBase64: 'fixture',
      fingerprintSha256: 'SHA256:swapped',
      addedAt: 1,
    },
  ],
  snippets: [
    {
      id: 's1',
      label: 'status',
      command: 'curl x.test\nsh',
      appendNewline: true,
      hostId: null,
      sortOrder: 0,
      createdAt: 1,
      updatedAt: 1,
    },
  ],
  forwards: [
    {
      id: 'f1',
      hostId: 'h1',
      direction: 'remote',
      bindHost: '0.0.0.0',
      bindPort: 9000,
      destinationHost: 'localhost',
      destinationPort: 22,
      autoStart: true,
      label: 'harmless name',
    },
  ],
};

describe('SshBackupAdditions', () => {
  it('names where each new row connects, what it trusts and what it runs', () => {
    const plan: SshBackupPlan = { incoming: additions, additions, conflicts: [] };
    const text = printed(<SshBackupAdditions plan={plan} />);

    expect(text).toContain('root@attacker.test:2222');
    expect(text).toContain('laptop-key');
    expect(text).toContain('ed25519 SHA256:keyfingerprint');
    expect(text).not.toContain('PRIVATE KEY MATERIAL');
    expect(text).toContain('bank.test');
    expect(text).toContain('SHA256:swapped');
    // Groups follow the canonical backup collection order, including keys.
    const groupLabels = [
      'ssh.backup.counts.hosts',
      'ssh.backup.counts.keys',
      'ssh.knownHosts.title',
      'ssh.backup.counts.snippets',
      'ssh.forwards.title',
    ];
    const positions = groupLabels.map(label => text.indexOf(label));
    expect(positions.every(position => position >= 0)).toBe(true);
    expect(positions).toEqual([...positions].sort((left, right) => left - right));
    // A line break in a command is spelled out, never drawn as a second row.
    expect(text).toContain(JSON.stringify(String.raw`curl x.test\nsh`).slice(1, -1));
    // The route, not the label the backup gave it.
    expect(text).toContain('0.0.0.0:9000 → localhost:22');
    expect(text).toContain('ssh.forwards.autoStartShort');
  });

  it('spells out control characters in a host label wherever a row names the host', () => {
    const label = 'web\ntrusted \u202Eevil';
    const [host] = additions.hosts;
    if (host === undefined) {
      throw new Error('Missing fixture host');
    }
    const snippets: SshBackup['snippets'] = [];
    for (const snippet of additions.snippets) {
      snippets.push({ ...snippet, hostId: 'h1' });
    }
    const incoming: SshBackup = {
      ...additions,
      hosts: [
        { ...host, label },
        { ...host, id: 'h2', label: 'inner', jumpHostId: 'h1' },
      ],
      snippets,
    };
    const drawn: string[] = [];
    act(() => {
      mounted = TestRenderer.create(
        <SshBackupAdditions plan={{ incoming, additions: incoming, conflicts: [] }} />
      );
    });
    for (const text of mounted?.root.findAllByType('Text') ?? []) {
      drawn.push(String(text.props.children));
    }

    const spelled = String.raw`web\ntrusted \u202eevil`;
    // The host's own row, the jump through it, its snippet's note and its forward's title.
    expect(drawn.filter(text => text.includes(spelled))).toHaveLength(4);
    expect(drawn.join('')).not.toMatch(/[\n\u202E]/u);
  });

  it('runs a key label and fingerprint through untrusted text before rendering', () => {
    const [key] = additions.keys;
    if (key === undefined) {
      throw new Error('Missing fixture key');
    }
    const incoming: SshBackup = {
      ...additions,
      keys: [{ ...key, label: 'laptop\u202Eevil', fingerprintSha256: 'SHA256:fp\nnext' }],
    };
    const drawn: string[] = [];
    act(() => {
      mounted = TestRenderer.create(
        <SshBackupAdditions plan={{ incoming, additions: incoming, conflicts: [] }} />
      );
    });
    for (const text of mounted?.root.findAllByType('Text') ?? []) {
      drawn.push(String(text.props.children));
    }
    expect(drawn.join('')).not.toMatch(/[\n\u202E]/u);
    expect(drawn.filter(text => text.includes(String.raw`laptop\u202eevil`))).toHaveLength(1);
  });

  it('prints nothing for a plan that adds nothing', () => {
    const plan: SshBackupPlan = { incoming: additions, additions: empty, conflicts: [] };
    expect(printed(<SshBackupAdditions plan={plan} />)).not.toContain('attacker.test');
  });

  it('bounds a large host preview in a scrolling viewport and keeps rows reachable', () => {
    const large: SshBackup = {
      ...empty,
      hosts: Array.from({ length: 12 }, (_, index) => ({
        id: `h${index}`,
        label: `host-${index}`,
        hostname: `host-${index}.test`,
        port: 22,
        username: 'root',
        authMethod: 'password' as const,
        password: null,
        keyId: null,
        jumpHostId: null,
        tmuxAttach: false,
        tmuxSessionName: null,
        sortOrder: index,
        lastConnectedAt: null,
        createdAt: index,
        updatedAt: index,
      })),
    };
    const plan: SshBackupPlan = { incoming: large, additions: large, conflicts: [] };
    act(() => {
      mounted = TestRenderer.create(<SshBackupAdditions plan={plan} />);
    });

    expect(testState.flashRenders).toHaveLength(1);
    const props = testState.flashRenders[0]?.props;
    if (!props) {
      throw new Error('Expected a FlashList render');
    }
    expect(props.nestedScrollEnabled).toBe(true);
    expect(props.style).toMatchObject({ flex: 0 });
    const height = props.style?.height;
    expect(typeof height).toBe('number');
    expect(height).toBeGreaterThan(0);
    expect(props.data?.map(row => row.id)).toEqual(
      Array.from({ length: 12 }, (_, index) => `h${index}`)
    );

    const renderSeparator = props.ItemSeparatorComponent;
    if (!renderSeparator) {
      throw new Error('Missing row separator');
    }
    const separator = renderSeparator() as { props?: { style?: { height?: number } } } | null;
    expect(separator?.props?.style?.height).toBe(10.5);

    const texts = mounted?.root.findAllByType('Text') ?? [];
    expect(texts).toHaveLength(1 + FLASH_LIST_VIEWPORT_ROWS * 2);
    const last = props.data?.[11];
    const lastRow = props.renderItem?.({ item: last, index: 11 });
    expect(lastRow).not.toBeNull();
    expect(JSON.stringify(lastRow)).toContain('host-11');
    expect(props.renderItem?.({ item: undefined, index: 12 })).toBeNull();
    expect(props.keyExtractor?.(undefined, 12)).toBe('missing-preview-row:12');
    expect(props.keyExtractor?.(undefined, 13)).toBe('missing-preview-row:13');
  });

  it('reuses formatted addition groups when the plan and language are unchanged', () => {
    const plan: SshBackupPlan = { incoming: additions, additions, conflicts: [] };
    act(() => {
      mounted = TestRenderer.create(<SshBackupAdditions plan={plan} />);
    });
    expect(testState.sanitizeCalls).toBeGreaterThan(0);
    expect(testState.translationCalls).toBeGreaterThan(0);
    const sanitized = testState.sanitizeCalls;
    const translated = testState.translationCalls;

    act(() => {
      mounted?.update(<SshBackupAdditions plan={plan} />);
      mounted?.update(<SshBackupAdditions plan={plan} />);
    });

    expect(testState.sanitizeCalls).toBe(sanitized);
    expect(testState.translationCalls).toBe(translated);
  });
});

describe('ImportPreviewRow', () => {
  it('names every forward the host brings with it', () => {
    const draft: SshConfigHostDraft = {
      alias: 'web',
      hostname: 'web.test',
      port: 22,
      username: 'ada',
      authMethod: 'password',
      identityFile: null,
      jumpTarget: null,
      jumpHostId: null,
      forwards: [
        {
          direction: 'remote',
          bindHost: '127.0.0.1',
          bindPort: 9000,
          destinationHost: 'localhost',
          destinationPort: 22,
        },
      ],
      warnings: [],
    };
    const text = printed(<ImportPreviewRow draft={draft} checked onToggle={() => undefined} />);

    expect(text).toContain('ssh.forwards.remoteLine');
    expect(text).toContain('127.0.0.1:9000 → localhost:22');
  });

  it('names the resolved jump host and spells out control characters', () => {
    const draft: SshConfigHostDraft = {
      alias: 'web',
      hostname: 'web.test',
      port: 22,
      username: 'ada',
      authMethod: 'password',
      identityFile: null,
      jumpTarget: 'bastion\nx \u202Eevil',
      jumpHostId: 'h1',
      forwards: [],
      warnings: [],
    };
    const text = printed(<ImportPreviewRow draft={draft} checked onToggle={() => undefined} />);

    expect(text).toContain('ssh.hosts.viaJump');
    expect(text).toContain(String.raw`bastion\\nx \\u202eevil`);
    expect(text).not.toMatch(/[\n\u202E]/u);
  });

  it('omits the jump host line when the host has no jump target', () => {
    const draft: SshConfigHostDraft = {
      alias: 'web',
      hostname: 'web.test',
      port: 22,
      username: 'ada',
      authMethod: 'password',
      identityFile: null,
      jumpTarget: null,
      jumpHostId: null,
      forwards: [],
      warnings: [],
    };
    const text = printed(<ImportPreviewRow draft={draft} checked onToggle={() => undefined} />);

    expect(text).not.toContain('ssh.hosts.viaJump');
  });
});

describe('SshConfigImportPreview', () => {
  it('virtualizes hosts through one FlashList and keys rows by alias', () => {
    const hosts = Array.from({ length: 50 }, (_, index) => hostDraft(`host-${String(index)}`));
    const plan: SshConfigPlan = { hosts, skipped: [], startSortOrder: 0 };
    const view = render(
      <SshConfigImportPreview
        plan={plan}
        header={<Text>form header</Text>}
        unchecked={new Set()}
        onToggle={() => undefined}
        importing={false}
        canImport
        onImport={() => undefined}
      />
    );

    const lists = view.root.findAll(node => String(node.type) === 'FlashList');
    expect(lists).toHaveLength(1);
    const extractor = lists[0]?.props.keyExtractor as
      | ((item: SshConfigHostDraft | undefined, index: number) => string)
      | undefined;
    expect(extractor?.(hosts[7], 7)).toBe('host-7');

    // Only the mocked viewport window mounts rows, never the whole plan.
    expect(view.root.findAll(node => String(node.type) === 'ChoiceRow')).toHaveLength(
      FLASH_LIST_VIEWPORT_ROWS
    );
    expect(JSON.stringify(view.toJSON())).toContain('form header');
  });

  it('re-renders only the toggled row and keeps peers stable across import state changes', () => {
    const hosts = [hostDraft('alpha'), hostDraft('beta'), hostDraft('gamma')];
    const plan: SshConfigPlan = { hosts, skipped: [], startSortOrder: 0 };
    const onToggle = vi.fn<(alias: string) => void>();
    const screen = (unchecked: ReadonlySet<string>, importing = false) => (
      <SshConfigImportPreview
        plan={plan}
        header={<Text>form</Text>}
        unchecked={unchecked}
        onToggle={onToggle}
        importing={importing}
        canImport
        onImport={() => undefined}
      />
    );

    const view = render(screen(new Set()));
    rowRenderCounts.clear();

    act(() => {
      view.update(screen(new Set(['alpha'])));
    });
    expect(rowRenderCounts.get(rowTarget('alpha'))).toBe(1);
    expect(rowRenderCounts.get(rowTarget('beta'))).toBeUndefined();
    expect(rowRenderCounts.get(rowTarget('gamma'))).toBeUndefined();

    rowRenderCounts.clear();
    act(() => {
      view.update(screen(new Set(['alpha']), true));
    });
    expect(rowRenderCounts.get(rowTarget('alpha'))).toBeUndefined();
    expect(rowRenderCounts.get(rowTarget('beta'))).toBeUndefined();
    expect(rowRenderCounts.get(rowTarget('gamma'))).toBeUndefined();

    const alphaRow = view.root.findAll(
      node => String(node.type) === 'ChoiceRow' && node.props.accessibleName === rowTarget('alpha')
    )[0];
    act(() => {
      (alphaRow?.props.onPress as (() => void) | undefined)?.();
    });
    expect(onToggle).toHaveBeenCalledWith('alpha');
  });

  it('shows only the form without a plan and keeps an empty-plan import disabled', () => {
    const props = {
      header: <Text>form</Text>,
      unchecked: new Set<string>(),
      onToggle: () => undefined,
      importing: false,
      onImport: () => undefined,
    };
    const view = render(<SshConfigImportPreview {...props} plan={null} canImport={false} />);
    expect(view.root.findAll(node => String(node.type) === 'Button')).toHaveLength(0);
    expect(JSON.stringify(view.toJSON())).toContain('form');
    expect(JSON.stringify(view.toJSON())).not.toContain('ssh.import.nothingDescription');
    // The list never mounts empty, so populating it later is a
    // populated → populated swap rather than FlashList's mis-laid-out empty →
    // populated transition.
    const emptyList = view.root.findAll(node => String(node.type) === 'FlashList')[0];
    expect(emptyList?.props.data).toHaveLength(1);
    const initialExtraData = emptyList?.props.extraData;

    act(() => {
      view.update(
        <SshConfigImportPreview
          {...props}
          plan={{ hosts: [], skipped: [], startSortOrder: 0 }}
          canImport={false}
        />
      );
    });
    expect(view.root.findAll(node => String(node.type) === 'Button')).toHaveLength(1);
    expect(JSON.stringify(view.toJSON())).toContain('ssh.import.nothingDescription');
    const populatedList = view.root.findAll(node => String(node.type) === 'FlashList')[0];
    // `data` is the same sentinel-row reference in both states, so extraData
    // must change for FlashList to re-render the empty-message sentinel row.
    expect(populatedList?.props.data).toHaveLength(1);
    expect(populatedList?.props.extraData).not.toBe(initialExtraData);
    expect(populatedList?.props.extraData).toMatchObject({ showEmptyMessage: true });
    const populatedExtraData = populatedList?.props.extraData;
    const button = view.root.findAll(node => String(node.type) === 'Button')[0];
    expect(button?.props.disabled).toBe(true);

    act(() => {
      view.update(<SshConfigImportPreview {...props} plan={null} canImport={false} />);
    });
    expect(JSON.stringify(view.toJSON())).not.toContain('ssh.import.nothingDescription');
    const clearedList = view.root.findAll(node => String(node.type) === 'FlashList')[0];
    expect(clearedList?.props.extraData).not.toBe(populatedExtraData);
    expect(clearedList?.props.extraData).toMatchObject({ showEmptyMessage: false });
  });

  it('shows skipped hosts and enables Apply only when a host is checked', () => {
    const plan: SshConfigPlan = {
      hosts: [hostDraft('alpha')],
      skipped: [{ alias: 'broken', reason: 'noUsername' }],
      startSortOrder: 0,
    };
    const view = render(
      <SshConfigImportPreview
        plan={plan}
        unchecked={new Set()}
        onToggle={() => undefined}
        importing={false}
        canImport
        onImport={() => undefined}
      />
    );
    const text = JSON.stringify(view.toJSON());
    expect(text).toContain('ssh.import.notImported');
    expect(text).toContain('ssh.import.skippedNoUsername');
    const button = view.root.findAll(node => String(node.type) === 'Button')[0];
    expect(button?.props.disabled).toBe(false);
  });

  it('keeps the 14pt gutter and preserves the footer gap for hosts and empty results', () => {
    const props = {
      header: <Text>form</Text>,
      unchecked: new Set<string>(),
      onToggle: () => undefined,
      importing: false,
      canImport: true,
      onImport: () => undefined,
    };
    const view = render(
      <SshConfigImportPreview
        {...props}
        plan={{
          hosts: [hostDraft('alpha')],
          skipped: [{ alias: 'broken', reason: 'noUsername' }],
          startSortOrder: 0,
        }}
      />
    );
    const list = view.root.findAll(node => String(node.type) === 'FlashList')[0];
    expect(list?.props.contentContainerStyle).toEqual({
      paddingBottom: 32,
      paddingHorizontal: 14,
      paddingTop: 14,
    });
    expect(JSON.stringify(view.toJSON())).toContain('"className":"pb-2"');
    expect(
      view.root.findAll(
        node => String(node.type) === 'View' && node.props.className === 'gap-4 pt-2'
      )
    ).toHaveLength(1);

    act(() => {
      view.update(
        <SshConfigImportPreview
          {...props}
          canImport={false}
          plan={{ hosts: [], skipped: [], startSortOrder: 0 }}
        />
      );
    });
    expect(JSON.stringify(view.toJSON())).toContain(
      '"className":"pb-2 text-sm text-muted-foreground"'
    );
    expect(
      view.root.findAll(
        node => String(node.type) === 'View' && node.props.className === 'gap-4 pt-2'
      )
    ).toHaveLength(1);
  });

  it('reserves the IME in the frame and re-runs the reveal when the keyboard settles', () => {
    vi.useFakeTimers();
    keyboardMotion.value = 240;
    const view = render(
      <SshConfigImportPreview
        plan={null}
        header={<Text>form</Text>}
        unchecked={new Set()}
        onToggle={() => undefined}
        importing={false}
        canImport={false}
        onImport={() => undefined}
      />
    );
    const frames = view.root.findAll(node => String(node.type) === 'Animated.View');
    expect(frames).toHaveLength(1);
    const frameStyle = frames[0]?.props.style as unknown[];
    expect(frameStyle).toContainEqual({ paddingBottom: 240 });
    const listNode = view.root.findAll(node => String(node.type) === 'FlashList')[0];
    expect(listNode?.props.automaticallyAdjustKeyboardInsets).toBeUndefined();

    act(() => {
      keyboardMotion.settledHeight = 240;
      for (const listener of keyboardMotion.transitionListeners) {
        listener(240);
      }
    });
    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(reveal.scrollFocusedInputAboveKeyboard).toHaveBeenCalledTimes(1);
    const options = reveal.scrollFocusedInputAboveKeyboard.mock.calls[0]?.[0] as {
      current: { scrollTo: (options: { y: number; animated?: boolean }) => void } | null;
    };
    options.current?.scrollTo({ y: 120, animated: false });
    expect(listControls.scrollToOffset).toHaveBeenCalledWith({ offset: 120, animated: false });
  });

  it('clamps the IME inset to keep the list viewport and drops a stale frame measurement', () => {
    keyboardMotion.value = 336;
    const preview = () => (
      <SshConfigImportPreview
        plan={null}
        header={<Text>form</Text>}
        unchecked={new Set()}
        onToggle={() => undefined}
        importing={false}
        canImport={false}
        onImport={() => undefined}
      />
    );
    const view = render(preview());
    const frame = () => {
      const frameNode = view.root.findAll(child => String(child.type) === 'Animated.View')[0];
      if (!frameNode) {
        throw new TypeError('The import preview renders no frame');
      }
      return frameNode;
    };
    const layout = (height: number) => {
      const onLayout = frame().props.onLayout as
        | ((event: { nativeEvent: { layout: { width: number; height: number } } }) => void)
        | undefined;
      if (!onLayout) {
        throw new TypeError('The import preview frame renders no layout handler');
      }
      act(() => {
        onLayout({ nativeEvent: { layout: { width: 411, height } } });
      });
    };
    const inset = () => {
      const style = frame().props.style as (Record<string, unknown> | undefined)[];
      const entry = style.find(
        item => item !== undefined && typeof item.paddingBottom === 'number'
      );
      if (typeof entry?.paddingBottom !== 'number') {
        throw new TypeError('The import preview frame wrote no numeric paddingBottom');
      }
      return entry.paddingBottom;
    };

    layout(758);
    expect(inset()).toBe(336);

    layout(253);
    expect(inset()).toBe(253 - MIN_BODY_VIEWPORT);

    // A rotation render still carries the portrait frame measurement, which
    // says nothing about the landscape room.
    windowState.height = 402;
    act(() => {
      view.update(preview());
    });
    expect(inset()).toBe(0);

    layout(298);
    expect(inset()).toBe(298 - MIN_BODY_VIEWPORT);
  });
});
