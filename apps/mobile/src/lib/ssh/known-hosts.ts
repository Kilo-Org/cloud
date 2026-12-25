import { z } from 'zod';

import { readRow, readRows, requireAccountId, type SshDatabase } from './database';
import { newId } from './id';

const COLUMNS = `
  id, host_pattern as hostPattern, key_algorithm as keyAlgorithm,
  public_key_base64 as publicKeyBase64, fingerprint_sha256 as fingerprintSha256,
  added_at as addedAt
`;

const knownHostRowSchema = z.object({
  id: z.string(),
  hostPattern: z.string(),
  keyAlgorithm: z.string(),
  publicKeyBase64: z.string(),
  fingerprintSha256: z.string(),
  addedAt: z.number(),
});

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
      where account_id = ? and host_pattern = ? order by key_algorithm`,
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
