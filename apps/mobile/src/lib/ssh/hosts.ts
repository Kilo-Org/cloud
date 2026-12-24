import { z } from 'zod';

import { SSH_AUTH_METHODS } from '@/lib/persist/schema';

import {
  booleanColumn,
  booleanValue,
  portSchema,
  readRow,
  readRows,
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
  return readRows({
    db,
    source: `select ${COLUMNS} from ssh_hosts where account_user_id = ?
      order by sort_order, label`,
    params: [db.accountUserId],
    schema: hostRowSchema,
  });
}

/** A jump host that already jumps through the host being saved. */
export class SshJumpHostCycleError extends Error {
  override readonly name = 'SshJumpHostCycleError';
}

/** Refuses key and jump-host references that do not belong to this account. */
function assertStoredReferences(
  db: SshDatabase,
  references: { keyId?: string | null; jumpHostId?: string | null }
): void {
  if (
    references.keyId !== undefined &&
    references.keyId !== null &&
    getKey(db, references.keyId) === null
  ) {
    throw new Error(`ssh_hosts: key ${references.keyId} is not in this account`);
  }
  if (
    references.jumpHostId !== undefined &&
    references.jumpHostId !== null &&
    getHost(db, references.jumpHostId) === null
  ) {
    throw new Error(`ssh_hosts: jump host ${references.jumpHostId} is not in this account`);
  }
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
    seen.add(current);
    current = getHost(db, current)?.jumpHostId ?? null;
  }
}

export function getHost(db: SshDatabase, id: string): SshHost | null {
  return readRow({
    db,
    source: `select ${COLUMNS} from ssh_hosts where id = ? and account_user_id = ?`,
    params: [id, db.accountUserId],
    schema: hostRowSchema,
  });
}

export function createHost(db: SshDatabase, input: SshHostInput, at: number = Date.now()): SshHost {
  const host = hostInputSchema.parse(input);
  const id = newId();
  assertStoredReferences(db, { keyId: host.keyId, jumpHostId: host.jumpHostId });
  assertJumpHostAcyclic(db, id, host.jumpHostId);
  db.runSync(
    `insert into ssh_hosts (id, account_user_id, label, hostname, port, username, auth_method,
       password, key_id, jump_host_id, tmux_attach, tmux_session_name, sort_order,
       created_at, updated_at, last_connected_at)
     values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      db.accountUserId,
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
  assertStoredReferences(db, { keyId: host.keyId, jumpHostId: host.jumpHostId });
  if (host.jumpHostId !== undefined) {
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
  db.runSync('delete from ssh_hosts where id = ? and account_user_id = ?', [id, db.accountUserId]);
}
