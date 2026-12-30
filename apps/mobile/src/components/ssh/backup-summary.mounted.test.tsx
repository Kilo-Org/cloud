import { displaySafeText } from '@kilocode/app-shared/display-text';
import { afterEach, expect, it, vi } from 'vitest';

import {
  MAX_VISIBLE_CONFLICTS_PER_COLLECTION,
  SshBackupConflicts,
  SshBackupOutcome,
} from '@/components/ssh/backup-summary';
import { isolateLtrBidiText } from '@/lib/bidi';
import { type SshBackupPlan } from '@/lib/ssh/backup-merge';
import { act, type ReactTestInstance, type ReactTestRenderer, TestRenderer } from '@/test/renderer';

function untrusted(text: string): string {
  return isolateLtrBidiText(displaySafeText(text));
}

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

let mounted: ReactTestRenderer | null = null;
afterEach(() => {
  act(() => {
    mounted?.unmount();
  });
  mounted = null;
});

function render(element: React.ReactElement) {
  act(() => {
    mounted = TestRenderer.create(element);
  });
  if (mounted === null) {
    throw new Error('Component did not mount');
  }
  return mounted;
}

function renderOutcome() {
  return render(<SshBackupOutcome plan={plan()} />);
}

function textContent(node: ReactTestInstance): string {
  return node.children
    .map(child => (typeof child === 'string' ? child : textContent(child)))
    .join('');
}

function renderedTexts(renderer: ReactTestRenderer): string[] {
  return renderer.root.findAllByType('Text').map(node => textContent(node));
}

it('reports only the outcome counts, leaving detailed additions to SshBackupAdditions', () => {
  const renderer = renderOutcome();
  expect(renderedTexts(renderer)).toEqual([
    'ssh.backup.outcomeTitle',
    'profiles.importConfigAdded',
    '5',
    'ssh.backup.toSkip',
    '0',
  ]);
});

it('bounds mounted conflict labels while each collection header keeps its full total', () => {
  const conflicts: SshBackupPlan['conflicts'] = [];
  for (let index = 0; index < MAX_VISIBLE_CONFLICTS_PER_COLLECTION + 5; index += 1) {
    conflicts.push({ collection: 'knownHosts', label: `known-${index}` });
  }
  conflicts.push(
    { collection: 'snippets', label: 'snippet-0' },
    { collection: 'snippets', label: 'snippet-1' },
    { collection: 'snippets', label: 'snippet-2' }
  );
  const renderer = render(
    <SshBackupConflicts
      plan={{ incoming: plan().incoming, additions: plan().additions, conflicts }}
    />
  );
  const expectedKnown = Array.from({ length: MAX_VISIBLE_CONFLICTS_PER_COLLECTION }, (_, index) =>
    untrusted(`known-${index}`)
  );
  expect(renderedTexts(renderer)).toEqual([
    'ssh.backup.mergeStrategy',
    'ssh.backup.mergeDescription',
    'ssh.backup.conflicts',
    'ssh.knownHosts.title',
    String(MAX_VISIBLE_CONFLICTS_PER_COLLECTION + 5),
    ...expectedKnown,
    'ssh.backup.counts.snippets',
    '3',
    untrusted('snippet-0'),
    untrusted('snippet-1'),
    untrusted('snippet-2'),
  ]);
});

it('escapes control and bidi characters in untrusted conflict text', () => {
  const malicious = '\u202Ehidden\nrow';
  const renderer = render(
    <SshBackupConflicts
      plan={{
        incoming: plan().incoming,
        additions: plan().additions,
        conflicts: [{ collection: 'snippets', label: malicious }],
      }}
    />
  );
  const texts = renderedTexts(renderer);
  expect(texts).toContain(untrusted(malicious));
  expect(texts.join('\n')).not.toContain('\u202E');
  expect(texts.join('\n')).not.toContain('hidden\nrow');
  expect(texts.join('\n')).toContain('\\u202e');
});
