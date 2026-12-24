import { router } from 'expo-router';

import {
  clearSshRows,
  resetSshQueries,
  seedBackup,
  seedEditor,
  seedFilesSurfaces,
  seedHostList,
  seedKnownHosts,
  seedSession,
} from './fixture-seeds';
import { waitForActiveSshAccountUserId } from './session/owner';
import {
  SSH_HOSTS_ROUTE,
  SSH_KNOWN_HOSTS_ROUTE,
  sshFilesPath,
  sshHostPath,
  sshSessionPath,
} from './routes';

/**
 * Dev-only SSH fixtures, reached as `kiloapp:///dev/ssh-fixture/<name>`.
 *
 * They write through the app's own stores, so a seeded screen is the screen a
 * person who added those rows sees. The only entry point is
 * `+native-intent.tsx`, behind `__DEV__`.
 *
 * - `hosts`: three hosts, one of them behind a jump host, with a key and two
 *   trusted host keys, then opens the hosts list.
 * - `empty`: clears the ssh tables, then opens the hosts list.
 * - `known-hosts`: two trusted host keys, then opens the known-hosts screen.
 * - `known-hosts-empty`: clears the ssh tables, then opens that screen.
 * - `editor-password` / `editor-key`: one host (the second with a stored key),
 *   then opens its editor.
 * - `session-connected`, `session-trust`, `session-blocked`, `session-prompts`,
 *   `session-password`, `session-reconnecting`, `session-closed`: one session in
 *   that state, then opens its terminal screen. The connected state renders a
 *   `createFeedSource()` terminal with sample output, so the gate measures the
 *   real view rather than a placeholder; the others never open a connection.
 *   These records are written straight into the session store: the screen reads
 *   the same shape the manager writes, but there is no native session behind
 *   them, so the header's retry and close do nothing.
 */

const FIXTURE_PATH = /(?:^|\/)dev\/ssh-fixture\/([\w-]+)\/?(?:[?#].*)?$/;

/**
 * Handle a fixture link. True when the path names this fixture (it seeds and
 * navigates itself), so the caller returns falsy and nothing else resolves the
 * link.
 */
export function handleSshFixturePath(path: string): boolean {
  if (!__DEV__) {
    return false;
  }
  const name = FIXTURE_PATH.exec(path)?.[1];
  if (name === undefined) {
    return false;
  }
  void (async () => {
    // The auth restore publishes the account asynchronously, so a cold-start
    // fixture link waits for it instead of opening the store without an account.
    const accountUserId = await waitForActiveSshAccountUserId();
    if (accountUserId === null) {
      return;
    }
    // A prompt sheet from the previous fixture is a modal over the screen the
    // next link opens, so a run of links would measure one screen repeatedly.
    if (router.canDismiss()) {
      router.dismissAll();
    }
    await clearSshRows(accountUserId);
    if (name === 'hosts') {
      await seedHostList(accountUserId);
      await resetSshQueries();
      router.replace(SSH_HOSTS_ROUTE);
    } else if (name === 'empty') {
      await resetSshQueries();
      router.replace(SSH_HOSTS_ROUTE);
    } else if (name === 'known-hosts') {
      await seedKnownHosts(accountUserId);
      await resetSshQueries();
      router.replace(SSH_KNOWN_HOSTS_ROUTE);
    } else if (name === 'known-hosts-empty') {
      await resetSshQueries();
      router.replace(SSH_KNOWN_HOSTS_ROUTE);
    } else if (name === 'editor-password' || name === 'editor-key') {
      const host = await seedEditor(accountUserId, name === 'editor-key');
      await resetSshQueries();
      router.replace(sshHostPath(host.id));
    } else if (name === 'files-transfers' || name === 'files-preview' || name === 'forwards') {
      const seeded = await seedFilesSurfaces(accountUserId);
      await resetSshQueries();
      router.replace(sshFilesPath(seeded.sessionId, { dev: filesDevSurface(name) }));
    } else if (name === 'forwards-editor') {
      const seeded = await seedFilesSurfaces(accountUserId);
      await resetSshQueries();
      router.replace(sshHostPath(seeded.hostId));
    } else if (name.startsWith('backup-export') || name.startsWith('backup-import')) {
      const exporting = name.startsWith('backup-export');
      const dev = name.slice((exporting ? 'backup-export' : 'backup-import').length + 1);
      if (dev !== 'empty') {
        await seedBackup(accountUserId);
      }
      await resetSshQueries();
      router.replace({
        pathname: exporting ? '/(app)/ssh/backup/export' : '/(app)/ssh/backup/import',
        params: { dev },
      });
    } else if (name === 'key-bar') {
      const sessionId = await seedSession(accountUserId, 'connected');
      await resetSshQueries();
      router.replace({
        pathname: '/(app)/ssh/session/[session-id]',
        params: { 'session-id': sessionId, dev: 'key-bar' },
      });
    } else if (name.startsWith('session-')) {
      const state = name.slice('session-'.length);
      const sessionId = await seedSession(accountUserId, state);
      await resetSshQueries();
      router.replace(sshSessionPath(sessionId));
    }
  })();
  return true;
}

function filesDevSurface(name: string): 'transfers' | 'preview' | 'forwards' {
  if (name === 'forwards') {
    return 'forwards';
  }
  return name === 'files-preview' ? 'preview' : 'transfers';
}
