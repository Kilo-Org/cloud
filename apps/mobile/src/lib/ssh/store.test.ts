/* eslint-disable import/no-nodejs-modules, max-lines -- per-account isolation and the migration upgrade share the store suite through real SQL */
import { DatabaseSync } from 'node:sqlite';

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import migrations from '../../../drizzle/migrations';
import { mergeSshBackup } from './backup-merge';
import { readSshBackup } from './backup-payload';
import { importSshConfig, planSshConfigImport } from './config-import';
import { type SshDatabase } from './database';
import {
  createSshTestBackend,
  createSshTestDatabase,
  createSshTestDatabases,
} from './database.test-helpers';
import {
  createForward,
  deleteForward,
  getForward,
  listForwards,
  type SshForwardInput,
} from './forwards';
import { createHost, deleteHost, getHost, listHosts, type SshHostInput, updateHost } from './hosts';
import { createKey, deleteKey, getKey, listKeys, type SshKeyInput, updateKey } from './keys';
import { findKnownHost, listKnownHosts, removeKnownHost, trustHostKey } from './known-hosts';
import { setActiveSshAccountUserId } from './session/owner';
import { createSnippet, deleteSnippet, getSnippet, listSnippets } from './snippets';
import { claimLegacySshData, clearLegacySshData, clearSshStoredData, sshDatabase } from './store';

const ids = vi.hoisted(() => {
  let next = 0;
  return {
    nextId: () => {
      next += 1;
      return `id-${next}`;
    },
  };
});

vi.mock('expo-crypto', () => ({ randomUUID: ids.nextId }));
const kvState = vi.hoisted(() => ({
  client: null as Awaited<ReturnType<typeof createSshTestBackend>>['client'] | null,
}));
vi.mock('@/lib/persist/encrypted-kv', () => ({
  encryptedDatabase: () => {
    if (kvState.client === null) {
      throw new Error('ssh test backend is not configured');
    }
    return Promise.resolve(kvState.client);
  },
}));

let db: SshDatabase = createSshTestDatabase();

beforeEach(() => {
  db = createSshTestDatabase();
});

/** Fixture casts cover the rejection paths, which deliberately pass values the input type forbids. */
const hostInput = (label: string, extra: Record<string, unknown> = {}): SshHostInput =>
  ({
    label,
    hostname: `${label}.example.com`,
    username: 'igor',
    authMethod: 'password',
    ...extra,
  }) as unknown as SshHostInput;

const keyInput = (label: string, extra: Record<string, unknown> = {}): SshKeyInput =>
  ({
    label,
    algorithm: 'ed25519',
    source: 'generated',
    privateKeyOpenssh: `-----BEGIN OPENSSH PRIVATE KEY----- ${label}`,
    publicKeyOpenssh: `ssh-ed25519 AAAA ${label}`,
    fingerprintSha256: `SHA256:${label}`,
    ...extra,
  }) as unknown as SshKeyInput;

const host = (label: string, extra: Record<string, unknown> = {}) =>
  createHost(db, hostInput(label, extra));

const key = (label: string, extra: Record<string, unknown> = {}) =>
  createKey(db, keyInput(label, extra));

describe('the connection', () => {
  it('enforces foreign keys once the migrations have run', () => {
    expect(db.getAllSync<{ foreign_keys: number }>('PRAGMA foreign_keys', [])).toEqual([
      { foreign_keys: 1 },
    ]);
  });
});

describe('hosts', () => {
  it('lists by sort order, then label', () => {
    host('zulu', { sortOrder: 1 });
    host('alpha', { sortOrder: 0 });
    host('bravo', { sortOrder: 0 });

    expect(listHosts(db).map(row => row.label)).toEqual(['alpha', 'bravo', 'zulu']);
  });

  it('defaults the port, tmux, sort order and references', () => {
    const created = host('web');

    expect(created).toMatchObject({
      port: 22,
      tmuxAttach: false,
      sortOrder: 0,
      lastConnectedAt: null,
      keyId: null,
      jumpHostId: null,
    });
    expect(created.createdAt).toBe(created.updatedAt);
  });

  it('rejects a port outside 1-65535 and an unknown auth method on create', () => {
    expect(() => host('zero', { port: 0 })).toThrow();
    expect(() => host('high', { port: 65536 })).toThrow();
    expect(() => host('agent', { authMethod: 'agent' })).toThrow();
    expect(listHosts(db)).toEqual([]);
  });

  it('rejects a port outside 1-65535 on update', () => {
    const created = host('web');

    expect(() => updateHost(db, created.id, { port: 70000 })).toThrow();
    expect(getHost(db, created.id)?.port).toBe(22);
  });

  it('keeps the fields a patch does not name', () => {
    const created = host('web', { password: 'hunter2', tmuxAttach: true, tmuxSessionName: 'work' });

    const renamed = updateHost(db, created.id, { label: 'prod', lastConnectedAt: 500 });

    expect(renamed).toMatchObject({
      label: 'prod',
      password: 'hunter2',
      tmuxAttach: true,
      tmuxSessionName: 'work',
      lastConnectedAt: 500,
    });
  });

  it('nulls a host key reference when its key is deleted', () => {
    const created = key('laptop');
    const withKey = host('secure', { keyId: created.id, authMethod: 'key' });

    deleteKey(db, created.id);

    expect(getHost(db, withKey.id)?.keyId).toBeNull();
  });

  it('nulls a jump host reference when the jump host is deleted', () => {
    const jump = host('bastion');
    const behind = host('internal', { jumpHostId: jump.id });

    deleteHost(db, jump.id);

    expect(getHost(db, behind.id)?.jumpHostId).toBeNull();
  });

  it('deletes its snippets and forwards with it', () => {
    const doomed = host('doomed');
    const kept = host('kept');
    createSnippet(db, { label: 'deploy', command: 'make deploy', hostId: doomed.id });
    createSnippet(db, { label: 'global', command: 'uptime' });
    createForward(db, {
      hostId: doomed.id,
      direction: 'local',
      bindPort: 8080,
      destinationHost: 'db.internal',
      destinationPort: 5432,
    });
    createForward(db, {
      hostId: kept.id,
      direction: 'remote',
      bindPort: 9000,
      destinationHost: 'localhost',
      destinationPort: 3000,
    });

    deleteHost(db, doomed.id);

    expect(listSnippets(db).map(row => row.label)).toEqual(['global']);
    expect(listForwards(db).map(row => row.hostId)).toEqual([kept.id]);
  });
});

describe('keys', () => {
  it('creates, lists, reads and deletes one key', () => {
    const zulu = key('zulu');
    key('alpha');

    expect(listKeys(db).map(row => row.label)).toEqual(['alpha', 'zulu']);
    expect(getKey(db, zulu.id)).toEqual(zulu);

    deleteKey(db, zulu.id);

    expect(listKeys(db).map(row => row.label)).toEqual(['alpha']);
    expect(getKey(db, zulu.id)).toBeNull();
  });

  it('defaults the passphrase to null and rejects an unknown algorithm', () => {
    expect(key('laptop').passphrase).toBeNull();
    expect(() => key('bad', { algorithm: 'dsa' })).toThrow();
    expect(listKeys(db).map(row => row.label)).toEqual(['laptop']);
  });

  it('keeps the passphrase when a patch does not name it', () => {
    const created = key('laptop', { algorithm: 'rsa', passphrase: 'phrase' });

    const renamed = updateKey(db, created.id, { label: 'desktop' });

    expect(renamed).toMatchObject({ label: 'desktop', passphrase: 'phrase', algorithm: 'rsa' });
  });
});

describe('known hosts', () => {
  const hostKey = {
    hostPattern: '[example.com]:2222',
    keyAlgorithm: 'ssh-ed25519',
    publicKeyBase64: 'AAAAC3NzaC1lZDI1NTE5',
    fingerprintSha256: 'SHA256:first',
  };

  it('finds a trusted key by pattern and algorithm only', () => {
    const trusted = trustHostKey(db, hostKey);

    expect(findKnownHost(db, hostKey.hostPattern, hostKey.keyAlgorithm)).toEqual(trusted);
    expect(findKnownHost(db, hostKey.hostPattern, 'ssh-rsa')).toBeNull();
    expect(findKnownHost(db, 'example.com', hostKey.keyAlgorithm)).toBeNull();
  });

  it('rejects a second key for the same pattern and algorithm', () => {
    trustHostKey(db, hostKey);

    expect(() =>
      trustHostKey(db, {
        ...hostKey,
        publicKeyBase64: 'AAAAC3NzaC1yc2E',
        fingerprintSha256: 'SHA256:second',
      })
    ).toThrow();
    expect(listKnownHosts(db)).toHaveLength(1);
  });

  it('removes one entry', () => {
    const trusted = trustHostKey(db, hostKey);

    removeKnownHost(db, trusted.id);

    expect(listKnownHosts(db)).toEqual([]);
    expect(findKnownHost(db, hostKey.hostPattern, hostKey.keyAlgorithm)).toBeNull();
  });

  it('refuses an empty pattern or key', () => {
    expect(() => trustHostKey(db, { ...hostKey, hostPattern: '' })).toThrow();
    expect(() => trustHostKey(db, { ...hostKey, publicKeyBase64: '' })).toThrow();
    expect(listKnownHosts(db)).toEqual([]);
  });
});

describe('snippets', () => {
  it('orders by sort order then label, and defaults the newline', () => {
    createSnippet(db, { label: 'zulu', command: 'z', sortOrder: 1 });
    createSnippet(db, { label: 'bravo', command: 'b' });
    const saved = createSnippet(db, { label: 'alpha', command: 'a' });

    expect(listSnippets(db).map(row => row.label)).toEqual(['alpha', 'bravo', 'zulu']);
    expect(saved.appendNewline).toBe(true);
    expect(getSnippet(db, saved.id)).toEqual(saved);
  });
});

describe('forwards', () => {
  it('defaults the bind host and auto start and rejects a bad port or direction', () => {
    const owner = host('owner');
    const created = createForward(db, {
      hostId: owner.id,
      direction: 'local',
      bindPort: 8080,
      destinationHost: 'db.internal',
      destinationPort: 5432,
    });

    expect(created).toMatchObject({ bindHost: '127.0.0.1', autoStart: false, label: null });
    expect(getForward(db, created.id)).toEqual(created);
    expect(() =>
      createForward(db, {
        hostId: owner.id,
        direction: 'local',
        bindPort: 0,
        destinationHost: 'db.internal',
        destinationPort: 5432,
      })
    ).toThrow();
    expect(() =>
      createForward(db, {
        hostId: owner.id,
        direction: 'dynamic',
        bindPort: 1080,
        destinationHost: 'db.internal',
        destinationPort: 5432,
      } as unknown as SshForwardInput)
    ).toThrow();
    expect(listForwards(db)).toHaveLength(1);
  });
});

describe('per-account isolation', () => {
  const keyOn = (database: SshDatabase, name: string) => createKey(database, keyInput(name));

  const accountData = (database: SshDatabase, name: string) => {
    const createdKey = keyOn(database, name);
    const createdHost = createHost(
      database,
      hostInput(name, { keyId: createdKey.id, authMethod: 'key' })
    );
    trustHostKey(database, {
      hostPattern: `${name}.example.com`,
      keyAlgorithm: 'ssh-ed25519',
      publicKeyBase64: `key-${name}`,
      fingerprintSha256: `SHA256:${name}`,
    });
    const snippet = createSnippet(database, { label: `${name}-snippet`, command: 'uptime' });
    const forward = createForward(database, {
      hostId: createdHost.id,
      direction: 'local',
      bindPort: 8080,
      destinationHost: 'localhost',
      destinationPort: 80,
    });
    return { key: createdKey, host: createdHost, snippet, forward };
  };

  it('never lists, reads, updates or deletes another account key', () => {
    const [a, b] = createSshTestDatabases(['user-a', 'user-b']);
    const keyA = accountData(a, 'alice').key;
    const keyB = keyOn(b, 'bob');

    expect(listKeys(a).map(row => row.id)).toEqual([keyA.id]);
    expect(listKeys(b).map(row => row.id)).toEqual([keyB.id]);
    expect(getKey(a, keyB.id)).toBeNull();
    expect(updateKey(a, keyB.id, { label: 'stolen' })).toBeNull();
    expect(getKey(b, keyB.id)?.label).toBe('bob');
    deleteKey(a, keyB.id);
    expect(getKey(b, keyB.id)).not.toBeNull();
  });

  it('keeps hosts, known hosts, snippets and forwards scoped to their account', () => {
    const [a, b] = createSshTestDatabases(['user-a', 'user-b']);
    const alice = accountData(a, 'alice');
    const bob = accountData(b, 'bob');

    expect(listHosts(a).map(row => row.id)).toEqual([alice.host.id]);
    expect(getHost(a, bob.host.id)).toBeNull();
    expect(updateHost(a, bob.host.id, { label: 'stolen' })).toBeNull();
    deleteHost(a, bob.host.id);
    expect(getHost(b, bob.host.id)).not.toBeNull();

    expect(listKnownHosts(a).map(row => row.hostPattern)).toEqual(['alice.example.com']);
    expect(findKnownHost(a, 'bob.example.com', 'ssh-ed25519')).toBeNull();
    const bobKnown = findKnownHost(b, 'bob.example.com', 'ssh-ed25519');
    if (bobKnown === null) {
      throw new Error('missing bob known host');
    }
    removeKnownHost(a, bobKnown.id);
    expect(findKnownHost(b, 'bob.example.com', 'ssh-ed25519')).not.toBeNull();

    expect(listSnippets(a).map(row => row.id)).toEqual([alice.snippet.id]);
    expect(getSnippet(a, bob.snippet.id)).toBeNull();
    deleteSnippet(a, bob.snippet.id);
    expect(getSnippet(b, bob.snippet.id)).not.toBeNull();

    expect(listForwards(a).map(row => row.id)).toEqual([alice.forward.id]);
    expect(getForward(a, bob.forward.id)).toBeNull();
    deleteForward(a, bob.forward.id);
    expect(getForward(b, bob.forward.id)).not.toBeNull();
  });

  it('allows the same known host pattern and bind port in distinct accounts', () => {
    const [a, b] = createSshTestDatabases(['user-a', 'user-b']);
    const hostA = createHost(a, hostInput('shared'));
    const hostB = createHost(b, hostInput('shared'));
    const hostKey = {
      hostPattern: 'shared.example.com',
      keyAlgorithm: 'ssh-ed25519',
      publicKeyBase64: 'shared-key',
      fingerprintSha256: 'SHA256:shared',
    };
    trustHostKey(a, hostKey);
    expect(() => trustHostKey(b, hostKey)).not.toThrow();
    expect(findKnownHost(a, hostKey.hostPattern, hostKey.keyAlgorithm)?.fingerprintSha256).toBe(
      hostKey.fingerprintSha256
    );
    const forward = (hostId: string) => ({
      hostId,
      direction: 'local' as const,
      bindHost: '127.0.0.1',
      bindPort: 8080,
      destinationHost: 'localhost',
      destinationPort: 80,
      autoStart: false,
      label: null,
    });
    createForward(a, forward(hostA.id));
    expect(() => createForward(b, forward(hostB.id))).not.toThrow();
  });

  it('rejects cross-account key, jump host and host references', () => {
    const [a, b] = createSshTestDatabases(['user-a', 'user-b']);
    const alice = accountData(a, 'alice');
    const bob = accountData(b, 'bob');

    expect(() =>
      createHost(a, hostInput('bad-key', { keyId: bob.key.id, authMethod: 'key' }))
    ).toThrow();
    expect(() => createHost(a, hostInput('bad-jump', { jumpHostId: bob.host.id }))).toThrow();
    expect(() => updateHost(a, alice.host.id, { keyId: bob.key.id })).toThrow();
    expect(() => updateHost(a, alice.host.id, { jumpHostId: bob.host.id })).toThrow();
    expect(() => createSnippet(a, { label: 'bad', command: 'ls', hostId: bob.host.id })).toThrow();
    expect(() =>
      createForward(a, {
        hostId: bob.host.id,
        direction: 'local',
        bindPort: 9000,
        destinationHost: 'localhost',
        destinationPort: 80,
      })
    ).toThrow();
    expect(getHost(a, alice.host.id)?.keyId).toBe(alice.key.id);
    expect(getHost(a, alice.host.id)?.jumpHostId).toBeNull();
  });

  it('scopes backup export, merge and config import to the account', () => {
    const [a, b] = createSshTestDatabases(['user-a', 'user-b']);
    const alice = accountData(a, 'alice');
    accountData(b, 'bob');
    const plan = planSshConfigImport('Host imported\n  User igor\n  HostName imported.test\n', []);
    importSshConfig(a, plan);

    const exported = readSshBackup(a);
    expect(exported.keys.map(row => row.label)).toEqual(['alice']);
    expect(exported.hosts.map(row => row.label).sort()).toEqual(['alice', 'imported']);
    expect(exported.knownHosts.map(row => row.hostPattern)).toEqual(['alice.example.com']);
    expect(exported.snippets.map(row => row.label)).toEqual(['alice-snippet']);
    expect(exported.forwards.map(row => row.hostId)).toEqual([alice.host.id]);

    mergeSshBackup(b, exported);
    expect(
      listKeys(b)
        .map(row => row.label)
        .sort()
    ).toEqual(['alice', 'bob']);
    expect(listKeys(a).map(row => row.label)).toEqual(['alice']);
    expect(listHosts(b).some(row => row.label === 'alice')).toBe(true);
  });

  it('wipes one account and legacy rows on sign-out, or every row without an account', async () => {
    const backend = createSshTestBackend();
    kvState.client = backend.client;
    const a = backend.dbFor('user-a');
    const b = backend.dbFor('user-b');
    accountData(a, 'alice');
    accountData(b, 'bob');
    insertLegacyKey(a, 'legacy-key', 'legacy');

    await clearSshStoredData('user-a');
    expect(listKeys(a)).toEqual([]);
    expect(listHosts(a)).toEqual([]);
    expect(listKnownHosts(a)).toEqual([]);
    expect(listSnippets(a)).toEqual([]);
    expect(listForwards(a)).toEqual([]);
    expect(a.getAllSync('select id from ssh_keys where user_id = ?', [''])).toEqual([]);
    expect(listKeys(b).map(row => row.label)).toEqual(['bob']);
    expect(listHosts(b)).toHaveLength(1);

    await clearSshStoredData(null);
    expect(listKeys(b)).toEqual([]);
    expect(listHosts(b)).toEqual([]);
  });

  it('claims legacy rows for a restored account and clears them signed out', async () => {
    const backend = createSshTestBackend();
    kvState.client = backend.client;
    const a = backend.dbFor('user-a');
    const b = backend.dbFor('user-b');
    insertLegacyKey(a, 'legacy-key', 'legacy');

    await claimLegacySshData('user-a');
    expect(listKeys(a).map(row => row.label)).toEqual(['legacy']);
    expect(listKeys(b)).toEqual([]);

    insertLegacyKey(b, 'legacy-key-2', 'legacy2');
    await clearLegacySshData();
    expect(listKeys(a).map(row => row.label)).toEqual(['legacy']);
    expect(listKeys(b)).toEqual([]);
  });

  it('fails closed when signed out and binds a handle to the active account', async () => {
    const backend = createSshTestBackend();
    kvState.client = backend.client;
    setActiveSshAccountUserId(null);
    await expect(sshDatabase()).rejects.toThrow();
    await expect(sshDatabase('user-a')).rejects.toThrow();

    setActiveSshAccountUserId('user-a');
    const handle = await sshDatabase();
    expect(handle.userId).toBe('user-a');
    await expect(sshDatabase('user-b')).rejects.toThrow();
  });
});

function insertLegacyKey(database: SshDatabase, id: string, label: string): void {
  database.runSync(
    `insert into ssh_keys (id, user_id, label, algorithm, source, private_key_openssh,
       public_key_openssh, fingerprint_sha256, created_at)
     values (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [id, '', label, 'ed25519', 'generated', 'private', 'public', `SHA256:${label}`, 0]
  );
}

describe('ssh account-scope migration', () => {
  it('adds user_id to every ssh table and scopes known-host uniqueness per account', () => {
    const bundle = z
      .object({
        journal: z.object({
          entries: z.array(z.object({ idx: z.number().int(), tag: z.string() })),
        }),
        migrations: z.record(z.string(), z.string()),
      })
      .parse(migrations);
    const database = new DatabaseSync(':memory:');
    for (const entry of bundle.journal.entries.filter(item => item.idx < 6)) {
      const sql = bundle.migrations[`m${String(entry.idx).padStart(4, '0')}`];
      if (!sql) {
        throw new Error(`Missing migration: ${entry.tag}`);
      }
      for (const statement of sql.split('--> statement-breakpoint')) {
        if (statement.trim().length > 0) {
          database.exec(statement);
        }
      }
    }
    database.exec(`
      insert into ssh_keys (id, label, algorithm, source, private_key_openssh, public_key_openssh, fingerprint_sha256, created_at)
      values ('key-1', 'legacy', 'ed25519', 'generated', 'private', 'public', 'SHA256:key', 0);
      insert into ssh_hosts (id, label, hostname, username, auth_method, created_at, updated_at)
      values ('host-1', 'legacy', 'legacy.test', 'user', 'password', 0, 0);
      insert into ssh_known_hosts (id, host_pattern, key_algorithm, public_key_base64, fingerprint_sha256, added_at)
      values ('known-1', 'legacy.test', 'ssh-ed25519', 'key', 'SHA256:known', 0);
      insert into ssh_snippets (id, label, command, created_at, updated_at)
      values ('snippet-1', 'legacy', 'uptime', 0, 0);
      insert into ssh_forwards (id, host_id, direction, bind_port, destination_host, destination_port)
      values ('forward-1', 'host-1', 'local', 8080, 'localhost', 80);
    `);

    const migration = bundle.migrations.m0006;
    for (const statement of (migration ?? '').split('--> statement-breakpoint')) {
      if (statement.trim().length > 0) {
        database.exec(statement);
      }
    }

    for (const table of [
      'ssh_keys',
      'ssh_hosts',
      'ssh_known_hosts',
      'ssh_snippets',
      'ssh_forwards',
    ]) {
      expect(database.prepare(`select distinct user_id from ${table}`).all()).toEqual([
        { user_id: '' },
      ]);
    }
    expect(
      database
        .prepare(
          "select name from sqlite_master where type = 'index' and name = 'ssh_known_hosts_host_key'"
        )
        .all()
    ).toEqual([{ name: 'ssh_known_hosts_host_key' }]);
    database.exec(`
      update ssh_known_hosts set user_id = 'user-a';
      insert into ssh_known_hosts (id, user_id, host_pattern, key_algorithm, public_key_base64, fingerprint_sha256, added_at)
      values ('known-2', 'user-b', 'legacy.test', 'ssh-ed25519', 'key', 'SHA256:known-b', 0);
    `);
    expect(database.prepare('select count(*) as count from ssh_known_hosts').get()).toEqual({
      count: 2,
    });
  });
});
