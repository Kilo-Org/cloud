import { useQuery } from '@tanstack/react-query';

import { readSshBackup } from './backup-payload';
import { sshDatabase } from './store';
import { useActiveSshAccountUserId } from './use-active-account';
import { SSH_KEY } from './use-ssh';

export function useSshBackup() {
  const userId = useActiveSshAccountUserId();
  return useQuery({
    queryKey: [...SSH_KEY, 'backup', userId],
    networkMode: 'always',
    enabled: userId !== null,
    queryFn: async () => readSshBackup(await sshDatabase()),
  });
}
