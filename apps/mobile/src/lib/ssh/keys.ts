import { z } from 'zod';

import { SSH_KEY_ALGORITHMS, SSH_KEY_SOURCES } from '@/lib/persist/schema';

import { readRow, readRows, requireAccountId, type SshDatabase, updateRow } from './database';
import { newId } from './id';

const METADATA_COLUMNS = `
  id, label, algorithm, source,
  public_key_openssh as publicKeyOpenssh,
  fingerprint_sha256 as fingerprintSha256,
  created_at as createdAt
`;

const COLUMNS = `
  ${METADATA_COLUMNS},
  private_key_openssh as privateKeyOpenssh,
  passphrase
`;

const keyMetadataSchema = z.object({
  id: z.string(),
  label: z.string(),
  algorithm: z.enum(SSH_KEY_ALGORITHMS),
  source: z.enum(SSH_KEY_SOURCES),
  publicKeyOpenssh: z.string(),
  fingerprintSha256: z.string(),
  createdAt: z.number(),
});

export type SshKeyMetadata = z.infer<typeof keyMetadataSchema>;

const keyRowSchema = keyMetadataSchema.extend({
  privateKeyOpenssh: z.string(),
  passphrase: z.string().nullable(),
});

export type SshKey = z.infer<typeof keyRowSchema>;

const keyFields = {
  label: z.string().min(1),
  algorithm: z.enum(SSH_KEY_ALGORITHMS),
  source: z.enum(SSH_KEY_SOURCES),
  privateKeyOpenssh: z.string().min(1),
  publicKeyOpenssh: z.string().min(1),
  fingerprintSha256: z.string().min(1),
};

export const keyInputSchema = z.object({
  ...keyFields,
  passphrase: z.string().nullable().default(null),
});

export type SshKeyInput = z.input<typeof keyInputSchema>;

const keyPatchSchema = z
  .object({
    ...keyFields,
    passphrase: z.string().nullable(),
  })
  .partial();

export type SshKeyPatch = z.input<typeof keyPatchSchema>;

export function listKeyMetadata(db: SshDatabase): SshKeyMetadata[] {
  const accountId = requireAccountId(db);
  return readRows({
    db,
    source: `select ${METADATA_COLUMNS} from ssh_keys where account_id = ? order by label`,
    params: [accountId],
    schema: keyMetadataSchema,
  });
}

export function listKeys(db: SshDatabase): SshKey[] {
  const accountId = requireAccountId(db);
  return readRows({
    db,
    source: `select ${COLUMNS} from ssh_keys where account_id = ? order by label`,
    params: [accountId],
    schema: keyRowSchema,
  });
}

export function getKey(db: SshDatabase, id: string): SshKey | null {
  const accountId = requireAccountId(db);
  return readRow({
    db,
    source: `select ${COLUMNS} from ssh_keys where id = ? and account_id = ?`,
    params: [id, accountId],
    schema: keyRowSchema,
  });
}

export function createKey(db: SshDatabase, input: SshKeyInput, at: number = Date.now()): SshKey {
  const accountId = requireAccountId(db);
  const key = keyInputSchema.parse(input);
  const id = newId();
  db.runSync(
    `insert into ssh_keys (id, account_id, label, algorithm, source, private_key_openssh,
       public_key_openssh, fingerprint_sha256, passphrase, created_at)
     values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      accountId,
      key.label,
      key.algorithm,
      key.source,
      key.privateKeyOpenssh,
      key.publicKeyOpenssh,
      key.fingerprintSha256,
      key.passphrase,
      at,
    ]
  );
  const created = getKey(db, id);
  if (!created) {
    throw new Error(`ssh_keys: row ${id} is missing after its own insert`);
  }
  return created;
}

export function updateKey(db: SshDatabase, id: string, patch: SshKeyPatch): SshKey | null {
  const key = keyPatchSchema.parse(patch);
  updateRow({
    db,
    table: 'ssh_keys',
    id,
    updates: {
      label: key.label,
      algorithm: key.algorithm,
      source: key.source,
      private_key_openssh: key.privateKeyOpenssh,
      public_key_openssh: key.publicKeyOpenssh,
      fingerprint_sha256: key.fingerprintSha256,
      passphrase: key.passphrase,
    },
  });
  return getKey(db, id);
}

export function deleteKey(db: SshDatabase, id: string): void {
  const accountId = requireAccountId(db);
  db.runSync('delete from ssh_keys where id = ? and account_id = ?', [id, accountId]);
}
