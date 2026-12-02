import { chainSave } from '@/lib/hooks/save-chain';
import { readRecord, type StoredGrant } from './uts-grant-store';

type GrantIdentity = Pick<Extract<StoredGrant, { kind: 'grant' }>, 'key' | 'refreshToken'>;

export async function withStoredGrant<T>(
  grant: GrantIdentity,
  run: () => T | Promise<T>
): Promise<T | undefined> {
  const result = await chainSave('auth-transition', async () => {
    const current = await readRecord();
    if (
      current?.kind === 'grant' &&
      current.refreshToken === grant.refreshToken &&
      current.key === grant.key
    ) {
      const value = await run();
      return value;
    }
    return undefined;
  });
  return result;
}

export function singleFlightGrantRestore<T>(
  load: (key: string, refreshToken: string) => Promise<T>
) {
  const pending = new Map<string, Promise<T>>();
  return async (key: string, refreshToken: string): Promise<T> => {
    const held = pending.get(refreshToken);
    if (held !== undefined) {
      const result = await held;
      return result;
    }
    const restoring = load(key, refreshToken);
    pending.set(refreshToken, restoring);
    try {
      return await restoring;
    } finally {
      pending.delete(refreshToken);
    }
  };
}
