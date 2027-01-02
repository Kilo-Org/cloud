/* eslint-disable max-lines -- account isolation, legacy-row and database-handle cases share one fixture. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { setSignOutActive } from '@/lib/auth/sign-out-state';
import { sshForwards, sshHosts, sshKeys } from '@/lib/persist/schema';

import {
  claimLegacySshRows,
  purgeLegacySshRows,
  type SqlValue,
  type SshDatabase,
  sshInsertColumns,
  sshRowSchema,
  sshSelectColumns,
  wipeSshRows,
} from './database';
import { createSshTestDatabase } from './database.test-helpers';
import {
  createForward,
  getForward,
  listForwards,
  type SshForwardInput,
  updateForward,
} from './forwards';
import { createHost, deleteHost, getHost, listHosts, type SshHostInput, updateHost } from './hosts';
import {
  createKey,
  deleteKey,
  getKey,
  listKeyMetadata,
  listKeys,
  type SshKeyInput,
  updateKey,
} from './keys';
import { findKnownHosts, listKnownHosts, removeKnownHost, trustHostKey } from './known-hosts';
import { createSnippet, getSnippet, listSnippets } from './snippets';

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

const storeBoundary = vi.hoisted(() => ({
  activeAccount: null as string | null,
  client: null as unknown,
  open: null as Promise<unknown> | null,
  openCalls: 0,
}));

vi.mock('@/lib/persist/encrypted-kv', () => ({
  encryptedDatabase: () => {
    storeBoundary.openCalls += 1;
    return storeBoundary.open ?? Promise.resolve(storeBoundary.client);
  },
}));

vi.mock('@/lib/auth/active-account-state', () => ({
  getActiveAccountUserId: () => storeBoundary.activeAccount,
}));

const { clearSshRowsForSignOut, sshDatabase } = await import('./store');

function encryptedClientFor(source: SshDatabase) {
  return {
    getAllSync: <T>(statement: string, ...params: SqlValue[]): T[] =>
      source.getAllSync<T>(statement, params),
    runSync: (statement: string, ...params: SqlValue[]): void => {
      source.runSync(statement, params);
    },
    withTransactionSync: (task: () => void) => {
      source.withTransactionSync(task);
    },
    isInTransactionSync: () => source.isInTransactionSync(),
  };
}

let db: SshDatabase = createSshTestDatabase();

beforeEach(() => {
  setSignOutActive(false);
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

function insertLegacyKey(target: SshDatabase, id: string, label: string): void {
  target.runSync(
    `insert into ssh_keys (
      id, account_id, label, algorithm, source, private_key_openssh, public_key_openssh,
      fingerprint_sha256, passphrase, created_at
    ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [id, '', label, 'ed25519', 'generated', 'private', `public-${id}`, `SHA256:${id}`, null, 1]
  );
}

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

  it('rejects control characters in the tmux session name on create and update', () => {
    expect(() => host('bad', { tmuxSessionName: 'work\u0003session' })).toThrow();
    const created = host('web', { tmuxSessionName: 'work' });

    expect(() => updateHost(db, created.id, { tmuxSessionName: 'work\u001Bsession' })).toThrow();
    expect(getHost(db, created.id)?.tmuxSessionName).toBe('work');
  });

  it('accepts printable tmux session names', () => {
    expect(host('a', { tmuxSessionName: "my 'work' café" }).tmuxSessionName).toBe("my 'work' café");
    expect(host('b', { tmuxSessionName: '' }).tmuxSessionName).toBe('');
    expect(host('c', { tmuxSessionName: null }).tmuxSessionName).toBeNull();
  });

  it('still reads a stored row whose tmux session name contains control characters', () => {
    db.runSync(
      `insert into ssh_hosts (
        id, account_id, label, hostname, port, username, auth_method, tmux_attach,
        tmux_session_name, sort_order, created_at, updated_at
      ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        'legacy',
        db.accountId,
        'legacy',
        'legacy.test',
        22,
        'igor',
        'password',
        1,
        'work\u0003session',
        0,
        1,
        1,
      ]
    );

    expect(getHost(db, 'legacy')?.tmuxSessionName).toBe('work\u0003session');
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

  it('lists account key metadata by label without reading private material', () => {
    const accountA = createSshTestDatabase('account-a');
    const accountB: SshDatabase = { ...accountA, accountId: 'account-b' };
    createKey(accountA, keyInput('zulu', { passphrase: 'secret' }));
    const alpha = createKey(accountA, keyInput('alpha', { passphrase: 'secret' }));
    createKey(accountB, keyInput('other'));

    const statements: { source: string; params: SqlValue[] }[] = [];
    const recorded: SshDatabase = {
      ...accountA,
      getAllSync: <T>(source: string, params: SqlValue[]): T[] => {
        statements.push({ source, params });
        return accountA.getAllSync<T>(source, params);
      },
    };

    const rows = listKeyMetadata(recorded);

    expect(rows.map(row => row.label)).toEqual(['alpha', 'zulu']);
    expect(rows[0]).toEqual({
      id: alpha.id,
      label: 'alpha',
      algorithm: 'ed25519',
      source: 'generated',
      publicKeyOpenssh: 'ssh-ed25519 AAAA alpha',
      fingerprintSha256: 'SHA256:alpha',
      createdAt: expect.any(Number),
    });
    expect(rows[0]).not.toHaveProperty('privateKeyOpenssh');
    expect(rows[0]).not.toHaveProperty('passphrase');
    expect(statements).toHaveLength(1);
    expect(statements[0]?.params).toEqual(['account-a']);
    expect(statements[0]?.source).not.toContain('private_key_openssh');
    expect(statements[0]?.source).not.toContain('passphrase');
  });
});

describe('known hosts', () => {
  const hostKey = {
    hostPattern: '[example.com]:2222',
    keyAlgorithm: 'ssh-ed25519',
    publicKeyBase64: 'AAAAC3NzaC1lZDI1NTE5',
    fingerprintSha256: 'SHA256:first',
  };

  it('finds trusted keys by pattern ordered by algorithm', () => {
    const rsa = trustHostKey(db, {
      ...hostKey,
      keyAlgorithm: 'ssh-rsa',
      publicKeyBase64: 'AAAAB3NzaC1yc2E',
      fingerprintSha256: 'SHA256:rsa',
    });
    const ed25519 = trustHostKey(db, hostKey);

    expect(findKnownHosts(db, hostKey.hostPattern)).toEqual([ed25519, rsa]);
    expect(findKnownHosts(db, 'example.com')).toEqual([]);
  });

  it('finds trusted keys regardless of pattern letter case and preserves stored text', () => {
    const trusted = trustHostKey(db, hostKey);

    expect(findKnownHosts(db, '[EXAMPLE.COM]:2222')).toEqual([trusted]);
    expect(findKnownHosts(db, '[Example.Com]:2222')).toEqual([trusted]);
    expect(trusted.hostPattern).toBe('[example.com]:2222');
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

  it('rejects a second key for the same pattern and algorithm differing only by case', () => {
    const trusted = trustHostKey(db, hostKey);

    expect(() =>
      trustHostKey(db, {
        ...hostKey,
        hostPattern: '[EXAMPLE.COM]:2222',
        fingerprintSha256: 'SHA256:second',
      })
    ).toThrow();
    expect(listKnownHosts(db)).toEqual([trusted]);
  });

  it('drops a legacy key that differs only by case from the claiming account pin', () => {
    const accountA = createSshTestDatabase('account-a');
    const claimed = trustHostKey(accountA, hostKey);
    accountA.runSync(
      `insert into ssh_known_hosts (id, account_id, host_pattern, key_algorithm,
         public_key_base64, fingerprint_sha256, added_at)
       values (?, ?, ?, ?, ?, ?, ?)`,
      [
        'legacy-known-host',
        '',
        '[EXAMPLE.COM]:2222',
        hostKey.keyAlgorithm,
        hostKey.publicKeyBase64,
        'SHA256:legacy',
        1,
      ]
    );

    claimLegacySshRows(accountA, 'account-a');

    expect(listKnownHosts(accountA)).toEqual([claimed]);
  });

  it('removes one entry', () => {
    const trusted = trustHostKey(db, hostKey);

    removeKnownHost(db, trusted.id);

    expect(listKnownHosts(db)).toEqual([]);
    expect(findKnownHosts(db, hostKey.hostPattern)).toEqual([]);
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

describe('schema-derived SSH metadata', () => {
  it('projects rows, validates column values, and orders inserts from the Drizzle schema', () => {
    expect(sshSelectColumns(sshForwards)).toBe(
      'id, host_id as hostId, direction, bind_host as bindHost, bind_port as bindPort, destination_host as destinationHost, destination_port as destinationPort, auto_start as autoStart, label'
    );
    expect(sshSelectColumns(sshKeys, ['privateKeyOpenssh', 'passphrase'])).not.toContain(
      'private_key_openssh'
    );
    expect(sshInsertColumns(sshForwards)).toEqual([
      'id',
      'account_id',
      'host_id',
      'direction',
      'bind_host',
      'bind_port',
      'destination_host',
      'destination_port',
      'auto_start',
      'label',
    ]);

    const hostSchema = sshRowSchema(sshHosts);
    const hostRow = {
      id: 'host',
      label: 'Host',
      hostname: 'example.test',
      port: 22,
      username: 'user',
      authMethod: 'key',
      password: null,
      keyId: null,
      jumpHostId: null,
      tmuxAttach: 1,
      tmuxSessionName: null,
      sortOrder: 0,
      createdAt: 1,
      updatedAt: 1,
      lastConnectedAt: null,
    };
    expect(hostSchema.parse(hostRow)).toMatchObject({ tmuxAttach: true });
    expect(() => hostSchema.parse({ ...hostRow, authMethod: 'invalid' })).toThrow();
  });

  it('reads fractional timestamps accepted by write paths', () => {
    const createdKey = createKey(db, keyInput('fractional'), 1_000.5);
    const createdHost = createHost(
      db,
      hostInput('fractional', { lastConnectedAt: 2_000.5 }),
      1_000.5
    );
    const trusted = trustHostKey(
      db,
      {
        hostPattern: 'fractional.example.com',
        keyAlgorithm: 'ed25519',
        publicKeyBase64: 'AAAA',
        fingerprintSha256: 'SHA256:fractional',
      },
      3_000.5
    );
    const snippet = createSnippet(db, { label: 'fractional', command: 'pwd' }, 4_000.5);

    expect(createdKey.createdAt).toBe(1_000.5);
    expect(listKeys(db)[0]?.createdAt).toBe(1_000.5);
    expect(listHosts(db)[0]).toMatchObject({
      id: createdHost.id,
      createdAt: 1_000.5,
      updatedAt: 1_000.5,
      lastConnectedAt: 2_000.5,
    });
    expect(listKnownHosts(db)[0]?.addedAt).toBe(trusted.addedAt);
    expect(trusted.addedAt).toBe(3_000.5);
    expect(listSnippets(db)[0]).toMatchObject({
      id: snippet.id,
      createdAt: 4_000.5,
      updatedAt: 4_000.5,
    });
  });
});

describe('account isolation', () => {
  it('keeps keys, hosts, known hosts, snippets and forwards isolated per account', () => {
    const accountA = createSshTestDatabase('account-a');
    const accountB: SshDatabase = { ...accountA, accountId: 'account-b' };
    const keyA = createKey(accountA, keyInput('laptop'));
    const hostA = createHost(accountA, hostInput('web', { keyId: keyA.id, authMethod: 'key' }));
    createSnippet(accountA, { label: 'deploy', command: 'make deploy', hostId: hostA.id });
    createForward(accountA, {
      hostId: hostA.id,
      direction: 'local',
      bindPort: 8080,
      destinationHost: 'localhost',
      destinationPort: 80,
    });
    const knownHost = {
      hostPattern: 'web.example.com',
      keyAlgorithm: 'ssh-ed25519',
      publicKeyBase64: 'AAAAC3NzaC1lZDI1NTE5',
      fingerprintSha256: 'SHA256:web',
    };
    trustHostKey(accountA, knownHost);

    expect(listKeys(accountB)).toEqual([]);
    expect(getKey(accountB, keyA.id)).toBeNull();
    expect(updateKey(accountB, keyA.id, { label: 'stolen' })).toBeNull();
    expect(listHosts(accountB)).toEqual([]);
    expect(getHost(accountB, hostA.id)).toBeNull();
    expect(updateHost(accountB, hostA.id, { label: 'stolen' })).toBeNull();
    expect(listKnownHosts(accountB)).toEqual([]);
    expect(findKnownHosts(accountB, knownHost.hostPattern)).toEqual([]);
    expect(listSnippets(accountB)).toEqual([]);
    expect(getSnippet(accountB, listSnippets(accountA)[0]?.id ?? '')).toBeNull();
    expect(listForwards(accountB)).toEqual([]);
    expect(getForward(accountB, listForwards(accountA)[0]?.id ?? '')).toBeNull();

    deleteKey(accountB, keyA.id);
    deleteHost(accountB, hostA.id);
    removeKnownHost(accountB, listKnownHosts(accountA)[0]?.id ?? '');
    expect(listKeys(accountA)).toHaveLength(1);
    expect(listHosts(accountA)).toHaveLength(1);
    expect(listKnownHosts(accountA)).toHaveLength(1);
    expect(listSnippets(accountA)).toHaveLength(1);
    expect(listForwards(accountA)).toHaveLength(1);

    // The same pinned host and algorithm can be trusted independently per account.
    expect(trustHostKey(accountB, knownHost).hostPattern).toBe(knownHost.hostPattern);

    // Another account cannot reference rows it does not own.
    expect(() => createHost(accountB, hostInput('other', { keyId: keyA.id }))).toThrow();
    expect(() => createHost(accountB, hostInput('other', { jumpHostId: hostA.id }))).toThrow();
    expect(() => updateHost(accountB, hostA.id, { keyId: keyA.id })).toThrow();
    expect(() =>
      createSnippet(accountB, { label: 'other', command: 'id', hostId: hostA.id })
    ).toThrow();
    const hostB = createHost(accountB, hostInput('own'));
    expect(() =>
      createForward(accountB, {
        hostId: hostA.id,
        direction: 'local',
        bindPort: 9090,
        destinationHost: 'localhost',
        destinationPort: 90,
      })
    ).toThrow();
    const forwardA = listForwards(accountA)[0];
    expect(() =>
      updateForward(accountB, forwardA?.id ?? '', {
        hostId: hostB.id,
        direction: 'local',
        bindPort: 9090,
        destinationHost: 'localhost',
        destinationPort: 90,
      })
    ).toThrow();
    expect(getForward(accountA, forwardA?.id ?? '')?.hostId).toBe(hostA.id);
  });

  it('fails closed for an empty or whitespace account id', () => {
    const blank = createSshTestDatabase('   ');
    const empty = createSshTestDatabase('');

    for (const emptyAccount of [blank, empty]) {
      expect(() => listKeys(emptyAccount)).toThrow();
      expect(() => listHosts(emptyAccount)).toThrow();
      expect(() => listKnownHosts(emptyAccount)).toThrow();
      expect(() => listSnippets(emptyAccount)).toThrow();
      expect(() => listForwards(emptyAccount)).toThrow();
      expect(() => createHost(emptyAccount, hostInput('blocked'))).toThrow();
    }
  });

  it('claims legacy rows for one account, wipes unclaimed legacy rows, purges them, and clears everything for an unknown account', () => {
    const accountA = createSshTestDatabase('account-a');
    const accountB: SshDatabase = { ...accountA, accountId: 'account-b' };
    const legacyCount = () =>
      accountA.getAllSync<{ count: number }>(
        "select count(*) as count from ssh_keys where account_id = ''",
        []
      )[0]?.count ?? 0;
    insertLegacyKey(accountA, 'legacy-claimed', 'legacy-claimed');
    createKey(accountB, keyInput('other'));

    claimLegacySshRows(accountA, 'account-a');

    expect(listKeys(accountA).map(row => row.id)).toEqual(['legacy-claimed']);
    expect(legacyCount()).toBe(0);
    expect(listKeys(accountB).map(row => row.label)).toEqual(['other']);

    // A's wipe deletes its own rows and any still-unclaimed legacy rows.
    insertLegacyKey(accountA, 'legacy-wiped', 'legacy-wiped');
    createKey(accountA, keyInput('a-own'));
    wipeSshRows(accountA, 'account-a');
    expect(legacyCount()).toBe(0);
    expect(listKeys(accountA)).toEqual([]);
    expect(listKeys(accountB).map(row => row.label)).toEqual(['other']);

    // Purging deletes legacy rows without touching either account's own rows.
    insertLegacyKey(accountA, 'legacy-purged', 'legacy-purged');
    createKey(accountA, keyInput('a-kept'));
    purgeLegacySshRows(accountA);
    expect(legacyCount()).toBe(0);
    expect(listKeys(accountA).map(row => row.label)).toEqual(['a-kept']);
    expect(listKeys(accountB).map(row => row.label)).toEqual(['other']);
    claimLegacySshRows(accountA, 'account-a');
    expect(listKeys(accountA).map(row => row.label)).toEqual(['a-kept']);

    // An unknown leaving account clears every row, including other accounts and legacy rows.
    insertLegacyKey(accountA, 'legacy-unknown', 'legacy-unknown');
    createKey(accountB, keyInput('b-wiped'));
    wipeSshRows(accountA, null);
    expect(legacyCount()).toBe(0);
    expect(listKeys(accountA)).toEqual([]);
    expect(listKeys(accountB)).toEqual([]);
  });

  it('claims, purges, and wipes legacy forwards', () => {
    const accountA = createSshTestDatabase('account-a');
    const legacyForwardCount = () =>
      accountA.getAllSync<{ count: number }>(
        "select count(*) as count from ssh_forwards where account_id = ''",
        []
      )[0]?.count ?? 0;
    const insertLegacyHost = (id: string) => {
      accountA.runSync(
        `insert into ssh_hosts (
          id, account_id, label, hostname, port, username, auth_method, tmux_attach,
          sort_order, created_at, updated_at
        ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [id, '', id, `${id}.example.com`, 22, 'igor', 'password', 0, 0, 1, 1]
      );
    };
    const insertLegacyForward = (id: string, bindPort: number) => {
      accountA.runSync(
        `insert into ssh_forwards (
          id, account_id, host_id, direction, bind_host, bind_port,
          destination_host, destination_port, auto_start, label
        ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [id, '', 'legacy-host', 'local', '127.0.0.1', bindPort, 'localhost', 80, 0, id]
      );
    };

    insertLegacyHost('legacy-host');
    insertLegacyForward('legacy-claimed', 20_001);
    claimLegacySshRows(accountA, 'account-a');
    expect(getHost(accountA, 'legacy-host')?.label).toBe('legacy-host');
    expect(listForwards(accountA).map(row => row.id)).toEqual(['legacy-claimed']);
    expect(legacyForwardCount()).toBe(0);

    insertLegacyForward('legacy-purged', 20_002);
    purgeLegacySshRows(accountA);
    expect(legacyForwardCount()).toBe(0);
    expect(listForwards(accountA).map(row => row.id)).toEqual(['legacy-claimed']);

    insertLegacyForward('legacy-wiped', 20_003);
    wipeSshRows(accountA, 'account-a');
    expect(legacyForwardCount()).toBe(0);
    expect(listForwards(accountA)).toEqual([]);
  });
});

describe('account-bound database handles', () => {
  it('fails closed when a deferred open crosses an account switch', async () => {
    const backing = createSshTestDatabase('ignored');
    const client = encryptedClientFor(backing);
    storeBoundary.activeAccount = 'account-a';
    storeBoundary.client = client;
    const deferred = Promise.withResolvers<unknown>();
    storeBoundary.open = deferred.promise;

    const opening = sshDatabase();
    storeBoundary.activeAccount = 'account-b';
    deferred.resolve(client);

    await expect(opening).rejects.toThrow('authenticated account changed');
    storeBoundary.open = null;
  });

  it('refuses an old account query once a different account is active', async () => {
    const backing = createSshTestDatabase('ignored');
    const client = encryptedClientFor(backing);
    storeBoundary.activeAccount = 'account-b';
    storeBoundary.client = client;
    storeBoundary.open = null;
    storeBoundary.openCalls = 0;

    await expect(sshDatabase('account-a')).rejects.toThrow('authenticated account changed');
    expect(storeBoundary.openCalls).toBe(0);
  });

  it('fails closed while an auth transition is in progress', async () => {
    const backing = createSshTestDatabase('ignored');
    storeBoundary.activeAccount = 'account-a';
    storeBoundary.client = encryptedClientFor(backing);
    storeBoundary.open = null;
    const handle = await sshDatabase();
    createKey(handle, keyInput('laptop'));

    setSignOutActive(true);
    try {
      expect(() => listKeys(handle)).toThrow('authenticated account changed');
      await expect(sshDatabase()).rejects.toThrow('ssh: no authenticated account is active');
    } finally {
      setSignOutActive(false);
    }
  });

  it('refuses a retained handle after sign-out and after an account switch', async () => {
    const backing = createSshTestDatabase('ignored');
    storeBoundary.activeAccount = 'account-a';
    storeBoundary.client = encryptedClientFor(backing);
    storeBoundary.open = null;
    const handleA = await sshDatabase();
    createKey(handleA, keyInput('laptop'));

    storeBoundary.activeAccount = null;
    expect(() => listKeys(handleA)).toThrow('authenticated account changed');
    expect(() => createKey(handleA, keyInput('after-sign-out'))).toThrow(
      'authenticated account changed'
    );
    await clearSshRowsForSignOut('account-a');
    expect(backing.getAllSync<{ id: string }>('select id from ssh_keys', [])).toEqual([]);

    storeBoundary.activeAccount = 'account-b';
    const handleB = await sshDatabase();
    createKey(handleB, keyInput('b-key'));
    expect(() => createKey(handleA, keyInput('stale'))).toThrow('authenticated account changed');
    expect(listKeys(handleB).map(row => row.label)).toEqual(['b-key']);
  });
});
