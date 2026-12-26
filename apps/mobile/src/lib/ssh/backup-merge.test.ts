import { expect, it, vi } from 'vitest';

import { mergeSshBackup } from './backup-merge';
import { readSshBackup } from './backup-payload';
import { createSshTestDatabase } from './database.test-helpers';
import { createForward, listForwards } from './forwards';
import { createHost, listHosts } from './hosts';
import { listKnownHosts, trustHostKey } from './known-hosts';
import { createSnippet, listSnippets } from './snippets';

vi.mock('expo-crypto', () => ({ randomUUID: () => crypto.randomUUID() }));

const targetPattern = '[target.test]:2222';

it('imports every key algorithm for a newly added host and skips other known host patterns', () => {
  const source = createSshTestDatabase();
  createHost(
    source,
    {
      label: 'target',
      hostname: 'target.test',
      username: 'test',
      port: 2222,
      authMethod: 'password',
    },
    100
  );
  trustHostKey(
    source,
    {
      hostPattern: targetPattern,
      keyAlgorithm: 'ssh-ed25519',
      publicKeyBase64: 'ed25519-fixture',
      fingerprintSha256: 'SHA256:host',
    },
    103
  );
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
  trustHostKey(
    source,
    {
      hostPattern: 'unrelated.test',
      keyAlgorithm: 'ssh-ed25519',
      publicKeyBase64: 'unrelated-fixture',
      fingerprintSha256: 'SHA256:unrelated',
    },
    107
  );
  const backup = readSshBackup(source);

  const destination = createSshTestDatabase();
  const empty = mergeSshBackup(destination, backup);
  expect(empty.additions.knownHosts.map(row => row.keyAlgorithm)).toEqual([
    'ssh-ed25519',
    'ssh-rsa',
  ]);
  expect(empty.conflicts).toEqual([{ collection: 'knownHosts', label: 'unrelated.test' }]);
  expect(listKnownHosts(destination).map(row => row.keyAlgorithm)).toEqual([
    'ssh-ed25519',
    'ssh-rsa',
  ]);

  const existingDestination = createSshTestDatabase();
  createHost(
    existingDestination,
    {
      label: 'existing',
      hostname: 'target.test',
      username: 'test',
      port: 2222,
      authMethod: 'password',
    },
    200
  );
  const existingPatternPlan = mergeSshBackup(existingDestination, backup);
  expect(existingPatternPlan.additions.hosts.map(host => host.label)).toEqual(['target']);
  expect(existingPatternPlan.additions.knownHosts).toEqual([]);
  expect(existingPatternPlan.conflicts).toEqual([
    { collection: 'knownHosts', label: targetPattern },
    { collection: 'knownHosts', label: 'unrelated.test' },
  ]);
  expect(listKnownHosts(existingDestination)).toEqual([]);
});

it('leaves already trusted known host patterns untouched for newly added hosts', () => {
  const source = createSshTestDatabase();
  createHost(
    source,
    {
      label: 'target',
      hostname: 'target.test',
      username: 'test',
      port: 2222,
      authMethod: 'password',
    },
    100
  );
  trustHostKey(
    source,
    {
      hostPattern: targetPattern,
      keyAlgorithm: 'ssh-ed25519',
      publicKeyBase64: 'ed25519-fixture',
      fingerprintSha256: 'SHA256:host',
    },
    103
  );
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

  const destination = createSshTestDatabase();
  trustHostKey(
    destination,
    {
      hostPattern: targetPattern,
      keyAlgorithm: 'ssh-rsa',
      publicKeyBase64: 'existing-rsa-fixture',
      fingerprintSha256: 'SHA256:existing',
    },
    50
  );
  const existingTrust = listKnownHosts(destination);

  const plan = mergeSshBackup(destination, backup);

  expect(plan.additions.hosts.map(host => host.label)).toEqual(['target']);
  expect(plan.additions.knownHosts).toEqual([]);
  expect(plan.conflicts).toEqual([{ collection: 'knownHosts', label: targetPattern }]);
  expect(listKnownHosts(destination)).toEqual(existingTrust);
});

it('matches host patterns without regard to letter case', () => {
  const source = createSshTestDatabase();
  createHost(
    source,
    {
      label: 'target',
      hostname: 'Target.Test',
      username: 'test',
      port: 2222,
      authMethod: 'password',
    },
    100
  );
  trustHostKey(
    source,
    {
      hostPattern: '[target.test]:2222',
      keyAlgorithm: 'ssh-ed25519',
      publicKeyBase64: 'ed25519-fixture',
      fingerprintSha256: 'SHA256:host',
    },
    103
  );
  const backup = readSshBackup(source);

  const destination = createSshTestDatabase();
  const plan = mergeSshBackup(destination, backup);
  expect(plan.additions.knownHosts.map(row => row.hostPattern)).toEqual(['[target.test]:2222']);
  expect(listKnownHosts(destination).map(row => row.hostPattern)).toEqual(['[target.test]:2222']);

  const matched = createSshTestDatabase();
  trustHostKey(
    matched,
    {
      hostPattern: '[TARGET.TEST]:2222',
      keyAlgorithm: 'ssh-ed25519',
      publicKeyBase64: 'existing-fixture',
      fingerprintSha256: 'SHA256:existing',
    },
    50
  );
  const existingTrust = listKnownHosts(matched);
  const matchedPlan = mergeSshBackup(matched, backup);
  expect(matchedPlan.additions.knownHosts).toEqual([]);
  expect(matchedPlan.conflicts).toEqual([
    { collection: 'knownHosts', label: '[target.test]:2222' },
  ]);
  expect(listKnownHosts(matched)).toEqual(existingTrust);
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

it('does not attach a skipped host children to the host with the same identity', () => {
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
  expect(plan.conflicts).toContainEqual({ collection: 'snippets', label: 'local' });
  expect(plan.conflicts).toContainEqual({ collection: 'forwards', label: 'web' });
  expect(plan.additions.hosts).toEqual([]);
  expect(plan.additions.snippets).toEqual([]);
  expect(plan.additions.forwards).toEqual([]);
  expect(listSnippets(destination).find(snippet => snippet.label === 'local')).toBeUndefined();
  expect(listForwards(destination).find(forward => forward.label === 'web')).toBeUndefined();
  expect(listSnippets(destination).filter(snippet => snippet.hostId === sameMachine.id)).toEqual(
    []
  );
  expect(listForwards(destination).filter(forward => forward.hostId === sameMachine.id)).toEqual(
    []
  );
  expect(listForwards(destination).filter(forward => forward.hostId === decoy.id)).toEqual([]);
  expect(listHosts(destination)).toHaveLength(2);
});
