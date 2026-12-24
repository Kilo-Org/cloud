import { useQuery } from '@tanstack/react-query';

import { useAuth } from '@/lib/auth/auth-context';

import { readSshBackup } from './backup-payload';
import { sshDatabase } from './store';
import { SSH_KEY } from './use-ssh';

export function useSshBackup() {
  const { utsUserId, isSigningOut } = useAuth();
  const userId = utsUserId ?? null;
  return useQuery({
    queryKey: [...SSH_KEY, 'backup', userId],
    networkMode: 'always',
    enabled: userId !== null && !isSigningOut,
    queryFn: async () => readSshBackup(await sshDatabase(userId)),
  });
}
