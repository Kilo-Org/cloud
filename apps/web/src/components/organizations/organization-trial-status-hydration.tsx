'use client';

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';

type OrganizationTrialStatusHydrationContextValue = {
  hydrated: boolean;
  markHydrated: () => void;
};

const OrganizationTrialStatusHydrationContext =
  createContext<OrganizationTrialStatusHydrationContextValue | null>(null);

export function OrganizationTrialStatusHydrationProvider({ children }: { children: ReactNode }) {
  const [hydrated, setHydrated] = useState(false);
  const markHydrated = useCallback(() => setHydrated(true), []);
  const value = useMemo(() => ({ hydrated, markHydrated }), [hydrated, markHydrated]);

  return (
    <OrganizationTrialStatusHydrationContext.Provider value={value}>
      {children}
    </OrganizationTrialStatusHydrationContext.Provider>
  );
}

/**
 * True once the streamed trial-status hydration boundary has mounted on the
 * client. Keeping the query disabled until then prevents a duplicate client
 * lookup while the bounded server prefetch is still in flight.
 */
export function useOrganizationTrialStatusHydrated(): boolean {
  return useContext(OrganizationTrialStatusHydrationContext)?.hydrated ?? true;
}

export function OrganizationTrialStatusHydratedSignal() {
  const context = useContext(OrganizationTrialStatusHydrationContext);
  const markHydrated = context?.markHydrated;

  useEffect(() => {
    markHydrated?.();
  }, [markHydrated]);

  return null;
}
