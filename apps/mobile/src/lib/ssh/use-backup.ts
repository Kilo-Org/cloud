import { useQuery } from '@tanstack/react-query';

import { readSshBackup } from './backup-payload';
import { sshDatabase } from './store';
import { SSH_KEY, useSshAccountId } from './use-ssh';

export function useSshBackup() {
  const accountId = useSshAccountId();
  return useQuery({
    queryKey: [...SSH_KEY, 'backup', accountId],
    networkMode: 'always',
    enabled: accountId !== null,
    queryFn: async () => readSshBackup(await sshDatabase()),
  });
}
