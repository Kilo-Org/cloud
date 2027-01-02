import { z } from 'zod';

import { type SshDatabase } from './database';
import { forwardInputSchema, listForwards } from './forwards';
import { hostInputSchema, listHosts } from './hosts';
import { hasControlChars } from './shell-quote';
import { keyInputSchema, listKeys } from './keys';
import { jumpChainsEnd, MAX_IMPORT_ROWS } from './import-limits';
import { hostKeySchema, listKnownHosts } from './known-hosts';
import { listSnippets, snippetInputSchema } from './snippets';

const identity = { id: z.string().min(1) };
const created = { createdAt: z.number().finite() };
const updated = { ...created, updatedAt: z.number().finite() };

const backupCollections = {
  hosts: z.array(hostInputSchema.extend({ ...identity, ...updated }).strict()).max(MAX_IMPORT_ROWS),
  keys: z.array(keyInputSchema.extend({ ...identity, ...created }).strict()).max(MAX_IMPORT_ROWS),
  knownHosts: z
    .array(hostKeySchema.extend({ ...identity, addedAt: z.number().finite() }).strict())
    .max(MAX_IMPORT_ROWS),
  snippets: z
    .array(snippetInputSchema.extend({ ...identity, ...updated }).strict())
    .max(MAX_IMPORT_ROWS),
  forwards: z.array(forwardInputSchema.extend(identity).strict()).max(MAX_IMPORT_ROWS),
} as const;
const backupHeader = { format: z.literal('kilo-ssh'), version: z.literal(1) };
const backupSchema = z.strictObject({ ...backupHeader, ...backupCollections });

export type SshBackup = z.infer<typeof backupSchema>;
export type SshBackupCollection = keyof typeof backupCollections;
export const BACKUP_COLLECTIONS = Object.keys(backupCollections) as readonly SshBackupCollection[];
export const BACKUP_COLLECTION_LABELS = {
  hosts: 'ssh.backup.counts.hosts',
  keys: 'ssh.backup.counts.keys',
  knownHosts: 'ssh.knownHosts.title',
  snippets: 'ssh.backup.counts.snippets',
  forwards: 'ssh.forwards.title',
} as const satisfies Record<SshBackupCollection, string>;

export class InvalidSshExportError extends Error {
  override readonly name = 'InvalidExport';
}

export function readSshBackup(db: SshDatabase): SshBackup {
  const hosts = listHosts(db);
  for (const host of hosts) {
    if (host.tmuxSessionName !== null && hasControlChars(host.tmuxSessionName)) {
      host.tmuxSessionName = null;
    }
  }
  return {
    format: 'kilo-ssh',
    version: 1,
    hosts,
    keys: listKeys(db),
    knownHosts: listKnownHosts(db),
    snippets: listSnippets(db),
    forwards: listForwards(db),
  };
}

export function parseSshBackup(json: string): SshBackup {
  try {
    const backup = backupSchema.parse(JSON.parse(json));
    const jumps = new Map(backup.hosts.map(host => [host.id, host.jumpHostId]));
    const keys = new Set(backup.keys.map(key => key.id));
    for (const collection of BACKUP_COLLECTIONS) {
      const ids = new Set(backup[collection].map(row => row.id));
      if (ids.size !== backup[collection].length) {
        throw new InvalidSshExportError();
      }
    }
    for (const host of backup.hosts) {
      if (host.keyId !== null && !keys.has(host.keyId)) {
        throw new InvalidSshExportError();
      }
    }
    if (!jumpChainsEnd(jumps)) {
      throw new InvalidSshExportError();
    }
    for (const row of [...backup.snippets, ...backup.forwards]) {
      if (row.hostId !== null && !jumps.has(row.hostId)) {
        throw new InvalidSshExportError();
      }
    }
    return backup;
  } catch {
    throw new InvalidSshExportError();
  }
}
