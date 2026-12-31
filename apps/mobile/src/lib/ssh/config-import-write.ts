import { type SshBackup } from './backup-payload';
import { type SqlValue, type SshDatabase } from './database';
import { forwardInputSchema, SshForwardConflictError } from './forwards';
import { hostInputSchema, type SshHost } from './hosts';
import { newId } from './id';
import { keyInputSchema } from './keys';
import { type SshConfigForwardDraft } from './ssh-config-forward';

export const HOST_COLUMNS = [
  'id',
  'account_id',
  'label',
  'hostname',
  'port',
  'username',
  'auth_method',
  'password',
  'key_id',
  'jump_host_id',
  'tmux_attach',
  'tmux_session_name',
  'sort_order',
  'created_at',
  'updated_at',
  'last_connected_at',
] as const;

export const FORWARD_COLUMNS = [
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
] as const;

export const KEY_COLUMNS = [
  'id',
  'account_id',
  'label',
  'algorithm',
  'source',
  'private_key_openssh',
  'public_key_openssh',
  'fingerprint_sha256',
  'passphrase',
  'created_at',
] as const;

export const KNOWN_HOST_COLUMNS = [
  'id',
  'account_id',
  'host_pattern',
  'key_algorithm',
  'public_key_base64',
  'fingerprint_sha256',
  'added_at',
] as const;

export const SNIPPET_COLUMNS = [
  'id',
  'account_id',
  'label',
  'command',
  'append_newline',
  'host_id',
  'sort_order',
  'created_at',
  'updated_at',
] as const;

/** SQLite binds at most 999 parameters per statement. */
const MAX_BOUND_PARAMETERS = 999;

export type BatchedInsert = Readonly<{
  table: 'ssh_keys' | 'ssh_hosts' | 'ssh_known_hosts' | 'ssh_snippets' | 'ssh_forwards';
  columns: readonly string[];
  rows: readonly (readonly SqlValue[])[];
}>;

/** Inserts rows in chunks that stay under SQLite's bound parameter limit. */
export function insertRows(db: SshDatabase, batch: BatchedInsert): void {
  const { table, columns, rows } = batch;
  const chunkSize = Math.max(1, Math.floor(MAX_BOUND_PARAMETERS / columns.length));
  const placeholders = `(${columns.map(() => '?').join(', ')})`;
  for (let offset = 0; offset < rows.length; offset += chunkSize) {
    const chunk = rows.slice(offset, offset + chunkSize);
    const values = chunk.map(() => placeholders).join(', ');
    const params: SqlValue[] = [];
    for (const row of chunk) {
      params.push(...row);
    }
    db.runSync(`insert into ${table} (${columns.join(', ')}) values ${values}`, params);
  }
}

export type ExistingJumpHost = Readonly<{ id: string; jumpHostId: string | null }>;

export type ParsedHost = Readonly<{
  label: string;
  hostname: string;
  port: number;
  username: string;
  authMethod: SshHost['authMethod'];
  password: string | null;
  keyId: string | null;
  tmuxAttach: boolean;
  tmuxSessionName: string | null;
  sortOrder: number;
  lastConnectedAt: number | null;
}>;

export type JumpNode = Readonly<{ id: string; index: number; jumpHostId: string | null }>;

function insertByIndex<T extends JumpNode>(ready: T[], node: T): void {
  let low = 0;
  let high = ready.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if ((ready[middle]?.index ?? 0) < node.index) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }
  ready.splice(low, 0, node);
}

/**
 * Orders jump targets before the hosts that name them, keeping the original
 * order among hosts whose jump targets are ready at the same time.
 */
export function jumpOrderOf<T extends JumpNode>(nodes: readonly T[]): T[] {
  const byId = new Map(nodes.map(node => [node.id, node]));
  const indegrees = new Map<string, number>();
  const dependents = new Map<string, T[]>();
  for (const node of nodes) {
    const parent = node.jumpHostId === null ? undefined : byId.get(node.jumpHostId);
    indegrees.set(node.id, parent === undefined ? 0 : 1);
    if (parent !== undefined) {
      const list = dependents.get(parent.id) ?? [];
      list.push(node);
      dependents.set(parent.id, list);
    }
  }
  const ready = nodes.filter(node => indegrees.get(node.id) === 0);
  const ordered: T[] = [];
  while (ready.length > 0) {
    const node = ready.shift();
    if (node === undefined) {
      break;
    }
    ordered.push(node);
    for (const dependent of dependents.get(node.id) ?? []) {
      const remaining = (indegrees.get(dependent.id) ?? 1) - 1;
      indegrees.set(dependent.id, remaining);
      if (remaining === 0) {
        insertByIndex(ready, dependent);
      }
    }
  }
  return ordered;
}

export const hostIdentity = (host: Pick<ParsedHost, 'label' | 'hostname' | 'port' | 'username'>) =>
  JSON.stringify([host.label, host.hostname, host.port, host.username]);

export function prepareBackupKeyAndHostRows({
  accountId,
  incoming,
  additions,
  existing,
}: {
  accountId: string;
  incoming: SshBackup;
  additions: SshBackup;
  existing: SshBackup;
}) {
  const keysByFingerprint = new Map(existing.keys.map(key => [key.fingerprintSha256, key.id]));
  const keyRows: SqlValue[][] = [];
  for (const key of additions.keys) {
    const parsed = keyInputSchema.parse({
      label: key.label,
      algorithm: key.algorithm,
      source: key.source,
      privateKeyOpenssh: key.privateKeyOpenssh,
      publicKeyOpenssh: key.publicKeyOpenssh,
      fingerprintSha256: key.fingerprintSha256,
      passphrase: key.passphrase,
    });
    const id = newId();
    keysByFingerprint.set(parsed.fingerprintSha256, id);
    keyRows.push([
      id,
      accountId,
      parsed.label,
      parsed.algorithm,
      parsed.source,
      parsed.privateKeyOpenssh,
      parsed.publicKeyOpenssh,
      parsed.fingerprintSha256,
      parsed.passphrase,
      key.createdAt,
    ]);
  }
  const keyIds = new Map(
    incoming.keys.map(key => [key.id, keysByFingerprint.get(key.fingerprintSha256)])
  );
  const hostsByIdentity = new Map(existing.hosts.map(host => [hostIdentity(host), host.id]));
  const createdHostIds = new Map<string, string>();
  const createdHosts: { host: SshBackup['hosts'][number]; id: string; index: number }[] = [];
  for (const host of additions.hosts) {
    const id = newId();
    hostsByIdentity.set(hostIdentity(host), id);
    createdHostIds.set(host.id, id);
    createdHosts.push({ host, id, index: createdHosts.length });
  }
  const hostIds = new Map(
    incoming.hosts.map(host => [host.id, hostsByIdentity.get(hostIdentity(host))])
  );
  const preparedHosts = createdHosts.map(({ host, id, index }) => {
    const parsed = hostInputSchema.parse({
      label: host.label,
      hostname: host.hostname,
      port: host.port,
      username: host.username,
      authMethod: host.authMethod,
      password: host.password,
      keyId: host.keyId === null ? null : requiredId(keyIds, host.keyId),
      jumpHostId: host.jumpHostId === null ? null : requiredId(hostIds, host.jumpHostId),
      tmuxAttach: host.tmuxAttach,
      tmuxSessionName: host.tmuxSessionName,
      sortOrder: host.sortOrder,
      lastConnectedAt: host.lastConnectedAt,
    });
    return {
      id,
      index,
      jumpHostId: parsed.jumpHostId,
      row: [
        id,
        accountId,
        parsed.label,
        parsed.hostname,
        parsed.port,
        parsed.username,
        parsed.authMethod,
        parsed.password,
        parsed.keyId,
        parsed.jumpHostId,
        Number(parsed.tmuxAttach),
        parsed.tmuxSessionName,
        parsed.sortOrder,
        host.createdAt,
        host.updatedAt,
        parsed.lastConnectedAt,
      ] satisfies SqlValue[],
    };
  });
  const insertionOrder = jumpOrderOf(preparedHosts);
  if (insertionOrder.length !== preparedHosts.length) {
    throw new Error('ssh backup: imported jump hosts form a cycle');
  }
  return { keyRows, hostRows: insertionOrder.map(host => host.row), createdHostIds };
}

export function requiredId(ids: ReadonlyMap<string, string | undefined>, id: string): string {
  const resolved = ids.get(id);
  if (resolved === undefined) {
    throw new Error('Missing backup reference');
  }
  return resolved;
}

export type PreparedForward = Readonly<{
  id: string;
  hostId: string;
  direction: SshConfigForwardDraft['direction'];
  bindHost: string;
  bindPort: number;
  destinationHost: string;
  destinationPort: number;
  autoStart: boolean;
  label: string | null;
}>;

export type ForwardHost = Readonly<{
  id: string;
  draft: Readonly<{ forwards: readonly SshConfigForwardDraft[] }>;
}>;

/** Validates every forward and refuses two that take the same bind address. */
export function prepareForwards(hosts: readonly ForwardHost[]): PreparedForward[] {
  const prepared: PreparedForward[] = [];
  const takenBindAddresses = new Set<string>();
  for (const host of hosts) {
    for (const draft of host.draft.forwards) {
      const forward = forwardInputSchema.parse({ hostId: host.id, ...draft });
      const bindKey = [forward.hostId, forward.direction, forward.bindHost, forward.bindPort].join(
        '\u0000'
      );
      if (takenBindAddresses.has(bindKey)) {
        throw new SshForwardConflictError(
          `ssh_forwards: ${forward.bindHost}:${forward.bindPort} is already forwarded`
        );
      }
      takenBindAddresses.add(bindKey);
      prepared.push({
        id: newId(),
        hostId: forward.hostId,
        direction: forward.direction,
        bindHost: forward.bindHost,
        bindPort: forward.bindPort,
        destinationHost: forward.destinationHost,
        destinationPort: forward.destinationPort,
        autoStart: forward.autoStart,
        label: forward.label,
      });
    }
  }
  return prepared;
}
