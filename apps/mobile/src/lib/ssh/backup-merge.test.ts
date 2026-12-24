import { expect, it, vi } from 'vitest';

import { mergeSshBackup } from './backup-merge';
import { readSshBackup } from './backup-payload';
import { createSshTestDatabase } from './database.test-helpers';
import { createForward, listForwards } from './forwards';
import { createHost, listHosts } from './hosts';
import { createKey } from './keys';
import { listKnownHosts, trustHostKey } from './known-hosts';
import { createSnippet, listSnippets } from './snippets';

vi.mock('expo-crypto', () => ({ randomUUID: () => crypto.randomUUID() }));

const targetPattern = '[target.test]:2222';

it('imports every key algorithm a host stores instead of treating the second as a conflict', () => {
  const source = createSshTestDatabase();
  const ed25519 = {
    hostPattern: targetPattern,
    keyAlgorithm: 'ssh-ed25519',
    publicKeyBase64: 'ed25519-fixture',
    fingerprintSha256: 'SHA256:host',
  };
  trustHostKey(source, ed25519, 103);
  trustHostKey(
    source,
    {
      hostPattern: targetPattern,
      keyAlgorithm: 'ssh-rsa',
      publicKeyBase64: 'rsa-fixture',
      fingerprintSha256: 'SHA256:host-rsa',
    },
    106
  );
  const backup = readSshBackup(source);

  const empty = mergeSshBackup(createSshTestDatabase(), backup);
  expect(empty.additions.knownHosts.map(row => row.keyAlgorithm)).toEqual([
    'ssh-ed25519',
    'ssh-rsa',
  ]);
  expect(empty.conflicts).toEqual([]);

  const partial = createSshTestDatabase();
  trustHostKey(partial, ed25519, 103);
  const partialPlan = mergeSshBackup(partial, backup);
  expect(partialPlan.additions.knownHosts.map(row => row.keyAlgorithm)).toEqual(['ssh-rsa']);
  expect(listKnownHosts(partial).map(row => row.keyAlgorithm)).toEqual(['ssh-ed25519', 'ssh-rsa']);
});

it('keeps hosts that share a label but not a machine apart with their own snippets', () => {
  const destination = createSshTestDatabase();
  const existing = createHost(
    destination,
    { label: 'linux', hostname: 'one.test', username: 'test', authMethod: 'password' },
    1
  );
  createSnippet(destination, { label: 'local', command: 'pwd', hostId: existing.id }, 2);
  const source = createSshTestDatabase();
  const other = createHost(
    source,
    { label: 'linux', hostname: 'two.test', username: 'test', authMethod: 'password' },
    3
  );
  createSnippet(source, { label: 'local', command: 'uptime', hostId: other.id }, 4);

  const plan = mergeSshBackup(destination, readSshBackup(source));

  expect(plan.conflicts).toEqual([]);
  expect(listHosts(destination).map(host => host.hostname)).toEqual(['one.test', 'two.test']);
  const imported = listHosts(destination).find(host => host.hostname === 'two.test');
  expect(listSnippets(destination).find(snippet => snippet.command === 'uptime')?.hostId).toBe(
    imported?.id
  );
  expect(listSnippets(destination).filter(snippet => snippet.hostId === existing.id)).toHaveLength(
    1
  );
});

it('merges a backup only into the account bound to the database handle', () => {
  const shared = createSshTestDatabase('account-a');
  const second = { ...shared, userId: 'account-b' };
  const createdKey = createKey(
    shared,
    {
      label: 'laptop',
      algorithm: 'ed25519',
      source: 'generated',
      privateKeyOpenssh: 'test-private-key',
      publicKeyOpenssh: 'ssh-ed25519 fixture',
      fingerprintSha256: 'SHA256:laptop',
    },
    100
  );
  const createdHost = createHost(
    shared,
    {
      label: 'web',
      hostname: 'web.example.com',
      username: 'igor',
      authMethod: 'key',
      keyId: createdKey.id,
    },
    101
  );
  trustHostKey(
    shared,
    {
      hostPattern: '[web.example.com]:22',
      keyAlgorithm: 'ssh-ed25519',
      publicKeyBase64: 'fixture',
      fingerprintSha256: 'SHA256:host',
    },
    102
  );
  createSnippet(shared, { label: 'deploy', command: 'make deploy', hostId: createdHost.id }, 103);
  createForward(shared, {
    hostId: createdHost.id,
    direction: 'local',
    bindPort: 8080,
    destinationHost: 'db.example.com',
    destinationPort: 5432,
  });
  const before = readSshBackup(shared);

  const plan = mergeSshBackup(second, before);

  expect(plan.conflicts).toEqual([]);
  expect(plan.additions).toMatchObject({
    keys: expect.arrayContaining([expect.objectContaining({ label: 'laptop' })]),
    hosts: expect.arrayContaining([expect.objectContaining({ label: 'web' })]),
    knownHosts: expect.arrayContaining([
      expect.objectContaining({ hostPattern: '[web.example.com]:22' }),
    ]),
    snippets: expect.arrayContaining([expect.objectContaining({ label: 'deploy' })]),
    forwards: expect.arrayContaining([expect.objectContaining({ bindPort: 8080 })]),
  });
  expect(readSshBackup(shared)).toEqual(before);
  const merged = readSshBackup(second);
  expect(merged).toMatchObject({
    keys: [expect.objectContaining({ label: 'laptop' })],
    hosts: [expect.objectContaining({ label: 'web' })],
    knownHosts: [expect.objectContaining({ hostPattern: '[web.example.com]:22' })],
    snippets: [expect.objectContaining({ label: 'deploy' })],
    forwards: [expect.objectContaining({ bindPort: 8080 })],
  });
  expect(merged.hosts[0]?.id).not.toBe(createdHost.id);
  expect(merged.hosts[0]?.keyId).toBe(merged.keys[0]?.id);
  expect(merged.snippets[0]?.hostId).toBe(merged.hosts[0]?.id);
  expect(merged.forwards[0]?.hostId).toBe(merged.hosts[0]?.id);
  expect(() => mergeSshBackup({ ...shared, userId: '   ' }, before)).toThrow();
});

it('attaches a skipped host children to the host with the same identity', () => {
  const source = createSshTestDatabase();
  const target = createHost(
    source,
    {
      label: 'target',
      hostname: 'target.test',
      username: 'test',
      port: 2222,
      authMethod: 'password',
    },
    300
  );
  createSnippet(source, { label: 'local', command: 'ls', hostId: target.id }, 301);
  createForward(source, {
    hostId: target.id,
    direction: 'local',
    bindPort: 8080,
    destinationHost: 'localhost',
    destinationPort: 80,
    autoStart: true,
    label: 'web',
  });

  const destination = createSshTestDatabase();
  const decoy = createHost(
    destination,
    { label: 'target', hostname: 'decoy.test', username: 'test', authMethod: 'password' },
    200
  );
  const sameMachine = createHost(
    destination,
    {
      label: 'target',
      hostname: 'target.test',
      username: 'test',
      port: 2222,
      authMethod: 'password',
    },
    201
  );

  const plan = mergeSshBackup(destination, readSshBackup(source));

  expect(plan.conflicts).toContainEqual({ collection: 'hosts', label: 'target' });
  expect(plan.additions.hosts).toEqual([]);
  expect(listSnippets(destination).find(snippet => snippet.label === 'local')?.hostId).toBe(
    sameMachine.id
  );
  expect(listForwards(destination).find(forward => forward.label === 'web')?.hostId).toBe(
    sameMachine.id
  );
  expect(listForwards(destination).find(forward => forward.label === 'web')?.hostId).not.toBe(
    decoy.id
  );
  expect(listHosts(destination)).toHaveLength(2);
});
