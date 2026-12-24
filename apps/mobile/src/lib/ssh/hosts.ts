import { z } from 'zod';

import { SSH_AUTH_METHODS } from '@/lib/persist/schema';

import {
  booleanColumn,
  booleanValue,
  portSchema,
  readRow,
  readRows,
  requireAccountId,
  type SshDatabase,
  updateRow,
} from './database';
import { newId } from './id';
import { getKey } from './keys';

const COLUMNS = `
  id, label, hostname, port, username, auth_method as authMethod, password,
  key_id as keyId, jump_host_id as jumpHostId, tmux_attach as tmuxAttach,
  tmux_session_name as tmuxSessionName, sort_order as sortOrder,
  created_at as createdAt, updated_at as updatedAt,
  last_connected_at as lastConnectedAt
`;

const hostRowSchema = z.object({
  id: z.string(),
  label: z.string(),
  hostname: z.string(),
  port: z.number().int(),
  username: z.string(),
  authMethod: z.enum(SSH_AUTH_METHODS),
  password: z.string().nullable(),
  keyId: z.string().nullable(),
  jumpHostId: z.string().nullable(),
  tmuxAttach: booleanColumn,
  tmuxSessionName: z.string().nullable(),
  sortOrder: z.number().int(),
  createdAt: z.number(),
  updatedAt: z.number(),
  lastConnectedAt: z.number().nullable(),
});

export type SshHost = z.infer<typeof hostRowSchema>;

const hostFields = {
  label: z.string().min(1),
  hostname: z.string().min(1),
  username: z.string().min(1),
  authMethod: z.enum(SSH_AUTH_METHODS),
  password: z.string().nullable(),
  keyId: z.string().nullable(),
  jumpHostId: z.string().nullable(),
  tmuxAttach: z.boolean(),
  tmuxSessionName: z.string().nullable(),
  sortOrder: z.number().int(),
  lastConnectedAt: z.number().nullable(),
};

export const hostInputSchema = z.object({
  ...hostFields,
  port: portSchema.default(22),
  password: hostFields.password.default(null),
  keyId: hostFields.keyId.default(null),
  jumpHostId: hostFields.jumpHostId.default(null),
  tmuxAttach: hostFields.tmuxAttach.default(false),
  tmuxSessionName: hostFields.tmuxSessionName.default(null),
  sortOrder: hostFields.sortOrder.default(0),
  lastConnectedAt: hostFields.lastConnectedAt.default(null),
});

export type SshHostInput = z.input<typeof hostInputSchema>;

const hostPatchSchema = z
  .object({
    ...hostFields,
    port: portSchema,
  })
  .partial();

export type SshHostPatch = z.input<typeof hostPatchSchema>;

export function listHosts(db: SshDatabase): SshHost[] {
  const accountId = requireAccountId(db);
  return readRows({
    db,
    source: `select ${COLUMNS} from ssh_hosts where account_id = ? order by sort_order, label`,
    params: [accountId],
    schema: hostRowSchema,
  });
}

/** A jump host that already jumps through the host being saved. */
export class SshJumpHostCycleError extends Error {
  override readonly name = 'SshJumpHostCycleError';
}

/**
 * Refuses a jump host that would close a loop. A connection follows the jump
 * chain, so it has to reach a host that jumps nowhere; a loop would ask for a
 * route through hosts that each wait on the next one.
 */
function assertJumpHostAcyclic(db: SshDatabase, id: string, jumpHostId: string | null): void {
  const seen = new Set<string>();
  let current = jumpHostId;
  while (current !== null && !seen.has(current)) {
    if (current === id) {
      throw new SshJumpHostCycleError(`ssh_hosts: ${id} cannot jump through itself`);
    }
    const host = getHost(db, current);
    if (host === null) {
      throw new Error(`ssh_hosts: jump host ${current} is not in this account`);
    }
    seen.add(current);
    current = host.jumpHostId;
  }
}

function assertKeyInAccount(db: SshDatabase, keyId: string | null): void {
  if (keyId !== null && getKey(db, keyId) === null) {
    throw new Error(`ssh_hosts: key ${keyId} is not in this account`);
  }
}

function assertJumpHostInAccount(db: SshDatabase, jumpHostId: string | null): void {
  if (jumpHostId !== null && getHost(db, jumpHostId) === null) {
    throw new Error(`ssh_hosts: jump host ${jumpHostId} is not in this account`);
  }
}

export function getHost(db: SshDatabase, id: string): SshHost | null {
  const accountId = requireAccountId(db);
  return readRow({
    db,
    source: `select ${COLUMNS} from ssh_hosts where id = ? and account_id = ?`,
    params: [id, accountId],
    schema: hostRowSchema,
  });
}

export function createHost(db: SshDatabase, input: SshHostInput, at: number = Date.now()): SshHost {
  const accountId = requireAccountId(db);
  const host = hostInputSchema.parse(input);
  const id = newId();
  assertKeyInAccount(db, host.keyId);
  assertJumpHostInAccount(db, host.jumpHostId);
  assertJumpHostAcyclic(db, id, host.jumpHostId);
  db.runSync(
    `insert into ssh_hosts (id, account_id, label, hostname, port, username, auth_method, password,
       key_id, jump_host_id, tmux_attach, tmux_session_name, sort_order,
       created_at, updated_at, last_connected_at)
     values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      accountId,
      host.label,
      host.hostname,
      host.port,
      host.username,
      host.authMethod,
      host.password,
      host.keyId,
      host.jumpHostId,
      Number(host.tmuxAttach),
      host.tmuxSessionName,
      host.sortOrder,
      at,
      at,
      host.lastConnectedAt,
    ]
  );
  const created = getHost(db, id);
  if (!created) {
    throw new Error(`ssh_hosts: row ${id} is missing after its own insert`);
  }
  return created;
}

export function updateHost(db: SshDatabase, id: string, patch: SshHostPatch): SshHost | null {
  const host = hostPatchSchema.parse(patch);
  if (host.keyId !== undefined) {
    assertKeyInAccount(db, host.keyId);
  }
  if (host.jumpHostId !== undefined) {
    assertJumpHostInAccount(db, host.jumpHostId);
    assertJumpHostAcyclic(db, id, host.jumpHostId);
  }
  updateRow({
    db,
    table: 'ssh_hosts',
    id,
    updates: {
      label: host.label,
      hostname: host.hostname,
      port: host.port,
      username: host.username,
      auth_method: host.authMethod,
      password: host.password,
      key_id: host.keyId,
      jump_host_id: host.jumpHostId,
      tmux_attach: booleanValue(host.tmuxAttach),
      tmux_session_name: host.tmuxSessionName,
      sort_order: host.sortOrder,
      last_connected_at: host.lastConnectedAt,
      updated_at: Date.now(),
    },
  });
  return getHost(db, id);
}

export function deleteHost(db: SshDatabase, id: string): void {
  const accountId = requireAccountId(db);
  db.runSync('delete from ssh_hosts where id = ? and account_id = ?', [id, accountId]);
}
