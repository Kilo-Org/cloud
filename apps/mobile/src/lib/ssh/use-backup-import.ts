import * as DocumentPicker from 'expo-document-picker';
import { File } from 'expo-file-system';
import { useRouter } from 'expo-router';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner-native';

import { useStackSafeReplace } from '@/lib/navigation/stack-safe-replace';
import {
  currentAuthEpoch,
  isCurrentAuthEpoch,
  subscribeAuthEpochChange,
} from '@/lib/auth/auth-epoch';
import { isSignOutActive } from '@/lib/auth/sign-out-state';

import { trackSshImport } from './analytics';
import {
  openSshBackup,
  readSshBackupFile,
  type SshBackupFailure,
  sshBackupFailure,
} from './backup-file';
import { mergeSshBackup, planSshBackupMerge, type SshBackupPlan } from './backup-merge';
import { BACKUP_COLLECTIONS } from './backup-payload';
import { SSH_HOSTS_ROUTE } from './routes';
import { sshDatabase } from './store';
import { useSshBackup } from './use-backup';
import { useSshAccountScope, useSshInvalidation } from './use-ssh';

type ImportScope = Readonly<{
  accountId: string | null;
  authEpoch: number;
}>;

export function useSshBackupImport(dev?: string) {
  const { t } = useTranslation();
  const router = useRouter();
  const safeReplace = useStackSafeReplace();
  const existing = useSshBackup();
  const { accountId, enabled } = useSshAccountScope();
  const authEpoch = useSyncExternalStore(
    subscribeAuthEpochChange,
    currentAuthEpoch,
    currentAuthEpoch
  );
  const invalidate = useSshInvalidation(
    'hosts',
    'editor',
    'known-hosts',
    'snippets',
    'forwards',
    'backup'
  );
  const passphrase = useRef('');
  const armored = useRef<string | null>(null);
  const scope: ImportScope = { accountId, authEpoch };
  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  const [stateScope, setStateScope] = useState<ImportScope>(scope);
  const [hasPassphrase, setHasPassphrase] = useState(false);
  const [filename, setFilename] = useState<string | null>(null);
  const [plan, setPlan] = useState<SshBackupPlan | null>(null);
  const [failure, setFailure] = useState<SshBackupFailure | null>(null);
  const [busy, setBusy] = useState(false);

  function isCurrentScope(candidate: ImportScope): boolean {
    const current = scopeRef.current;
    return (
      current.accountId === candidate.accountId &&
      current.authEpoch === candidate.authEpoch &&
      isCurrentAuthEpoch(candidate.authEpoch) &&
      !isSignOutActive()
    );
  }

  useEffect(() => {
    setStateScope(previous =>
      previous.accountId === accountId && previous.authEpoch === authEpoch
        ? previous
        : { accountId, authEpoch }
    );
    setPlan(null);
    setFailure(null);
    setFilename(null);
    setHasPassphrase(false);
    setBusy(false);
    passphrase.current = '';
    armored.current = null;
  }, [accountId, authEpoch, enabled]);

  const stateIsCurrent =
    stateScope.accountId === accountId &&
    stateScope.authEpoch === authEpoch &&
    enabled &&
    !isSignOutActive();
  const visiblePlan = stateIsCurrent ? plan : null;
  const visibleFailure = stateIsCurrent ? failure : null;
  const visibleFilename = stateIsCurrent ? filename : null;
  const visibleHasPassphrase = stateIsCurrent && hasPassphrase;
  const visibleBusy = stateIsCurrent && busy;

  let fixturePlan: SshBackupPlan | null = null;
  if (stateIsCurrent && dev === 'preview' && existing.data !== undefined) {
    fixturePlan = planSshBackupMerge(existing.data, {
      ...existing.data,
      hosts: [],
      keys: [],
      knownHosts: [],
      snippets: [],
      forwards: [],
    });
  } else if (stateIsCurrent && dev === 'conflicts' && existing.data !== undefined) {
    fixturePlan = planSshBackupMerge(existing.data, existing.data);
  }
  const shownPlan = visiblePlan ?? fixturePlan;
  let fixtureFailure: SshBackupFailure | null = null;
  if (stateIsCurrent && dev === 'error') {
    fixtureFailure = 'wrong_passphrase';
  } else if (stateIsCurrent && dev === 'invalid') {
    fixtureFailure = 'invalid_export';
  }
  const shownFailure = visibleFailure ?? fixtureFailure;
  const hasFixtureFile = fixturePlan !== null || fixtureFailure !== null;
  const shownFilename = visibleFilename ?? (hasFixtureFile ? 'kilo-ssh-2026-11-14.age' : null);
  const nothingNew =
    shownPlan !== null &&
    BACKUP_COLLECTIONS.every(collection => shownPlan.additions[collection].length === 0);

  async function pickFile() {
    const activeScope = scope;
    if (!isCurrentScope(activeScope)) {
      return;
    }
    setBusy(true);
    try {
      const result = await DocumentPicker.getDocumentAsync({
        type: '*/*',
        copyToCacheDirectory: true,
      });
      if (result.canceled) {
        if (isCurrentScope(activeScope)) {
          trackSshImport('cancelled', null);
        }
        return;
      }
      const asset = result.assets[0];
      if (asset === undefined) {
        return;
      }
      const file = new File(asset.uri);
      let read = '';
      try {
        if (!isCurrentScope(activeScope)) {
          return;
        }
        read = await readSshBackupFile(file, asset.size);
      } finally {
        if (file.exists) {
          file.delete();
        }
      }
      if (!isCurrentScope(activeScope)) {
        return;
      }
      armored.current = read;
      setFilename(asset.name.trim().replaceAll(/\s+/gu, ' ') || null);
      if (plan !== null) {
        passphrase.current = '';
        setHasPassphrase(false);
      }
      setPlan(null);
      setFailure(null);
    } catch {
      if (!isCurrentScope(activeScope)) {
        return;
      }
      armored.current = null;
      setFilename(null);
      setPlan(null);
      setFailure('file');
      trackSshImport('failed', 'local_io');
    } finally {
      if (isCurrentScope(activeScope)) {
        setBusy(false);
      }
    }
  }

  async function preview() {
    const activeScope = scope;
    if (!isCurrentScope(activeScope)) {
      return;
    }
    if (armored.current === null || existing.data === undefined || busy) {
      return;
    }
    setBusy(true);
    setFailure(null);
    try {
      const backup = await openSshBackup(armored.current, passphrase.current);
      if (!isCurrentScope(activeScope)) {
        return;
      }
      setPlan(planSshBackupMerge(backup, existing.data));
    } catch (error) {
      if (!isCurrentScope(activeScope)) {
        return;
      }
      const failureKind = sshBackupFailure(error);
      setFailure(failureKind);
      trackSshImport('failed', failureKind);
    } finally {
      if (isCurrentScope(activeScope)) {
        setBusy(false);
      }
    }
  }

  async function importBackup() {
    const activeScope = scope;
    if (!isCurrentScope(activeScope)) {
      return;
    }
    if (shownPlan === null || busy) {
      return;
    }
    setBusy(true);
    setFailure(null);
    try {
      const database = await sshDatabase(activeScope.accountId);
      if (!isCurrentScope(activeScope)) {
        return;
      }
      mergeSshBackup(database, shownPlan.incoming, shownPlan.additions);
      trackSshImport('completed', null);
      await invalidate();
      if (!isCurrentScope(activeScope)) {
        return;
      }
      toast.success(t('ssh.backup.imported'));
      if (router.canGoBack()) {
        router.back();
        return;
      }
      safeReplace.replace(SSH_HOSTS_ROUTE);
    } catch {
      if (!isCurrentScope(activeScope)) {
        return;
      }
      setFailure('storage');
      trackSshImport('failed', 'local_io');
    } finally {
      if (isCurrentScope(activeScope)) {
        setBusy(false);
      }
    }
  }

  return {
    existing,
    shownPlan,
    shownFailure,
    shownFilename,
    nothingNew,
    busy: visibleBusy,
    hasPassphrase: visibleHasPassphrase,
    pickFile,
    preview,
    importBackup,
    handlePassphraseChange: (value: string) => {
      const activeScope = scope;
      if (!isCurrentScope(activeScope)) {
        return;
      }
      passphrase.current = value;
      setHasPassphrase(value.length > 0);
    },
  };
}
