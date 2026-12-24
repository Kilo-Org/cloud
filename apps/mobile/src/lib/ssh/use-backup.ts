import { useQuery } from '@tanstack/react-query';

import { readSshBackup } from './backup-payload';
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
