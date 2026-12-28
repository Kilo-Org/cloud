import { storage } from '#imports';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import type { JSX } from 'react';
import { z } from 'zod';
import type { FetchLike } from '@/src/shared/kilo-api-url';
import { fetchKiloOrganizations } from '@/src/shared/kilo-api-client';
import type { KiloOrganizationOption } from '@/src/shared/kilo-api-client';
import { getSelectableOrganizationId } from '@/src/shared/organization-selection';
import { getOrganizationsQueryKey } from '@/src/shared/side-panel-query-options';
import type { AccountCredential } from '@/src/shared/account-credential';
import { EXTENSION_UTS_SCOPES } from '@/src/shared/uts-scopes';

const selectedOrganizationStorageKey = 'local:kiloSelectedOrganizationId';
const fetchFromWindow: FetchLike = (input, init) => fetch(input, init);
const selectedOrganizationIdSchema = z.string();
const emptyOrganizationOptions: KiloOrganizationOption[] = [];

const ignoreStorageFailure = (write: Promise<void>): void => {
  // Persisting the selection is best-effort; a rejected write must not surface as an unhandled rejection.
  // eslint-disable-next-line promise/prefer-await-to-then -- fire-and-forget storage persistence
  void write.catch(() => {});
};

type StorageReadResult = { ok: true; storedOrganizationId: unknown } | { ok: false };

interface UseOrganizationCreditAccountResult {
  isHydrated: boolean;
  organizationOptions: KiloOrganizationOption[];
  selectOrganization: (organizationId: string) => void;
  selectedOrganizationId: string;
}

export const useOrganizationCreditAccount = (
  credential: AccountCredential,
  token: string
): UseOrganizationCreditAccountResult => {
  const [isHydrated, setIsHydrated] = useState(false);
  const [selectedOrganizationId, setSelectedOrganizationId] = useState('');
  const selectedOrganizationIdRef = useRef('');
  const hasExplicitSelection = useRef(false);
  const storageReadFailedRef = useRef(false);
  const hasStoredOrganizationRef = useRef(false);
  const pendingStorageReadRef = useRef<Promise<StorageReadResult> | null>(null);
  const { data: organizations, isError: isOrganizationsError } = useQuery({
    queryFn: async ({ signal }) =>
      fetchKiloOrganizations({
        apiBaseUrl: credential.apiBaseUrl,
        fetch: fetchFromWindow,
        signal,
        token: await credential.tokenFor(EXTENSION_UTS_SCOPES.organizationsRead),
      }),
    queryKey: getOrganizationsQueryKey(token),
  });
  const organizationOptions = organizations ?? emptyOrganizationOptions;
  const isOrganizationsUnavailable = isOrganizationsError && organizations === undefined;
  const effectiveSelectedOrganizationId =
    isOrganizationsUnavailable && !hasExplicitSelection.current ? '' : selectedOrganizationId;

  useEffect(() => {
    let isCurrent = true;
    storageReadFailedRef.current = false;
    hasStoredOrganizationRef.current = false;

    pendingStorageReadRef.current ??= (async (): Promise<StorageReadResult> => {
      try {
        const storedOrganizationId = await storage.getItem<string>(selectedOrganizationStorageKey);
        return { ok: true, storedOrganizationId };
      } catch {
        return { ok: false };
      }
    })();

    const pendingStorageRead = pendingStorageReadRef.current;
    void (async () => {
      const result = await pendingStorageRead;
      if (pendingStorageReadRef.current === pendingStorageRead) {
        pendingStorageReadRef.current = null;
      }
      if (!isCurrent) {
        return;
      }

      if (!result.ok) {
        if (!hasExplicitSelection.current) {
          storageReadFailedRef.current = true;
          selectedOrganizationIdRef.current = '';
          setSelectedOrganizationId('');
        }
        setIsHydrated(true);
        return;
      }

      if (!hasExplicitSelection.current) {
        const { storedOrganizationId } = result;
        hasStoredOrganizationRef.current =
          storedOrganizationId !== null && storedOrganizationId !== undefined;
        const parsedStoredOrganizationId =
          selectedOrganizationIdSchema.safeParse(storedOrganizationId);
        const nextOrganizationId = parsedStoredOrganizationId.success
          ? parsedStoredOrganizationId.data
          : '';
        selectedOrganizationIdRef.current = nextOrganizationId;
        setSelectedOrganizationId(nextOrganizationId);
      }
      setIsHydrated(true);
    })();

    return () => {
      isCurrent = false;
    };
  }, []);

  const reconciliationOrganizations = isHydrated ? organizations : undefined;

  useEffect(() => {
    if (reconciliationOrganizations === undefined) {
      return;
    }

    const nextOrganizationId = getSelectableOrganizationId({
      organizations: reconciliationOrganizations,
      selectedOrganizationId: selectedOrganizationIdRef.current,
      storedOrganizationId: null,
    });

    if (nextOrganizationId !== selectedOrganizationIdRef.current) {
      selectedOrganizationIdRef.current = nextOrganizationId;
      setSelectedOrganizationId(nextOrganizationId);
    }

    if (
      nextOrganizationId === '' &&
      !storageReadFailedRef.current &&
      hasStoredOrganizationRef.current
    ) {
      hasStoredOrganizationRef.current = false;
      ignoreStorageFailure(storage.removeItem(selectedOrganizationStorageKey));
    }
  }, [reconciliationOrganizations]);

  const selectOrganization = (organizationId: string): void => {
    hasExplicitSelection.current = true;
    selectedOrganizationIdRef.current = organizationId;
    setSelectedOrganizationId(organizationId);
    setIsHydrated(true);

    if (organizationId === '') {
      hasStoredOrganizationRef.current = false;
      ignoreStorageFailure(storage.removeItem(selectedOrganizationStorageKey));
      return;
    }

    hasStoredOrganizationRef.current = true;
    ignoreStorageFailure(storage.setItem(selectedOrganizationStorageKey, organizationId));
  };

  return {
    isHydrated,
    organizationOptions,
    selectOrganization,
    selectedOrganizationId: effectiveSelectedOrganizationId,
  };
};

export const OrganizationCreditAccountSelect = ({
  onChange,
  organizationOptions,
  selectedOrganizationId,
}: {
  onChange: (organizationId: string) => void;
  organizationOptions: KiloOrganizationOption[];
  selectedOrganizationId: string;
}): JSX.Element => (
  <label className="grid gap-1 type-label text-foreground-muted">
    Credit account
    <select
      aria-label="Credit account"
      className="h-8 rounded-md border border-border-strong bg-input-bg px-2 type-body text-foreground outline-none transition focus-visible:ring-2 focus-visible:ring-brand-primary-ring ring-offset-2 ring-offset-surface-background"
      onChange={event => {
        onChange(event.currentTarget.value);
      }}
      value={selectedOrganizationId}
    >
      <option value="">Personal</option>
      {organizationOptions.map(organization => (
        <option key={organization.id} value={organization.id}>
          {organization.name}
        </option>
      ))}
    </select>
  </label>
);
