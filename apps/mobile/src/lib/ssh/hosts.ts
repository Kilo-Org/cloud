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
import { hasControlChars } from './shell-quote';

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
  tmuxSessionName: z
    .string()
    .refine(value => !hasControlChars(value))
    .nullable(),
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

type JumpLink = Readonly<{ jumpHostId: string | null }>;

function readJumpLink(db: SshDatabase, accountId: string, id: string): JumpLink | null {
  const rows = db.getAllSync<JumpLink>(
    'select jump_host_id as jumpHostId from ssh_hosts where id = ? and account_id = ?',
    [id, accountId]
  );
  return rows[0] ?? null;
}

/**
 * Refuses a jump host that would close a loop. A connection follows the jump
 * chain, so it has to reach a host that jumps nowhere; a loop would ask for a
 * route through hosts that each wait on the next one.
 */
function assertJumpHostAcyclic(db: SshDatabase, id: string, jumpHostId: string | null): void {
  if (jumpHostId === null) {
    return;
  }
  const accountId = requireAccountId(db);
  const first = readJumpLink(db, accountId, jumpHostId);
  if (first === null) {
    throw new Error(`ssh_hosts: jump host ${jumpHostId} is not stored for this account`);
  }
  const seen = new Set<string>();
  let current: string | null = jumpHostId;
  let link: JumpLink | null = first;
  while (current !== null && !seen.has(current)) {
    if (current === id) {
      throw new SshJumpHostCycleError(`ssh_hosts: ${id} cannot jump through itself`);
    }
    seen.add(current);
    current = link?.jumpHostId ?? null;
    link = current === null ? null : readJumpLink(db, accountId, current);
  }
}

function assertKeyInAccount(db: SshDatabase, keyId: string | null): void {
  if (keyId === null) {
    return;
  }
  const accountId = requireAccountId(db);
  const present = db.getAllSync<{ id: string }>(
    'select id from ssh_keys where id = ? and account_id = ? limit 1',
    [keyId, accountId]
  );
  if (present.length === 0) {
    throw new Error(`ssh_hosts: key ${keyId} is not stored for this account`);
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
  return {
    id,
    label: host.label,
    hostname: host.hostname,
    port: host.port,
    username: host.username,
    authMethod: host.authMethod,
    password: host.password,
    keyId: host.keyId,
    jumpHostId: host.jumpHostId,
    tmuxAttach: host.tmuxAttach,
    tmuxSessionName: host.tmuxSessionName,
    sortOrder: host.sortOrder,
    createdAt: at,
    updatedAt: at,
    lastConnectedAt: host.lastConnectedAt,
  };
}

export function updateHost(db: SshDatabase, id: string, patch: SshHostPatch): SshHost | null {
  requireAccountId(db);
  const host = hostPatchSchema.parse(patch);
  if (host.keyId !== undefined) {
    assertKeyInAccount(db, host.keyId);
  }
  if (host.jumpHostId !== undefined) {
    assertJumpHostAcyclic(db, id, host.jumpHostId);
  }
  const existing = getHost(db, id);
  if (existing === null) {
    return null;
  }
  const updatedAt = Date.now();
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
      updated_at: updatedAt,
    },
  });
  const updated: SshHost = { ...existing, updatedAt };
  if (host.label !== undefined) {
    updated.label = host.label;
  }
  if (host.hostname !== undefined) {
    updated.hostname = host.hostname;
  }
  if (host.port !== undefined) {
    updated.port = host.port;
  }
  if (host.username !== undefined) {
    updated.username = host.username;
  }
  if (host.authMethod !== undefined) {
    updated.authMethod = host.authMethod;
  }
  if (host.password !== undefined) {
    updated.password = host.password;
  }
  if (host.keyId !== undefined) {
    updated.keyId = host.keyId;
  }
  if (host.jumpHostId !== undefined) {
    updated.jumpHostId = host.jumpHostId;
  }
  if (host.tmuxAttach !== undefined) {
    updated.tmuxAttach = host.tmuxAttach;
  }
  if (host.tmuxSessionName !== undefined) {
    updated.tmuxSessionName = host.tmuxSessionName;
  }
  if (host.sortOrder !== undefined) {
    updated.sortOrder = host.sortOrder;
  }
  if (host.lastConnectedAt !== undefined) {
    updated.lastConnectedAt = host.lastConnectedAt;
  }
  return updated;
}

export function deleteHost(db: SshDatabase, id: string): void {
  const accountId = requireAccountId(db);
  db.runSync('delete from ssh_hosts where id = ? and account_id = ?', [id, accountId]);
}
