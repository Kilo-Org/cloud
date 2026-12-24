import { z } from 'zod';

import { readRow, readRows, requireUserId, type SshDatabase } from './database';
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
  const userId = requireUserId(db);
  return readRows({
    db,
    source: `select ${COLUMNS} from ssh_known_hosts
      where user_id = ? order by host_pattern, key_algorithm`,
    params: [userId],
    schema: knownHostRowSchema,
  });
}

function getKnownHost(db: SshDatabase, id: string): SshKnownHost | null {
  const userId = requireUserId(db);
  return readRow({
    db,
    source: `select ${COLUMNS} from ssh_known_hosts where id = ? and user_id = ?`,
    params: [id, userId],
    schema: knownHostRowSchema,
  });
}

export function findKnownHost(
  db: SshDatabase,
  hostPattern: string,
  keyAlgorithm: string
): SshKnownHost | null {
  const userId = requireUserId(db);
  return readRow({
    db,
    source: `select ${COLUMNS} from ssh_known_hosts
      where user_id = ? and host_pattern = ? and key_algorithm = ?`,
    params: [userId, hostPattern, keyAlgorithm],
    schema: knownHostRowSchema,
  });
}

export function trustHostKey(
  db: SshDatabase,
  input: TrustedHostKey,
  at: number = Date.now()
): SshKnownHost {
  const userId = requireUserId(db);
  const key = hostKeySchema.parse(input);
  const id = newId();
  db.runSync(
    `insert into ssh_known_hosts (id, user_id, host_pattern, key_algorithm, public_key_base64,
       fingerprint_sha256, added_at)
     values (?, ?, ?, ?, ?, ?, ?)`,
    [id, userId, key.hostPattern, key.keyAlgorithm, key.publicKeyBase64, key.fingerprintSha256, at]
  );
  const trusted = getKnownHost(db, id);
  if (!trusted) {
    throw new Error(`ssh_known_hosts: row ${id} is missing after its own insert`);
  }
  return trusted;
}

export function removeKnownHost(db: SshDatabase, id: string): void {
  const userId = requireUserId(db);
  db.runSync('delete from ssh_known_hosts where id = ? and user_id = ?', [id, userId]);
}
