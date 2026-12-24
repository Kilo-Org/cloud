import {
  InvalidSshExportError,
  readSshBackup,
  type SshBackup,
  type SshBackupCollection,
} from './backup-payload';
import { requireSshUserId, type SshDatabase } from './database';
import { createForward } from './forwards';
import { createHost, updateHost } from './hosts';
import { createKey } from './keys';
import { trustHostKey } from './known-hosts';
import { createSnippet } from './snippets';

type SshBackupConflict = { collection: SshBackupCollection; label: string };
export type SshBackupPlan = {
  incoming: SshBackup;
  additions: SshBackup;
  conflicts: SshBackupConflict[];
};

type HostIdentityFields = Pick<
  SshBackup['hosts'][number],
  'label' | 'hostname' | 'port' | 'username'
>;

function hostIdentity(host: HostIdentityFields): string {
  return JSON.stringify([host.label, host.hostname, host.port, host.username]);
}

export function planSshBackupMerge(incoming: SshBackup, existing: SshBackup): SshBackupPlan {
  const conflicts: SshBackupConflict[] = [];
  function unique<T>({
    collection,
    rows,
    known,
    identity,
    label,
    existingIdentity = identity,
  }: {
    collection: SshBackupCollection;
    rows: T[];
    known: T[];
    identity: (row: T) => string;
    label: (row: T) => string;
    existingIdentity?: (row: T) => string;
  }): T[] {
    const seen = new Set(known.map(row => existingIdentity(row)));
    return rows.filter(row => {
      const key = identity(row);
      if (seen.has(key)) {
        conflicts.push({ collection, label: label(row) });
        return false;
      }
      seen.add(key);
      return true;
    });
  }
  const identities = new Map(incoming.hosts.map(host => [host.id, hostIdentity(host)]));
  const existingIdentities = new Map(existing.hosts.map(host => [host.id, hostIdentity(host)]));
  const scope = (id: string | null, source = identities) => (id === null ? null : source.get(id));
  const additions: SshBackup = {
    format: 'kilo-ssh',
    version: 1,
    keys: unique({
      collection: 'keys',
      rows: incoming.keys,
      known: existing.keys,
      identity: row => row.fingerprintSha256,
      label: row => row.label,
    }),
    hosts: unique({
      collection: 'hosts',
      rows: incoming.hosts,
      known: existing.hosts,
      identity: hostIdentity,
      label: row => row.label,
    }),
    knownHosts: unique({
      collection: 'knownHosts',
      rows: incoming.knownHosts,
      known: existing.knownHosts,
      identity: row => JSON.stringify([row.hostPattern, row.keyAlgorithm]),
      label: row => row.hostPattern,
    }),
    snippets: unique({
      collection: 'snippets',
      rows: incoming.snippets,
      known: existing.snippets,
      identity: row => JSON.stringify([scope(row.hostId), row.label]),
      label: row => row.label,
      existingIdentity: row => JSON.stringify([scope(row.hostId, existingIdentities), row.label]),
    }),
    forwards: unique({
      collection: 'forwards',
      rows: incoming.forwards,
      known: existing.forwards,
      identity: row =>
        JSON.stringify([scope(row.hostId), row.direction, row.bindHost, row.bindPort]),
      label: row => row.label ?? `${row.bindHost}:${row.bindPort}`,
      existingIdentity: row =>
        JSON.stringify([
          scope(row.hostId, existingIdentities),
          row.direction,
          row.bindHost,
          row.bindPort,
        ]),
    }),
  };
  const incomingById = new Map(incoming.hosts.map(host => [host.id, host]));
  const addedByIdentity = new Map(additions.hosts.map(host => [hostIdentity(host), host]));
  const keptIdentities = new Set(existing.hosts.map(host => hostIdentity(host)));
  for (const host of additions.hosts) {
    const seen = new Set([hostIdentity(host)]);
    let current = host;
    while (current.jumpHostId !== null) {
      const next = incomingById.get(current.jumpHostId);
      if (next === undefined) {
        throw new InvalidSshExportError();
      }
      const nextIdentity = hostIdentity(next);
      if (keptIdentities.has(nextIdentity)) {
        break;
      }
      if (seen.has(nextIdentity)) {
        throw new InvalidSshExportError();
      }
      seen.add(nextIdentity);
      const added = addedByIdentity.get(nextIdentity);
      if (added === undefined) {
        throw new InvalidSshExportError();
      }
      current = added;
    }
  }
  return { incoming, additions, conflicts };
}

export function mergeSshBackup(db: SshDatabase, incoming: SshBackup): SshBackupPlan {
  const userId = requireSshUserId(db);
  const existing = readSshBackup(db);
  const plan = planSshBackupMerge(incoming, existing);
  db.withTransactionSync(() => {
    const keysByFingerprint = new Map(existing.keys.map(key => [key.fingerprintSha256, key.id]));
    for (const key of plan.additions.keys) {
      keysByFingerprint.set(key.fingerprintSha256, createKey(db, key, key.createdAt).id);
    }
    const keyIds = new Map(
      incoming.keys.map(key => [key.id, keysByFingerprint.get(key.fingerprintSha256)])
    );
    const hostsByIdentity = new Map(existing.hosts.map(host => [hostIdentity(host), host.id]));
    for (const host of plan.additions.hosts) {
      const created = createHost(
        db,
        {
          ...host,
          keyId: host.keyId === null ? null : requiredId(keyIds, host.keyId),
          jumpHostId: null,
        },
        host.createdAt
      );
      hostsByIdentity.set(hostIdentity(host), created.id);
    }
    const hostIds = new Map(
      incoming.hosts.map(host => [host.id, hostsByIdentity.get(hostIdentity(host))])
    );
    for (const host of plan.additions.hosts) {
      if (host.jumpHostId !== null) {
        updateHost(db, requiredId(hostIds, host.id), {
          jumpHostId: requiredId(hostIds, host.jumpHostId),
        });
      }
      db.runSync('update ssh_hosts set updated_at = ? where id = ? and user_id = ?', [
        host.updatedAt,
        requiredId(hostIds, host.id),
        userId,
      ]);
    }
    for (const host of plan.additions.knownHosts) {
      trustHostKey(db, host, host.addedAt);
    }
    for (const snippet of plan.additions.snippets) {
      const created = createSnippet(
        db,
        {
          ...snippet,
          hostId: snippet.hostId === null ? null : requiredId(hostIds, snippet.hostId),
        },
        snippet.createdAt
      );
      db.runSync('update ssh_snippets set updated_at = ? where id = ? and user_id = ?', [
        snippet.updatedAt,
        created.id,
        userId,
      ]);
    }
    for (const forward of plan.additions.forwards) {
      createForward(db, { ...forward, hostId: requiredId(hostIds, forward.hostId) });
    }
  });
  return plan;
}

function requiredId(ids: ReadonlyMap<string, string | undefined>, id: string): string {
  const resolved = ids.get(id);
  if (resolved === undefined) {
    throw new Error('Missing backup reference');
  }
  return resolved;
}
