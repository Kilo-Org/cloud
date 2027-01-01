import { z } from 'zod';

import { sshKnownHosts } from '@/lib/persist/schema';

import {
  readRow,
  readRows,
  requireAccountId,
  type SshDatabase,
  sshRowSchema,
  sshSelectColumns,
} from './database';
import { newId } from './id';

const COLUMNS = sshSelectColumns(sshKnownHosts);

const knownHostRowSchema = sshRowSchema(sshKnownHosts);

export type SshKnownHost = z.infer<typeof knownHostRowSchema>;

export const hostKeySchema = z.object({
  hostPattern: z.string().min(1),
  keyAlgorithm: z.string().min(1),
  publicKeyBase64: z.string().min(1),
  fingerprintSha256: z.string().min(1),
});

export type TrustedHostKey = z.input<typeof hostKeySchema>;

export function listKnownHosts(db: SshDatabase): SshKnownHost[] {
  const accountId = requireAccountId(db);
  return readRows({
    db,
    source: `select ${COLUMNS} from ssh_known_hosts
      where account_id = ? order by host_pattern, key_algorithm`,
    params: [accountId],
    schema: knownHostRowSchema,
  });
}

function getKnownHost(db: SshDatabase, id: string): SshKnownHost | null {
  const accountId = requireAccountId(db);
  return readRow({
    db,
    source: `select ${COLUMNS} from ssh_known_hosts where id = ? and account_id = ?`,
    params: [id, accountId],
    schema: knownHostRowSchema,
  });
}

export function findKnownHosts(db: SshDatabase, hostPattern: string): SshKnownHost[] {
  const accountId = requireAccountId(db);
  return readRows({
    db,
    source: `select ${COLUMNS} from ssh_known_hosts
      where account_id = ? and lower(host_pattern) = lower(?)
      order by key_algorithm, host_pattern, fingerprint_sha256, id`,
    params: [accountId, hostPattern],
    schema: knownHostRowSchema,
  });
}

export function trustHostKey(
  db: SshDatabase,
  input: TrustedHostKey,
  at: number = Date.now()
): SshKnownHost {
  const accountId = requireAccountId(db);
  const key = hostKeySchema.parse(input);
  const id = newId();
  db.runSync(
    `insert into ssh_known_hosts (id, account_id, host_pattern, key_algorithm, public_key_base64,
       fingerprint_sha256, added_at)
     values (?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      accountId,
      key.hostPattern,
      key.keyAlgorithm,
      key.publicKeyBase64,
      key.fingerprintSha256,
      at,
    ]
  );
  const trusted = getKnownHost(db, id);
  if (!trusted) {
    throw new Error(`ssh_known_hosts: row ${id} is missing after its own insert`);
  }
  return trusted;
}

export function removeKnownHost(db: SshDatabase, id: string): void {
  const accountId = requireAccountId(db);
  db.runSync('delete from ssh_known_hosts where id = ? and account_id = ?', [id, accountId]);
}
