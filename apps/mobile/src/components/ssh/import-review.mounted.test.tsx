import { afterEach, describe, expect, it, vi } from 'vitest';

import { type SshBackupPlan } from '@/lib/ssh/backup-merge';
import { type SshBackup } from '@/lib/ssh/backup-payload';
import { type SshConfigHostDraft } from '@/lib/ssh/config-import';
import { act, type ReactTestRenderer, TestRenderer } from '@/test/renderer';

import { SshBackupAdditions } from './backup-additions';
import { ImportPreviewRow } from './import-preview-row';

vi.mock('react-native', () => ({ View: 'View' }));
vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: () => ({
    t: (key: string, values?: { label?: string }) =>
      values?.label === undefined ? key : `${key} ${values.label}`,
  }),
}));
vi.mock('expo-crypto', () => ({ randomUUID: () => 'id-fixture' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/choice-row', () => ({ ChoiceRow: 'ChoiceRow' }));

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
