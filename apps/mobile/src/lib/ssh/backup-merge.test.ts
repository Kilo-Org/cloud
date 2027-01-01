import { expect, it, vi } from 'vitest';

import { mergeSshBackup, planSshBackupMerge } from './backup-merge';
import { InvalidSshExportError, readSshBackup, type SshBackup } from './backup-payload';
import { type SqlValue, type SshDatabase } from './database';
import { createSshTestDatabase } from './database.test-helpers';
import { createForward, listForwards } from './forwards';
import { createHost, deleteHost, listHosts } from './hosts';
import { createKey, deleteKey, listKeys } from './keys';
import { listKnownHosts, removeKnownHost, trustHostKey } from './known-hosts';
import { createSnippet, listSnippets } from './snippets';

vi.mock('expo-crypto', () => ({ randomUUID: () => crypto.randomUUID() }));

const targetPattern = '[target.test]:2222';

function recordStatements(source: SshDatabase) {
  const statements: { kind: 'select' | 'write'; source: string; params: SqlValue[] }[] = [];
  const recorded: SshDatabase = {
    ...source,
    getAllSync: <T>(sql: string, params: SqlValue[]) => {
      statements.push({ kind: 'select', source: sql, params: [...params] });
      return source.getAllSync<T>(sql, params);
    },
    runSync: (sql: string, params: SqlValue[]) => {
      statements.push({ kind: 'write', source: sql, params: [...params] });
      source.runSync(sql, params);
    },
  };
  return { db: recorded, statements };
}

function multiChunkBackup(): SshBackup {
  const keys: SshBackup['keys'] = Array.from(
    { length: 110 },
    (_, index): SshBackup['keys'][number] => ({
      id: `key-${index}`,
      label: `key-${index}`,
      algorithm: 'ed25519',
      source: 'imported',
      privateKeyOpenssh: `private-${index}`,
      publicKeyOpenssh: `public-${index}`,
      fingerprintSha256: `SHA256:key-${index}`,
      passphrase: null,
      createdAt: 1000 + index,
    })
  );
  const hosts: SshBackup['hosts'] = Array.from(
    { length: 150 },
    (_, index): SshBackup['hosts'][number] => ({
      id: `host-${index}`,
      label: `host-${index}`,
      hostname: `host-${index}.test`,
      port: 22,
      username: 'test',
      authMethod: index < 110 ? 'key' : 'password',
      password: null,
      keyId: index < 110 ? (keys[index]?.id ?? null) : null,
      jumpHostId: null,
      tmuxAttach: index % 2 === 0,
      tmuxSessionName: null,
      sortOrder: index,
      lastConnectedAt: null,
      createdAt: 2000 + index,
      updatedAt: 3000 + index,
    })
  );
  const knownHosts: SshBackup['knownHosts'] = Array.from(
    { length: 300 },
    (_, index): SshBackup['knownHosts'][number] => {
      const host = hosts[index % hosts.length];
      if (host === undefined) {
        throw new Error('Missing fixture host');
      }
      return {
        id: `known-${index}`,
        hostPattern: host.hostname,
        keyAlgorithm: index < 150 ? 'ssh-ed25519' : 'ssh-rsa',
        publicKeyBase64: `known-public-${index}`,
        fingerprintSha256: `SHA256:known-${index}`,
        addedAt: 4000 + index,
      };
    }
  );
  const snippets: SshBackup['snippets'] = Array.from(
    { length: 120 },
    (_, index): SshBackup['snippets'][number] => {
      const host = hosts[index % hosts.length];
      if (host === undefined) {
        throw new Error('Missing fixture host');
      }
      return {
        id: `snippet-${index}`,
        label: `snippet-${index}`,
        command: `echo ${index}`,
        appendNewline: index % 2 === 0,
        hostId: host.id,
        sortOrder: index,
        createdAt: 5000 + index,
        updatedAt: 6000 + index,
      };
    }
  );
  const forwards: SshBackup['forwards'] = Array.from(
    { length: 110 },
    (_, index): SshBackup['forwards'][number] => {
      const host = hosts[index % hosts.length];
      if (host === undefined) {
        throw new Error('Missing fixture host');
      }
      return {
        id: `forward-${index}`,
        hostId: host.id,
        direction: 'local',
        bindHost: '127.0.0.1',
        bindPort: 20_000 + index,
        destinationHost: 'localhost',
        destinationPort: 80,
        autoStart: false,
        label: null,
      };
    }
  );
  return {
    format: 'kilo-ssh',
    version: 1,
    keys,
    hosts,
    knownHosts,
    snippets,
    forwards,
  };
}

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

it('imports every collection in bounded multi-row chunks', () => {
  const destination = createSshTestDatabase();
  const { db: recorded, statements } = recordStatements(destination);

  const plan = mergeSshBackup(recorded, multiChunkBackup());

  expect(plan.additions.hosts).toHaveLength(150);
  const inserts = statements.filter(
    statement => statement.kind === 'write' && statement.source.startsWith('insert into ')
  );
  expect(inserts).toHaveLength(12);
  expect(inserts.map(statement => statement.params.length)).toEqual([
    990, 110, 992, 992, 416, 994, 994, 112, 999, 81, 990, 110,
  ]);
  expect(inserts.every(statement => statement.params.length <= 999)).toBe(true);
  expect(inserts.map(statement => /^insert into (\w+)/.exec(statement.source)?.[1])).toEqual([
    'ssh_keys',
    'ssh_keys',
    'ssh_hosts',
    'ssh_hosts',
    'ssh_hosts',
    'ssh_known_hosts',
    'ssh_known_hosts',
    'ssh_known_hosts',
    'ssh_snippets',
    'ssh_snippets',
    'ssh_forwards',
    'ssh_forwards',
  ]);
  expect(statements.filter(statement => statement.kind === 'select')).toHaveLength(5);
  expect(statements.filter(statement => statement.kind === 'write')).toHaveLength(12);

  const restored = readSshBackup(destination);
  expect(restored.keys).toHaveLength(110);
  expect(restored.hosts).toHaveLength(150);
  expect(restored.knownHosts).toHaveLength(300);
  expect(restored.snippets).toHaveLength(120);
  expect(restored.forwards).toHaveLength(110);
  const host = restored.hosts.find(row => row.label === 'host-0');
  expect(host).toMatchObject({
    createdAt: 2000,
    updatedAt: 3000,
    tmuxAttach: true,
    keyId: restored.keys.find(key => key.fingerprintSha256 === 'SHA256:key-0')?.id,
  });
  expect(restored.snippets.find(row => row.label === 'snippet-0')).toMatchObject({
    hostId: host?.id,
    createdAt: 5000,
    updatedAt: 6000,
  });
  expect(restored.forwards.find(row => row.bindPort === 20_000)?.hostId).toBe(host?.id);
});

it('skips a previously conflicting known host deleted after preview', () => {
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
  const conflicting = trustHostKey(
    destination,
    {
      hostPattern: targetPattern,
      keyAlgorithm: 'ssh-ed25519',
      publicKeyBase64: 'existing-fixture',
      fingerprintSha256: 'SHA256:existing',
    },
    50
  );
  const preview = planSshBackupMerge(backup, readSshBackup(destination));
  expect(preview.additions.hosts.map(host => host.label)).toEqual([target.label]);
  expect(preview.additions.knownHosts).toEqual([]);
  expect(preview.conflicts).toEqual([{ collection: 'knownHosts', label: targetPattern }]);

  removeKnownHost(destination, conflicting.id);

  const applied = mergeSshBackup(destination, backup, preview.additions);
  expect(applied.additions.knownHosts).toEqual([]);
  expect(applied.conflicts).toEqual([{ collection: 'knownHosts', label: targetPattern }]);
  expect(listHosts(destination).map(host => host.label)).toEqual(['target']);
  expect(listKnownHosts(destination)).toEqual([]);
});

it('skips a previously conflicting host deleted after preview', () => {
  const source = createSshTestDatabase();
  createHost(
    source,
    {
      label: 'conflict',
      hostname: 'conflict.test',
      username: 'test',
      authMethod: 'password',
    },
    100
  );
  createHost(
    source,
    {
      label: 'new',
      hostname: 'new.test',
      username: 'test',
      authMethod: 'password',
    },
    101
  );
  const backup = readSshBackup(source);

  const destination = createSshTestDatabase();
  const existing = createHost(
    destination,
    {
      label: 'conflict',
      hostname: 'conflict.test',
      username: 'test',
      authMethod: 'password',
    },
    50
  );
  const preview = planSshBackupMerge(backup, readSshBackup(destination));
  expect(preview.additions.hosts.map(host => host.label)).toEqual(['new']);
  expect(preview.conflicts).toContainEqual({ collection: 'hosts', label: 'conflict' });

  deleteHost(destination, existing.id);

  const applied = mergeSshBackup(destination, backup, preview.additions);
  expect(applied.additions.hosts.map(host => host.label)).toEqual(['new']);
  expect(listHosts(destination).map(host => host.label)).toEqual(['new']);
});

it('leaves newly created rows untouched when a confirmed addition conflicts before apply', () => {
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
      publicKeyBase64: 'fixture',
      fingerprintSha256: 'SHA256:host',
    },
    103
  );
  const backup = readSshBackup(source);

  const destination = createSshTestDatabase();
  const preview = planSshBackupMerge(backup, readSshBackup(destination));
  expect(preview.additions.hosts).toHaveLength(1);
  expect(preview.additions.knownHosts).toHaveLength(1);

  const local = createHost(
    destination,
    {
      label: 'target',
      hostname: 'target.test',
      username: 'test',
      port: 2222,
      authMethod: 'password',
    },
    200
  );

  const applied = mergeSshBackup(destination, backup, preview.additions);
  expect(applied.additions.hosts).toEqual([]);
  expect(applied.additions.knownHosts).toEqual([]);
  expect(listHosts(destination).map(host => host.id)).toEqual([local.id]);
  expect(listKnownHosts(destination)).toEqual([]);
});

it('throws before writing when a confirmed host names a deleted conflicting key', () => {
  const source = createSshTestDatabase();
  const sourceKey = createKey(
    source,
    {
      label: 'shared',
      algorithm: 'ed25519',
      source: 'imported',
      privateKeyOpenssh: 'private-fixture',
      publicKeyOpenssh: 'public-fixture',
      fingerprintSha256: 'SHA256:shared',
    },
    10
  );
  createHost(
    source,
    {
      label: 'target',
      hostname: 'target.test',
      username: 'test',
      authMethod: 'key',
      keyId: sourceKey.id,
    },
    11
  );
  const backup = readSshBackup(source);

  const destination = createSshTestDatabase();
  const existingKey = createKey(
    destination,
    {
      label: 'shared',
      algorithm: 'ed25519',
      source: 'imported',
      privateKeyOpenssh: 'other-private',
      publicKeyOpenssh: 'other-public',
      fingerprintSha256: 'SHA256:shared',
    },
    20
  );
  const preview = planSshBackupMerge(backup, readSshBackup(destination));
  expect(preview.additions.keys).toEqual([]);
  expect(preview.additions.hosts.map(host => host.label)).toEqual(['target']);

  deleteKey(destination, existingKey.id);

  expect(() => mergeSshBackup(destination, backup, preview.additions)).toThrow();
  expect(listKeys(destination)).toEqual([]);
  expect(listHosts(destination)).toEqual([]);
});

it('throws before writing when a confirmed host names a deleted conflicting jump host', () => {
  const source = createSshTestDatabase();
  const sourceJump = createHost(
    source,
    {
      label: 'jump',
      hostname: 'jump.test',
      username: 'test',
      authMethod: 'password',
    },
    10
  );
  createHost(
    source,
    {
      label: 'target',
      hostname: 'target.test',
      username: 'test',
      authMethod: 'password',
      jumpHostId: sourceJump.id,
    },
    11
  );
  const backup = readSshBackup(source);

  const destination = createSshTestDatabase();
  const existingJump = createHost(
    destination,
    {
      label: 'jump',
      hostname: 'jump.test',
      username: 'test',
      authMethod: 'password',
    },
    20
  );
  const preview = planSshBackupMerge(backup, readSshBackup(destination));
  expect(preview.additions.hosts.map(host => host.label)).toEqual(['target']);

  deleteHost(destination, existingJump.id);

  expect(() => mergeSshBackup(destination, backup, preview.additions)).toThrow(
    InvalidSshExportError
  );
  expect(listHosts(destination)).toEqual([]);
});

it('validates accepted rows before writing any collection', () => {
  const source = createSshTestDatabase();
  createHost(
    source,
    { label: 'valid', hostname: 'valid.test', username: 'test', authMethod: 'password' },
    10
  );
  createSnippet(source, { label: 'one', command: 'id' }, 11);
  const backup = readSshBackup(source);
  const invalidHosts = structuredClone(backup.hosts);
  for (const host of invalidHosts) {
    host.port = 70_000;
  }
  const invalid: SshBackup = { ...backup, hosts: invalidHosts };
  const destination = createSshTestDatabase();
  const { db: recorded, statements } = recordStatements(destination);

  expect(() => mergeSshBackup(recorded, invalid)).toThrow();
  expect(statements.filter(statement => statement.kind === 'write')).toEqual([]);
  expect(listHosts(destination)).toEqual([]);
  expect(listSnippets(destination)).toEqual([]);
});
