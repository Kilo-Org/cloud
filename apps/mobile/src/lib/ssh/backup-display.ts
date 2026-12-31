import { displaySafeText } from '@kilocode/app-shared/display-text';

import { isolateLtrBidiText } from '@/lib/bidi';

import { type SshBackupCollection } from './backup-payload';

/** Text a backup carries, on one line and unable to reorder what stands around it. */
export function untrustedBackupText(text: string): string {
  return isolateLtrBidiText(displaySafeText(text));
}

/** Translation key for each backup collection shown in the preview. */
export const BACKUP_COLLECTION_LABEL_KEYS = {
  hosts: 'ssh.backup.counts.hosts',
  keys: 'ssh.backup.counts.keys',
  knownHosts: 'ssh.knownHosts.title',
  snippets: 'ssh.backup.counts.snippets',
  forwards: 'ssh.forwards.title',
} as const satisfies Record<SshBackupCollection, string>;
