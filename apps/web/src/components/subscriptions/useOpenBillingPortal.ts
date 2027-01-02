'use client';

import { useCallback, useEffect, useSyncExternalStore } from 'react';
import { toast } from 'sonner';
import { useRawTRPCClient } from '@/lib/trpc/utils';

const PORTAL_OPEN_TIMEOUT_MS = 30_000;

const openingOrgIds = new Set<string>();
const activeAttempts = new Map<string, number>();
const mountedConsumers = new Map<string, number>();
const listeners = new Set<() => void>();
let nextAttemptId = 0;

function notifyListeners() {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function clearAttempt(organizationId: string, attemptId: number) {
  if (activeAttempts.get(organizationId) !== attemptId) return;
  activeAttempts.delete(organizationId);
  openingOrgIds.delete(organizationId);
  notifyListeners();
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

  useEffect(() => {
    mountedConsumers.set(organizationId, (mountedConsumers.get(organizationId) ?? 0) + 1);
    return () => {
      const remaining = (mountedConsumers.get(organizationId) ?? 1) - 1;
      if (remaining > 0) {
        mountedConsumers.set(organizationId, remaining);
        return;
      }
      mountedConsumers.delete(organizationId);
      const attemptId = activeAttempts.get(organizationId);
      if (attemptId !== undefined) clearAttempt(organizationId, attemptId);
    };
  }, [organizationId]);

  const openBillingPortal = useCallback(() => {
    if (openingOrgIds.has(organizationId)) return;
    const attemptId = ++nextAttemptId;
    activeAttempts.set(organizationId, attemptId);
    openingOrgIds.add(organizationId);
    notifyListeners();
    const timeout = setTimeout(() => {
      clearAttempt(organizationId, attemptId);
    }, PORTAL_OPEN_TIMEOUT_MS);
    void (async () => {
      try {
        const result = await trpcClient.organizations.subscription.getCustomerPortalUrl.mutate({
          organizationId,
          returnUrl: window.location.href,
        });
        clearTimeout(timeout);
        if (activeAttempts.get(organizationId) !== attemptId) return;
        clearAttempt(organizationId, attemptId);
        window.location.href = result.url;
      } catch (error) {
        clearTimeout(timeout);
        if (activeAttempts.get(organizationId) !== attemptId) return;
        toast.error(error instanceof Error ? error.message : fallbackErrorMessage);
        clearAttempt(organizationId, attemptId);
      }
    })();
  }, [organizationId, fallbackErrorMessage, trpcClient]);

  return { openBillingPortal, isOpeningPortal };
}
