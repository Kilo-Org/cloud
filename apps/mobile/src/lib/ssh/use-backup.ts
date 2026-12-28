import { useQuery } from '@tanstack/react-query';

import { readSshBackup } from './backup-payload';
import { sshPackage } from './native';
import { sshDatabase } from './store';
import { SSH_KEY, useSshAccountScope } from './use-ssh';

export function useSshBackup() {
  const { accountId, enabled } = useSshAccountScope();
  return useQuery({
    queryKey: [...SSH_KEY, 'backup', accountId],
    enabled,
    networkMode: 'always',
    queryFn: async () => readSshBackup(await sshDatabase(accountId)),
  });
}

/** The export passphrase minimum reported by the native core. */
export function useSshExportMinPassphraseChars() {
  return useQuery({
    queryKey: [...SSH_KEY, 'export-min-passphrase-chars'],
    networkMode: 'always',
    staleTime: Infinity,
    queryFn: async () => {
      const pkg = await sshPackage();
      return pkg.exportMinPassphraseChars();
    },
  });
}
