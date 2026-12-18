import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseControlPlaneCredential } from '../../../src/shared/control-plane-credential.js';
import { SYSTEM_GIT_CONFIG_ENV } from '../../../src/shared/runtime-environment.js';
import {
  gitCredentialRecordPath,
  writeGitCredentialRecords,
  type GitCredentialSetEntry,
} from '../control/git-credentials.js';
import type { WorkloadIdentity } from './workload-identity.js';

// Preparation and exec share this identity for one wrapper lifetime. A new wrapper
// must receive fresh aliases before it can offer the helper.
const homes = new WeakMap<WorkloadIdentity, string>();

export function workloadGitEnvironment(identity: WorkloadIdentity): Record<string, string> {
  const home = homes.get(identity);
  return home === undefined
    ? {}
    : {
        // Git accumulates helpers across config files. Reset before pinning the image helper.
        GIT_CONFIG_COUNT: '3',
        GIT_CONFIG_KEY_0: 'credential.helper',
        GIT_CONFIG_VALUE_0: '',
        GIT_CONFIG_KEY_1: 'credential.helper',
        GIT_CONFIG_VALUE_1: SYSTEM_GIT_CONFIG_ENV.GIT_CONFIG_VALUE_0,
        GIT_CONFIG_KEY_2: 'credential.useHttpPath',
        GIT_CONFIG_VALUE_2: 'false',
        SESSION_HOME: home,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_TERMINAL_PROMPT: '0',
      };
}

export async function clearWorkloadGitAliases(identity: WorkloadIdentity): Promise<void> {
  const previous = homes.get(identity);
  if (!previous) return;
  await fs.rm(previous, { recursive: true, force: true });
  homes.delete(identity);
}

/** Never follow a path in the workload's writable HOME as the wrapper user. */
export async function installWorkloadGitAliases(
  identity: WorkloadIdentity,
  entries: readonly GitCredentialSetEntry[]
): Promise<void> {
  if (!entries.length) return clearWorkloadGitAliases(identity);
  const aliases = entries.map(entry => parseControlPlaneCredential(entry.token));
  if (
    entries.some((entry, i) => {
      const alias = aliases[i];
      return (
        !alias ||
        alias.purpose !== entry.platform ||
        alias.sandboxId !== aliases[0]?.sandboxId ||
        new URL(entry.url).protocol !== 'https:'
      );
    })
  ) {
    await clearWorkloadGitAliases(identity);
    throw new Error('Invalid workload Git alias');
  }

  const home = await fs.mkdtemp(path.resolve(os.tmpdir(), 'kilo-workload-git-'));
  try {
    await writeGitCredentialRecords({ home, credentials: entries });
    const record = gitCredentialRecordPath(home);
    await fs.chown(record, -1, identity.gid);
    await fs.chmod(record, 0o640);
    // Setup processes retain SESSION_HOME. Publish the fully permissioned file atomically.
    const previous = homes.get(identity);
    if (previous) {
      await fs.rename(record, gitCredentialRecordPath(previous));
      return;
    }
    // Allow only traversal to the record. The wrapper owns the complete tree.
    for (let dir = path.dirname(record); ; dir = path.dirname(dir)) {
      await fs.chown(dir, -1, identity.gid);
      await fs.chmod(dir, 0o710);
      if (dir === home) break;
    }
    homes.set(identity, home);
  } finally {
    if (homes.get(identity) !== home) await fs.rm(home, { recursive: true, force: true });
  }
}
