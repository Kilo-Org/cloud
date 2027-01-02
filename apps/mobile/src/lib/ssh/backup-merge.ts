import {
  InvalidSshExportError,
  readSshBackup,
  type SshBackup,
  type SshBackupCollection,
} from './backup-payload';
import {
  FORWARD_COLUMNS,
  HOST_COLUMNS,
  hostIdentity,
  insertRows,
  KEY_COLUMNS,
  KNOWN_HOST_COLUMNS,
  prepareBackupKeyAndHostRows,
  requiredId,
  SNIPPET_COLUMNS,
} from './config-import-write';
import { requireAccountId, type SqlValue, type SshDatabase } from './database';
import { forwardInputSchema, SshForwardConflictError } from './forwards';
import { newId } from './id';
import { jumpChainsEnd } from './import-limits';
import { hostPattern } from './known-host-pattern';
import { hostKeySchema } from './known-hosts';
import { snippetInputSchema } from './snippets';

type SshBackupConflict = { collection: SshBackupCollection; label: string };
export type SshBackupPlan = {
  incoming: SshBackup;
  additions: SshBackup;
  conflicts: SshBackupConflict[];
};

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
    knownHosts: [],
    snippets: [],
    forwards: [],
  };
  const addedHostIds = new Set(additions.hosts.map(host => host.id));
  const addedHostPatterns = new Set(
    additions.hosts.map(host => hostPattern(host.hostname, host.port).toLowerCase())
  );
  const existingHostPatterns = new Set(
    existing.hosts.map(host => hostPattern(host.hostname, host.port).toLowerCase())
  );
  const existingKnownHostPatterns = new Set(
    existing.knownHosts.map(row => row.hostPattern.toLowerCase())
  );
  const rejectedKnownHostPatterns = new Set<string>();
  const rejectKnownHost = (row: SshBackup['knownHosts'][number]) => {
    const pattern = row.hostPattern.toLowerCase();
    if (rejectedKnownHostPatterns.has(pattern)) {
      return;
    }
    rejectedKnownHostPatterns.add(pattern);
    conflicts.push({ collection: 'knownHosts', label: row.hostPattern });
  };
  const forwardLabel = (row: SshBackup['forwards'][number]) =>
    row.label ?? `${row.bindHost}:${row.bindPort}`;
  additions.knownHosts = unique({
    collection: 'knownHosts',
    rows: incoming.knownHosts.filter(row => {
      const pattern = row.hostPattern.toLowerCase();
      if (
        !addedHostPatterns.has(pattern) ||
        existingHostPatterns.has(pattern) ||
        existingKnownHostPatterns.has(pattern)
      ) {
        rejectKnownHost(row);
        return false;
      }
      return true;
    }),
    known: existing.knownHosts,
    identity: row => JSON.stringify([row.hostPattern.toLowerCase(), row.keyAlgorithm]),
    label: row => row.hostPattern,
  });
  additions.snippets = unique({
    collection: 'snippets',
    rows: incoming.snippets.filter(row => {
      if (row.hostId !== null && !addedHostIds.has(row.hostId)) {
        conflicts.push({ collection: 'snippets', label: row.label });
        return false;
      }
      return true;
    }),
    known: existing.snippets,
    identity: row => JSON.stringify([scope(row.hostId), row.label]),
    label: row => row.label,
    existingIdentity: row => JSON.stringify([scope(row.hostId, existingIdentities), row.label]),
  });
  additions.forwards = unique({
    collection: 'forwards',
    rows: incoming.forwards.filter(row => {
      if (!addedHostIds.has(row.hostId)) {
        conflicts.push({ collection: 'forwards', label: forwardLabel(row) });
        return false;
      }
      return true;
    }),
    known: existing.forwards,
    identity: row => JSON.stringify([scope(row.hostId), row.direction, row.bindHost, row.bindPort]),
    label: forwardLabel,
    existingIdentity: row =>
      JSON.stringify([
        scope(row.hostId, existingIdentities),
        row.direction,
        row.bindHost,
        row.bindPort,
      ]),
  });
  const incomingById = new Map(incoming.hosts.map(host => [host.id, host]));
  // The chain runs through identities, because two rows with one identity become
  // one stored host. A host already on this device is named by its id, and its own
  // jumps count toward the depth.
  const keptIds = new Map(existing.hosts.map(host => [hostIdentity(host), host.id]));
  const jumps = new Map(existing.hosts.map(host => [host.id, host.jumpHostId]));
  const added = additions.hosts.map(host => hostIdentity(host));
  for (const host of additions.hosts) {
    if (host.jumpHostId === null) {
      jumps.set(hostIdentity(host), null);
    } else {
      const next = incomingById.get(host.jumpHostId);
      if (next === undefined) {
        throw new InvalidSshExportError();
      }
      const nextIdentity = hostIdentity(next);
      jumps.set(hostIdentity(host), keptIds.get(nextIdentity) ?? nextIdentity);
    }
  }
  if (!jumpChainsEnd(jumps, added)) {
    throw new InvalidSshExportError();
  }
  return { incoming, additions, conflicts };
}

export function mergeSshBackup(
  db: SshDatabase,
  incoming: SshBackup,
  approved?: SshBackup
): SshBackupPlan {
  const accountId = requireAccountId(db);
  const existing = readSshBackup(db);
  const plan = planSshBackupMerge(incoming, existing);
  if (approved !== undefined) {
    const filter = <T extends { id: string }>(rows: T[], approvedRows: T[]): T[] => {
      const approvedIds = new Set(approvedRows.map(row => row.id));
      return rows.filter(row => approvedIds.has(row.id));
    };
    plan.additions = {
      ...plan.additions,
      keys: filter(plan.additions.keys, approved.keys),
      hosts: filter(plan.additions.hosts, approved.hosts),
      knownHosts: filter(plan.additions.knownHosts, approved.knownHosts),
      snippets: filter(plan.additions.snippets, approved.snippets),
      forwards: filter(plan.additions.forwards, approved.forwards),
    };
  }
  db.withTransactionSync(() => {
    const { keyRows, hostRows, createdHostIds } = prepareBackupKeyAndHostRows({
      accountId,
      incoming,
      additions: plan.additions,
      existing,
    });

    const knownHostRows: SqlValue[][] = plan.additions.knownHosts.map(host => {
      const parsed = hostKeySchema.parse({
        hostPattern: host.hostPattern,
        keyAlgorithm: host.keyAlgorithm,
        publicKeyBase64: host.publicKeyBase64,
        fingerprintSha256: host.fingerprintSha256,
      });
      return [
        newId(),
        accountId,
        parsed.hostPattern,
        parsed.keyAlgorithm,
        parsed.publicKeyBase64,
        parsed.fingerprintSha256,
        host.addedAt,
      ];
    });

    const snippetRows: SqlValue[][] = plan.additions.snippets.map(snippet => {
      const parsed = snippetInputSchema.parse({
        label: snippet.label,
        command: snippet.command,
        appendNewline: snippet.appendNewline,
        hostId: snippet.hostId === null ? null : requiredId(createdHostIds, snippet.hostId),
        sortOrder: snippet.sortOrder,
      });
      return [
        newId(),
        accountId,
        parsed.label,
        parsed.command,
        Number(parsed.appendNewline),
        parsed.hostId,
        parsed.sortOrder,
        snippet.createdAt,
        snippet.updatedAt,
      ];
    });

    const takenBindAddresses = new Set(
      existing.forwards.map(forward =>
        JSON.stringify([forward.hostId, forward.direction, forward.bindHost, forward.bindPort])
      )
    );
    const forwardRows: SqlValue[][] = plan.additions.forwards.map(forward => {
      const parsed = forwardInputSchema.parse({
        hostId: requiredId(createdHostIds, forward.hostId),
        direction: forward.direction,
        bindHost: forward.bindHost,
        bindPort: forward.bindPort,
        destinationHost: forward.destinationHost,
        destinationPort: forward.destinationPort,
        autoStart: forward.autoStart,
        label: forward.label,
      });
      const bindKey = JSON.stringify([
        parsed.hostId,
        parsed.direction,
        parsed.bindHost,
        parsed.bindPort,
      ]);
      if (takenBindAddresses.has(bindKey)) {
        throw new SshForwardConflictError(
          `ssh_forwards: ${parsed.bindHost}:${parsed.bindPort} is already forwarded`
        );
      }
      takenBindAddresses.add(bindKey);
      return [
        newId(),
        accountId,
        parsed.hostId,
        parsed.direction,
        parsed.bindHost,
        parsed.bindPort,
        parsed.destinationHost,
        parsed.destinationPort,
        Number(parsed.autoStart),
        parsed.label,
      ];
    });

    insertRows(db, { table: 'ssh_keys', columns: KEY_COLUMNS, rows: keyRows });
    insertRows(db, { table: 'ssh_hosts', columns: HOST_COLUMNS, rows: hostRows });
    insertRows(db, { table: 'ssh_known_hosts', columns: KNOWN_HOST_COLUMNS, rows: knownHostRows });
    insertRows(db, { table: 'ssh_snippets', columns: SNIPPET_COLUMNS, rows: snippetRows });
    try {
      insertRows(db, { table: 'ssh_forwards', columns: FORWARD_COLUMNS, rows: forwardRows });
    } catch (error) {
      if (error instanceof Error && error.message.includes('UNIQUE constraint failed')) {
        throw new SshForwardConflictError(error.message);
      }
      throw error;
    }
  });
  return plan;
}
