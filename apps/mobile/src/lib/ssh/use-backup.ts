import { useQuery } from '@tanstack/react-query';

import { readSshBackup } from './backup-payload';
import { sshDatabase } from './store';
import { SSH_KEY } from './use-ssh';

export function useSshBackup() {
  return useQuery({
    queryKey: [...SSH_KEY, 'backup'],
    networkMode: 'always',
    queryFn: async () => readSshBackup(await sshDatabase()),
  });
}
