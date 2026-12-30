import { type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type SshBackupPlan } from '@/lib/ssh/backup-merge';
import { type SshBackup } from '@/lib/ssh/backup-payload';
import { type SshConfigHostDraft } from '@/lib/ssh/config-import';
import { act, type ReactTestRenderer, TestRenderer } from '@/test/renderer';

import { SshBackupAdditions } from './backup-additions';
import { ImportPreviewRow } from './import-preview-row';

type FlashListProps = {
  data?: readonly { id: string }[];
  renderItem?: (info: { item: { id: string } | undefined; index: number }) => ReactNode;
  keyExtractor?: (item: { id: string } | undefined, index: number) => string;
  nestedScrollEnabled?: boolean;
  style?: { flex?: number; height?: number };
  [key: string]: unknown;
};

const FLASH_LIST_VIEWPORT_ROWS = 4;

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

vi.mock('react-native', () => ({ View: 'View' }));
vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: () => ({ t: testState.t }),
}));
vi.mock('expo-crypto', () => ({ randomUUID: () => 'id-fixture' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/choice-row', () => ({ ChoiceRow: 'ChoiceRow' }));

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
});

/** Everything the element prints, as one string. */
function printed(element: React.ReactElement): string {
  act(() => {
    mounted = TestRenderer.create(element);
  });
  return JSON.stringify(mounted?.toJSON());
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
    expect(text).toContain('bank.test');
    expect(text).toContain('SHA256:swapped');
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
