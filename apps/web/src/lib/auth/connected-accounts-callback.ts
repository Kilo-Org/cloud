import type { AuthProviderId } from '@kilocode/app-shared/auth';
import { AuthProviderIdSchema, getProviderById } from '@/lib/auth/provider-metadata';

export type ConnectedAccountsCallbackParams = {
  linked?: string | null;
  error?: string | null;
};

export type ConnectedAccountsCallback =
  | { kind: 'none' }
  | { kind: 'failure'; error: string }
  | { kind: 'success'; provider: AuthProviderId; providerName: string };

/**
 * Interprets the outcome of a connected-accounts link round trip. `error`
 * takes precedence over `linked`, and `linked` is accepted only when it names
 * a canonical auth provider.
 */
export function parseConnectedAccountsCallback({
  linked,
  error,
}: ConnectedAccountsCallbackParams): ConnectedAccountsCallback {
  if (error) {
    return { kind: 'failure', error };
  }
  const parsed = AuthProviderIdSchema.safeParse(linked);
  if (parsed.success) {
    return {
      kind: 'success',
      provider: parsed.data,
      providerName: getProviderById(parsed.data).name,
    };
  }
  return { kind: 'none' };
}
