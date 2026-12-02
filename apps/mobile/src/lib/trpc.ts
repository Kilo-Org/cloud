import { type MobileRouter } from '@kilocode/trpc/mobile';
import {
  createTRPCClient,
  type OperationResultObservable,
  type OperationResultObserver,
  type TRPCLink,
} from '@trpc/client';
import { createTRPCContext } from '@trpc/tanstack-react-query';

import { currentAuthEpoch } from '@/lib/auth/auth-epoch';
import { tagDispatchSessionAt } from '@/lib/auth/dispatch-epoch';
import { createMobileUtsTrpcLink } from '@/lib/auth/uts-trpc';

export const { TRPCProvider, useTRPC } = createTRPCContext<MobileRouter>();

/** The observer a link's result is subscribed with. */
type ObserverOf = Partial<OperationResultObserver<MobileRouter, unknown>>;

/**
 * Tags every operation's error with the auth epoch captured when the operation
 * started, so the shared raises can tell a refusal dispatched by the previous
 * session from one the current session dispatched (see
 * `auth/dispatch-epoch.ts`). It is first in the link chain, and the epoch also
 * rides the operation context the managed link reads.
 */
export function createDispatchSessionLink(): TRPCLink<MobileRouter> {
  return () =>
    ({ op, next }) => {
      // Captured when the operation starts: the session that issued this call.
      const epoch = currentAuthEpoch();
      const request = { ...op, context: { ...op.context, mobileAuthEpoch: epoch } };
      const result = {
        subscribe(observer: ObserverOf) {
          const subscription = next(request).subscribe({
            next: value => {
              observer.next?.(value);
            },
            error: error => {
              tagDispatchSessionAt(error, epoch);
              observer.error?.(error);
            },
            complete: () => {
              observer.complete?.();
            },
          });
          return {
            unsubscribe: () => {
              subscription.unsubscribe();
            },
          };
        },
      };
      // `OperationResultObservable` also declares `pipe`, which only the
      // `observable` helper in `@trpc/server` builds. The app cannot depend on
      // that server package, and `@trpc/client` does not re-export the helper;
      // the chain only ever calls `subscribe` on a link's result (its own
      // `createChain` wraps each link in an observable and subscribes once), so
      // the object above is the whole runtime contract, and `pipe` is the only
      // member left to bridge.
      return result as OperationResultObservable<MobileRouter, unknown>;
    };
}

export const trpcClient = createTRPCClient<MobileRouter>({
  links: [createDispatchSessionLink(), createMobileUtsTrpcLink()],
});
