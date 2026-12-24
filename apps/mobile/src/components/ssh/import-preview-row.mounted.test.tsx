import { afterEach, expect, it, vi } from 'vitest';

import { type SshConfigHostDraft } from '@/lib/ssh/config-import';
import { act, type ReactTestRenderer, TestRenderer } from '@/test/renderer';

import { ImportPreviewRow } from './import-preview-row';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: { label?: string }) =>
      values?.label === undefined ? key : `${key}:${values.label}`,
  }),
}));
vi.mock('react-native', () => ({ View: 'View' }));
vi.mock('@/components/ui/choice-row', () => ({ ChoiceRow: 'ChoiceRow' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));

let mounted: ReactTestRenderer | null = null;

afterEach(() => {
  act(() => {
    mounted?.unmount();
  });
  mounted = null;
});

const draft: SshConfigHostDraft = {
  alias: 'app',
  hostname: 'app.example.test',
  port: 2222,
  username: 'deploy',
  authMethod: 'password',
  identityFile: null,
  jumpTarget: 'bastion',
  jumpHostId: null,
  forwards: [
    {
      direction: 'local',
      bindHost: 'loopback.example.test',
      bindPort: 5432,
      destinationHost: 'db.example.test',
      destinationPort: 5432,
    },
    {
      direction: 'remote',
      bindHost: 'wildcard.example.test',
      bindPort: 8080,
      destinationHost: 'loopback.example.test',
      destinationPort: 3000,
    },
  ],
  warnings: [],
};

it('shows resolved jump and forward rules even when there are no warnings', () => {
  act(() => {
    mounted = TestRenderer.create(
      <ImportPreviewRow draft={draft} checked onToggle={() => undefined} />
    );
  });
  if (mounted === null) {
    throw new Error('Preview row did not mount');
  }
  const rendered = JSON.stringify(mounted.toJSON());
  expect(rendered).toContain('ssh.hosts.viaJump:bastion');
  expect(rendered).toContain(
    'ssh.forwards.localLine loopback.example.test:5432 → db.example.test:5432'
  );
  expect(rendered).toContain(
    'ssh.forwards.remoteLine wildcard.example.test:8080 → loopback.example.test:3000'
  );
});

it('announces the jump, forward and warning details with the row', () => {
  const withAttention: SshConfigHostDraft = {
    ...draft,
    warnings: [{ kind: 'needsKey', identityFile: '~/.ssh/id_ed25519' }],
  };
  act(() => {
    mounted = TestRenderer.create(
      <ImportPreviewRow draft={withAttention} checked onToggle={() => undefined} />
    );
  });
  if (mounted === null) {
    throw new Error('Preview row did not mount');
  }
  const row = mounted.root.find(node => (node.type as string) === 'ChoiceRow');
  expect(row.props.accessibleName).toBe(
    [
      'app',
      'deploy@app.example.test:2222',
      'ssh.import.needsKey',
      'ssh.hosts.viaJump:bastion',
      'ssh.forwards.localLine loopback.example.test:5432 → db.example.test:5432',
      'ssh.forwards.remoteLine wildcard.example.test:8080 → loopback.example.test:3000',
      'ssh.import.warnNeedsKey',
    ].join(', ')
  );
});

it('omits jump and forward lines when the draft has none', () => {
  const direct: SshConfigHostDraft = {
    ...draft,
    jumpTarget: null,
    forwards: [],
  };
  act(() => {
    mounted = TestRenderer.create(
      <ImportPreviewRow draft={direct} checked onToggle={() => undefined} />
    );
  });
  if (mounted === null) {
    throw new Error('Preview row did not mount');
  }
  const rendered = JSON.stringify(mounted.toJSON());
  expect(rendered).not.toContain('ssh.hosts.viaJump');
  expect(rendered).not.toContain('ssh.forwards.localLine');
  expect(rendered).not.toContain('ssh.forwards.remoteLine');
});
