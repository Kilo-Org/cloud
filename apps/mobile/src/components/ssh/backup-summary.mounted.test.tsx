import { afterEach, expect, it, vi } from 'vitest';

import { SshBackupOutcome } from '@/components/ssh/backup-summary';
import { type SshBackupPlan } from '@/lib/ssh/backup-merge';
import { act, type ReactTestRenderer, TestRenderer } from '@/test/renderer';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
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
        label: 'target',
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
        label: 'local',
        command: 'ls',
        appendNewline: true,
        hostId: 'incoming-host',
        sortOrder: 0,
        createdAt: 3,
        updatedAt: 3,
      },
      {
        id: 'incoming-global-snippet',
        label: 'everywhere',
        command: 'pwd',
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
        label: 'web',
      },
    ],
  };
  return { incoming: backup, additions: backup, conflicts: [] };
}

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

it('previews the exact added known hosts, forwards and snippets before import', () => {
  const renderer = renderOutcome();
  const rendered = JSON.stringify(renderer.toJSON());
  for (const expected of [
    'ssh.knownHosts.title',
    'target.test:2222',
    'ssh-ed25519',
    'SHA256:backup-fingerprint',
    'ssh.forwards.title',
    'web',
    'ssh.forwards.localLine',
    'ssh.forwards.autoStartShort',
    'ssh.backup.counts.snippets',
    'local',
    'everywhere',
    'ssh.snippets.everyHost',
    'ls',
    'pwd',
  ]) {
    expect(rendered).toContain(expected);
  }
});
