import { useQuery } from '@tanstack/react-query';

import { useAuth } from '@/lib/auth/auth-context';

import { readSshBackup } from './backup-payload';
import { sshDatabase } from './store';
import { SSH_KEY } from './use-ssh';

export function useSshBackup() {
  const { utsUserId } = useAuth();
  const trimmed = utsUserId?.trim();
  const userId = trimmed !== undefined && trimmed.length > 0 ? trimmed : null;
  return useQuery({
    queryKey: [...SSH_KEY, userId, 'backup'],
    enabled: userId !== null,
    networkMode: 'always',
    queryFn: async () => readSshBackup(await sshDatabase(userId)),
  });
}
