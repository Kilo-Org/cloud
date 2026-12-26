import { type UserWebConnection } from '@kilocode/cloud-agent-sdk';
// Use the narrow subpath: the barrel also loads web-only transport imports.
import { createUserWebConnection } from '@kilocode/cloud-agent-sdk/user-web-connection';

import { ensureMobileGrantRestored } from '@/lib/auth/uts-session';
import { SESSION_INGEST_WS_URL } from '@/lib/config';
import {
  type AuthenticatedOwner,
  confirmAuthenticatedOwner,
  getAuthenticatedOwner,
  isCurrentOwner,
} from '@/lib/context-scope';
import { trpcClient } from '@/lib/trpc';
import { createNativeUserWebConnectionLifecycleHooks } from '@/lib/user-web-connection-lifecycle';

/** Caller-specific controls layered on the shared user-web connection. */
export type CreateMobileUserWebConnectionOptions = {
  /** Captured owner; defaults to the current authenticated owner. */
  owner?: AuthenticatedOwner;
  /**
   * Fence evaluated before and after every await. Defaults to the shared
   * authenticated-owner fence; headless callers may add manager teardown or
   * stored-user-id checks.
   */
  isOwnerCurrent?: (owner: AuthenticatedOwner) => boolean;
  /**
   * Restore the stored UTS grant before identity confirmation and ticket
   * minting. Required on headless cold starts where no provider restored it.
   */
  restoreGrant?: boolean;
  /** Identity confirmation feedback for the in-app provider. */
  onIdentityPending?: () => void;
  onIdentityConfirmed?: () => void;
  onIdentityError?: () => void;
  /** Receives the SDK retry callback installed by the native online hook. */
  onRetryChange?: (retry: (() => void) | null) => void;
};

const OWNER_CHANGED_MESSAGE = 'Authenticated owner changed';

/**
 * Build the one mobile user-web connection used by the in-app provider, the
 * headless notification actions, and the glanceable front-approval flow.
 *
 * Every ticket mint is fenced before and after grant restoration, identity
 * confirmation, and the createWebTicket mutation. When the captured owner has
 * no confirmed user id, getMe confirms it before minting.
 */
export function createMobileUserWebConnection(
  options: CreateMobileUserWebConnectionOptions = {}
): UserWebConnection {
  const captured = options.owner ?? getAuthenticatedOwner();
  const isOwnerCurrent = options.isOwnerCurrent ?? isCurrentOwner;
  const isCurrent = () => isOwnerCurrent(captured);
  const assertCurrent = () => {
    if (!isCurrent()) {
      throw new Error(OWNER_CHANGED_MESSAGE);
    }
  };

  const nativeLifecycle = createNativeUserWebConnectionLifecycleHooks();
  const onRetryChange = options.onRetryChange;
  const lifecycleHooks = onRetryChange
    ? {
        ...nativeLifecycle,
        onOnline: (retry: () => void) => {
          onRetryChange(retry);
          const unsubscribe = nativeLifecycle.onOnline?.(retry);
          return () => {
            onRetryChange(null);
            unsubscribe?.();
          };
        },
      }
    : nativeLifecycle;

  return createUserWebConnection({
    websocketUrl: `${SESSION_INGEST_WS_URL}/api/user/web`,
    getAuthToken: async () => {
      assertCurrent();
      if (options.restoreGrant) {
        const restored = await ensureMobileGrantRestored();
        assertCurrent();
        if (!restored) {
          throw new Error(OWNER_CHANGED_MESSAGE);
        }
      }
      if (getAuthenticatedOwner().userId === null) {
        options.onIdentityPending?.();
        try {
          // Never confirm from a cached getMe result or a decoded bearer token.
          const user = await trpcClient.user.getMe.query();
          if (!confirmAuthenticatedOwner(captured, user.id)) {
            throw new Error(OWNER_CHANGED_MESSAGE);
          }
          assertCurrent();
          options.onIdentityConfirmed?.();
        } catch (error) {
          if (isCurrent() && getAuthenticatedOwner().userId === null) {
            options.onIdentityError?.();
          }
          throw error;
        }
      }
      assertCurrent();
      const result = await trpcClient.activeSessions.createWebTicket.mutate();
      assertCurrent();
      return result.token;
    },
    lifecycleHooks,
  });
}
