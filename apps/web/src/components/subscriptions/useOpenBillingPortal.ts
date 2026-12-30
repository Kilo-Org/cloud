'use client';

import { useCallback, useSyncExternalStore } from 'react';
import { toast } from 'sonner';
import { useRawTRPCClient } from '@/lib/trpc/utils';

const openingOrgIds = new Set<string>();
const listeners = new Set<() => void>();

function notifyListeners() {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Opens the organization's Stripe customer portal, returning to the current
 * page. Guards against duplicate opens while the portal URL is being created.
 *
 * In-flight opens are tracked per organization at module scope so sibling
 * components using the same organization stay in sync.
 */
export function useOpenBillingPortal(
  organizationId: string,
  fallbackErrorMessage = 'Failed to open billing'
) {
  const trpcClient = useRawTRPCClient();
  const isOpeningPortal = useSyncExternalStore(
    subscribe,
    () => openingOrgIds.has(organizationId),
    () => false
  );

  const openBillingPortal = useCallback(() => {
    if (openingOrgIds.has(organizationId)) return;
    openingOrgIds.add(organizationId);
    notifyListeners();
    void (async () => {
      try {
        const result = await trpcClient.organizations.subscription.getCustomerPortalUrl.mutate({
          organizationId,
          returnUrl: window.location.href,
        });
        window.location.href = result.url;
      } catch (error) {
        toast.error(error instanceof Error ? error.message : fallbackErrorMessage);
        openingOrgIds.delete(organizationId);
        notifyListeners();
      }
    })();
  }, [organizationId, fallbackErrorMessage, trpcClient]);

  return { openBillingPortal, isOpeningPortal };
}
