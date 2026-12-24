import { useQuery } from '@tanstack/react-query';

import { readSshBackup } from './backup-payload';
import { sshDatabase } from './store';
import { SSH_KEY, useSshAccountUserId } from './use-ssh';

export function useSshBackup() {
  const userId = useSshAccountUserId();
  return useQuery({
    queryKey: [...SSH_KEY, 'backup', userId],
    networkMode: 'always',
    enabled: userId !== null,
    queryFn: async () => {
      if (userId === null) {
        throw new Error('ssh: no authenticated account');
      }
      return readSshBackup(await sshDatabase(userId));
    },
  });
}
