import { useQuery } from '@tanstack/react-query';

import { readSshBackup } from './backup-payload';
import { sshDatabase } from './store';
import { sshQueryKey } from './use-ssh';

export function useSshBackup() {
  return useQuery({
    queryKey: sshQueryKey('backup'),
    networkMode: 'always',
    queryFn: async () => readSshBackup(await sshDatabase()),
  });
}
