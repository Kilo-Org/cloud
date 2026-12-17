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

const selectedOrganizationStorageKey = 'local:kiloSelectedOrganizationId';
const fetchFromWindow: FetchLike = (input, init) => fetch(input, init);
const selectedOrganizationIdSchema = z.string();
const emptyOrganizationOptions: KiloOrganizationOption[] = [];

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
  const { data: organizations, isError: isOrganizationsError } = useQuery({
    queryFn: async ({ signal }) =>
      fetchKiloOrganizations({
        apiBaseUrl: credential.apiBaseUrl,
        fetch: fetchFromWindow,
        signal,
        token: await credential.tokenFor('kilo-api:organizations.read'),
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

    void (async (): Promise<void> => {
      try {
        const storedOrganizationId = await storage.getItem<string>(selectedOrganizationStorageKey);
        if (!isCurrent || hasExplicitSelection.current) {
          return;
        }

        hasStoredOrganizationRef.current =
          storedOrganizationId !== null && storedOrganizationId !== undefined;
        const parsedStoredOrganizationId =
          selectedOrganizationIdSchema.safeParse(storedOrganizationId);
        const nextOrganizationId = parsedStoredOrganizationId.success
          ? parsedStoredOrganizationId.data
          : '';
        selectedOrganizationIdRef.current = nextOrganizationId;
        setSelectedOrganizationId(nextOrganizationId);
      } catch {
        if (isCurrent && !hasExplicitSelection.current) {
          storageReadFailedRef.current = true;
          selectedOrganizationIdRef.current = '';
          setSelectedOrganizationId('');
        }
      } finally {
        if (isCurrent) {
          setIsHydrated(true);
        }
      }
    })();

    return () => {
      isCurrent = false;
    };
  }, []);

  useEffect(() => {
    if (!isHydrated || organizations === undefined) {
      return;
    }

    const nextOrganizationId = getSelectableOrganizationId({
      organizations,
      selectedOrganizationId: selectedOrganizationIdRef.current,
      storedOrganizationId: null,
    });

    selectedOrganizationIdRef.current = nextOrganizationId;
    setSelectedOrganizationId(nextOrganizationId);

    if (
      nextOrganizationId === '' &&
      !storageReadFailedRef.current &&
      hasStoredOrganizationRef.current
    ) {
      hasStoredOrganizationRef.current = false;
      void storage.removeItem(selectedOrganizationStorageKey);
    }
  }, [isHydrated, organizations]);

  const selectOrganization = (organizationId: string): void => {
    hasExplicitSelection.current = true;
    selectedOrganizationIdRef.current = organizationId;
    setSelectedOrganizationId(organizationId);
    setIsHydrated(true);

    if (organizationId === '') {
      hasStoredOrganizationRef.current = false;
      void storage.removeItem(selectedOrganizationStorageKey);
      return;
    }

    hasStoredOrganizationRef.current = true;
    void storage.setItem(selectedOrganizationStorageKey, organizationId);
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
