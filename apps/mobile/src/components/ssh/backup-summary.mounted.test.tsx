import { afterEach, expect, it, vi } from 'vitest';

import { type SshBackup } from '@/lib/ssh/backup-payload';
import { type SshBackupPlan } from '@/lib/ssh/backup-merge';
import { act, type ReactTestRenderer, TestRenderer } from '@/test/renderer';

import { SSH_BACKUP_PREVIEW_LIMIT, SshBackupAdditions, SshBackupConflicts } from './backup-summary';

vi.mock('expo-crypto', () => ({
  randomUUID: () => '00000000-0000-4000-8000-000000000001',
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: { label?: string }) =>
      values?.label === undefined ? key : `${key}:${values.label}`,
  }),
}));
vi.mock('react-native', () => ({ View: 'View' }));
vi.mock('@/components/ui/card', () => ({ Card: 'Card' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));

let mounted: ReactTestRenderer | null = null;

afterEach(() => {
  act(() => {
    mounted?.unmount();
  });
  mounted = null;
});

function emptyBackup(): SshBackup {
  return {
    format: 'kilo-ssh',
    version: 1,
    hosts: [],
    keys: [],
    knownHosts: [],
    snippets: [],
    forwards: [],
  };
}

function mount(plan: SshBackupPlan): ReactTestRenderer {
  act(() => {
    mounted = TestRenderer.create(<SshBackupAdditions plan={plan} />);
  });
  if (mounted === null) {
    throw new Error('Additions did not mount');
  }
  return mounted;
}

it('returns null when there is nothing to add', () => {
  const renderer = mount({
    incoming: emptyBackup(),
    additions: emptyBackup(),
    conflicts: [],
  });
  expect(renderer.toJSON()).toBeNull();
});

it('shows every added host, jump, key, known host, forward and snippet', () => {
  const bastion: SshBackup['hosts'][number] = {
    id: 'host-bastion',
    label: 'Bastion',
    hostname: 'bastion.example.test',
    port: 22,
    username: 'jump',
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
  };
  const host: SshBackup['hosts'][number] = {
    ...bastion,
    id: 'host-app',
    label: 'App',
    hostname: 'app.example.test',
    port: 2222,
    username: 'deploy',
    jumpHostId: bastion.id,
  };
  const key: SshBackup['keys'][number] = {
    id: 'key-1',
    label: 'Deploy key',
    algorithm: 'ed25519',
    source: 'generated',
    privateKeyOpenssh: 'PRIVATE',
    publicKeyOpenssh: 'ssh-ed25519 PUBLIC',
    fingerprintSha256: 'SHA256:keyfingerprint',
    passphrase: null,
    createdAt: 1,
  };
  const knownHost: SshBackup['knownHosts'][number] = {
    id: 'known-1',
    hostPattern: 'app.example.test',
    keyAlgorithm: 'ssh-ed25519',
    publicKeyBase64: 'PUBLIC',
    fingerprintSha256: 'SHA256:hostfingerprint',
    addedAt: 1,
  };
  const forward: SshBackup['forwards'][number] = {
    id: 'forward-1',
    hostId: host.id,
    direction: 'remote',
    bindHost: 'wildcard.example.test',
    bindPort: 8080,
    destinationHost: 'loopback.example.test',
    destinationPort: 3000,
    autoStart: true,
    label: 'Web app',
  };
  const snippet: SshBackup['snippets'][number] = {
    id: 'snippet-1',
    label: 'Deploy',
    command: 'docker compose up -d',
    appendNewline: true,
    hostId: host.id,
    sortOrder: 0,
    createdAt: 1,
    updatedAt: 1,
  };
  const incoming: SshBackup = {
    ...emptyBackup(),
    hosts: [bastion, host],
    keys: [key],
    knownHosts: [knownHost],
    snippets: [snippet],
    forwards: [forward],
  };
  const additions: SshBackup = {
    ...incoming,
    hosts: [host],
  };
  const renderer = mount({ incoming, additions, conflicts: [] });
  const rendered = JSON.stringify(renderer.toJSON());

  expect(rendered).toContain('App');
  expect(rendered).toContain('deploy@app.example.test:2222');
  expect(rendered).toContain('ssh.hosts.viaJump:Bastion');
  expect(rendered).toContain('Deploy key');
  expect(rendered).toContain('ed25519');
  expect(rendered).toContain('SHA256:keyfingerprint');
  expect(rendered).toContain('app.example.test');
  expect(rendered).toContain('ssh-ed25519');
  expect(rendered).toContain('SHA256:hostfingerprint');
  expect(rendered).toContain('Web app');
  expect(rendered).toContain('ssh.forwards.remoteLine');
  expect(rendered).toContain('ssh.forwards.autoStartShort');
  expect(rendered).toContain('wildcard.example.test:8080 → loopback.example.test:3000');
  expect(rendered).toContain('Deploy');
  expect(rendered).toContain('ssh.snippets.host: App');
  expect(rendered).toContain('docker compose up -d');
});

it('shows a forward mapping even when the forward has a custom label', () => {
  const forward: SshBackup['forwards'][number] = {
    id: 'forward-2',
    hostId: 'host-1',
    direction: 'local',
    bindHost: 'loopback.example.test',
    bindPort: 5432,
    destinationHost: 'db.example.test',
    destinationPort: 5432,
    autoStart: false,
    label: 'Database',
  };
  const additions: SshBackup = {
    ...emptyBackup(),
    forwards: [forward],
  };
  const renderer = mount({
    incoming: { ...emptyBackup(), forwards: [forward] },
    additions,
    conflicts: [],
  });
  const rendered = JSON.stringify(renderer.toJSON());
  expect(rendered).toContain('Database');
  expect(rendered).toContain('ssh.forwards.localLine');
  expect(rendered).not.toContain('ssh.forwards.autoStartShort');
  expect(rendered).toContain('loopback.example.test:5432 → db.example.test:5432');
});

it('caps each additions collection and clips long preview text', () => {
  const longLabel = `Host ${'a'.repeat(4000)}`;
  const longCommand = `echo ${'b'.repeat(4000)}`;
  const hostBase: SshBackup['hosts'][number] = {
    id: 'host-base',
    label: 'Host',
    hostname: 'host.example.test',
    port: 22,
    username: 'user',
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
  };
  const bastion: SshBackup['hosts'][number] = {
    ...hostBase,
    id: 'host-bastion',
    label: 'Bastion',
  };
  const hosts = Array.from({ length: SSH_BACKUP_PREVIEW_LIMIT + 5 }, (_, index) => ({
    ...hostBase,
    id: `host-${index}`,
    label: index === 0 ? longLabel : `Host ${index}`,
    jumpHostId: bastion.id,
  }));
  const snippetBase: SshBackup['snippets'][number] = {
    id: 'snippet-base',
    label: 'Snippet',
    command: 'echo base',
    appendNewline: true,
    hostId: null,
    sortOrder: 0,
    createdAt: 1,
    updatedAt: 1,
  };
  const snippets = Array.from({ length: SSH_BACKUP_PREVIEW_LIMIT + 5 }, (_, index) => ({
    ...snippetBase,
    id: `snippet-${index}`,
    label: `Snippet ${index}`,
    command: index === 0 ? longCommand : `echo ${index}`,
  }));
  const incoming: SshBackup = { ...emptyBackup(), hosts: [bastion, ...hosts], snippets };
  const additions: SshBackup = { ...emptyBackup(), hosts, snippets };
  const renderer = mount({ incoming, additions, conflicts: [] });
  const rendered = JSON.stringify(renderer.toJSON());
  const expectedCount = `${SSH_BACKUP_PREVIEW_LIMIT}/${SSH_BACKUP_PREVIEW_LIMIT + 5}`;

  expect(rendered).toContain(expectedCount);
  expect(rendered).toContain('Host 19');
  expect(rendered).not.toContain('Host 20');
  expect(rendered).toContain('Snippet 19');
  expect(rendered).not.toContain('Snippet 20');
  expect(rendered).toContain('Bastion');
  expect(rendered).not.toContain(longLabel);
  expect(rendered).not.toContain(longCommand);
  expect(rendered).toContain(`${longLabel.slice(0, 160)}…`);
  expect(rendered).toContain(`${longCommand.slice(0, 160)}…`);
});

it('caps each conflict collection in the preview', () => {
  const conflicts = Array.from({ length: SSH_BACKUP_PREVIEW_LIMIT + 5 }, (_, index) => ({
    collection: 'hosts' as const,
    label: `Kept host ${index}`,
  }));
  act(() => {
    mounted = TestRenderer.create(
      <SshBackupConflicts plan={{ incoming: emptyBackup(), additions: emptyBackup(), conflicts }} />
    );
  });
  if (mounted === null) {
    throw new Error('Conflicts did not mount');
  }
  const rendered = JSON.stringify(mounted.toJSON());
  expect(rendered).toContain(`${SSH_BACKUP_PREVIEW_LIMIT}/${SSH_BACKUP_PREVIEW_LIMIT + 5}`);
  expect(rendered).toContain('Kept host 19');
  expect(rendered).not.toContain('Kept host 20');
});
