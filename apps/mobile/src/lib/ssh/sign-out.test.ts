import { beforeEach, describe, expect, it, vi } from 'vitest';

import { type SshDatabase } from './database';
import { createSshTestDatabase } from './database.test-helpers';
import { createForward, listForwards } from './forwards';
import { createHost, listHosts } from './hosts';
import { createKey, listKeys } from './keys';
import { listKnownHosts, trustHostKey } from './known-hosts';
import { adoptLegacySshRows, clearLegacySshRows, clearSshRowsForAccount } from './sign-out';
import { createSnippet, listSnippets } from './snippets';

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
vi.mock('@/lib/persist/encrypted-kv', () => ({ encryptedDatabase: vi.fn() }));

let db: SshDatabase = createSshTestDatabase('user-a');

beforeEach(() => {
  db = createSshTestDatabase('user-a');
});

function scoped(userId: string): SshDatabase {
  return { ...db, userId };
}

function populate(userId: string): void {
  const account = scoped(userId);
  const key = createKey(account, {
    label: `${userId}-key`,
    algorithm: 'ed25519',
    source: 'generated',
    privateKeyOpenssh: 'private',
    publicKeyOpenssh: 'public',
    fingerprintSha256: `SHA256:${userId}`,
  });
  const host = createHost(account, {
    label: `${userId}-host`,
    hostname: `${userId}.example.com`,
    username: 'user',
    authMethod: 'key',
    keyId: key.id,
  });
  trustHostKey(account, {
    hostPattern: `${userId}.example.com`,
    keyAlgorithm: 'ssh-ed25519',
    publicKeyBase64: 'AAAAC3NzaC1lZDI1NTE5',
    fingerprintSha256: `SHA256:${userId}-host`,
  });
  createSnippet(account, { label: `${userId}-snippet`, command: 'uptime', hostId: host.id });
  createForward(account, {
    hostId: host.id,
    direction: 'local',
    bindPort: 8080,
    destinationHost: 'localhost',
    destinationPort: 80,
  });
}

function insertLegacyRow(): void {
  db.runSync(
    `insert into ssh_keys (id, user_id, label, algorithm, source, private_key_openssh,
       public_key_openssh, fingerprint_sha256, passphrase, created_at)
     values ('legacy-key', null, 'legacy', 'ed25519', 'generated', 'private', 'public',
       'SHA256:legacy', null, 1)`,
    []
  );
  db.runSync(
    `insert into ssh_hosts (id, user_id, label, hostname, port, username, auth_method,
       key_id, jump_host_id, tmux_attach, sort_order, created_at, updated_at)
     values ('legacy-host', null, 'legacy', 'legacy.example.com', 22, 'user', 'key',
       'legacy-key', null, 0, 0, 1, 1)`,
    []
  );
  db.runSync(
    `insert into ssh_known_hosts (id, user_id, host_pattern, key_algorithm,
       public_key_base64, fingerprint_sha256, added_at)
     values ('legacy-known', null, 'legacy.example.com', 'ssh-ed25519', 'public',
       'SHA256:legacy-host', 1)`,
    []
  );
  db.runSync(
    `insert into ssh_snippets (id, user_id, label, command, append_newline, host_id,
       sort_order, created_at, updated_at)
     values ('legacy-snippet', null, 'legacy', 'uptime', 1, 'legacy-host', 0, 1, 1)`,
    []
  );
  db.runSync(
    `insert into ssh_forwards (id, user_id, host_id, direction, bind_host, bind_port,
       destination_host, destination_port, auto_start, label)
     values ('legacy-forward', null, 'legacy-host', 'local', '127.0.0.1', 8080,
       'localhost', 80, 0, null)`,
    []
  );
}

function counts(userId: string) {
  const account = scoped(userId);
  return {
    keys: listKeys(account).length,
    hosts: listHosts(account).length,
    knownHosts: listKnownHosts(account).length,
    snippets: listSnippets(account).length,
    forwards: listForwards(account).length,
  };
}

describe('SSH credential account-boundary clears', () => {
  it('removes the departing account and legacy rows while leaving another account intact', () => {
    populate('user-a');
    populate('user-b');
    insertLegacyRow();

    clearSshRowsForAccount(db, 'user-a');

    expect(counts('user-a')).toEqual({
      keys: 0,
      hosts: 0,
      knownHosts: 0,
      snippets: 0,
      forwards: 0,
    });
    expect(counts('user-b')).toEqual({
      keys: 1,
      hosts: 1,
      knownHosts: 1,
      snippets: 1,
      forwards: 1,
    });
    expect(db.getAllSync('select id from ssh_keys where user_id is null', [])).toEqual([]);
  });

  it('removes every SSH row when the departing account is unknown', () => {
    populate('user-a');
    populate('user-b');
    insertLegacyRow();

    clearSshRowsForAccount(db, null);

    expect(db.getAllSync('select id from ssh_keys', [])).toEqual([]);
    expect(db.getAllSync('select id from ssh_hosts', [])).toEqual([]);
    expect(db.getAllSync('select id from ssh_known_hosts', [])).toEqual([]);
    expect(db.getAllSync('select id from ssh_snippets', [])).toEqual([]);
    expect(db.getAllSync('select id from ssh_forwards', [])).toEqual([]);
  });

  it('clears only legacy rows on a signed-out launch and fresh sign-in', () => {
    populate('user-a');
    insertLegacyRow();

    clearLegacySshRows(db);

    expect(counts('user-a')).toEqual({
      keys: 1,
      hosts: 1,
      knownHosts: 1,
      snippets: 1,
      forwards: 1,
    });
    expect(db.getAllSync('select id from ssh_keys where user_id is null', [])).toEqual([]);
  });

  it('adopts legacy rows into the restored account atomically', () => {
    insertLegacyRow();
    populate('user-b');

    adoptLegacySshRows(db, 'user-a');

    expect(counts('user-a')).toEqual({
      keys: 1,
      hosts: 1,
      knownHosts: 1,
      snippets: 1,
      forwards: 1,
    });
    expect(counts('user-b')).toEqual({
      keys: 1,
      hosts: 1,
      knownHosts: 1,
      snippets: 1,
      forwards: 1,
    });
    expect(db.getAllSync('select id from ssh_keys where user_id is null', [])).toEqual([]);
  });

  it('rolls the whole account clear back when a delete fails', () => {
    populate('user-a');
    const failing: SshDatabase = {
      ...db,
      runSync: (sql, params) => {
        if (sql.startsWith('delete from ssh_keys')) {
          throw new Error('storage refused');
        }
        db.runSync(sql, params);
      },
    };

    expect(() => {
      clearSshRowsForAccount(failing, 'user-a');
    }).toThrow('storage refused');
    expect(counts('user-a')).toEqual({
      keys: 1,
      hosts: 1,
      knownHosts: 1,
      snippets: 1,
      forwards: 1,
    });
  });
});
