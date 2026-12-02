import { storage } from '#imports';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import type { JSX } from 'react';
import { z } from 'zod';
import { getKiloApiBaseUrl } from '@/src/shared/auth';
import type { FetchLike } from '@/src/shared/auth';
import { fetchKiloOrganizations } from '@/src/shared/kilo-api-client';
import type { KiloOrganizationOption } from '@/src/shared/kilo-api-client';
import { getSelectableOrganizationId } from '@/src/shared/organization-selection';
import { getOrganizationsQueryKey } from '@/src/shared/side-panel-query-options';
import { useAccountCredential } from './account-credential-context';

const selectedOrganizationStorageKey = 'local:kiloSelectedOrganizationId';
const apiBaseUrl = getKiloApiBaseUrl();
const fetchFromWindow: FetchLike = (input, init) => fetch(input, init);
const selectedOrganizationIdSchema = z.string();

interface UseOrganizationCreditAccountResult {
  organizationOptions: KiloOrganizationOption[];
  selectOrganization: (organizationId: string) => void;
  selectedOrganizationId: string;
}

export const useOrganizationCreditAccount = (token: string): UseOrganizationCreditAccountResult => {
  const [organizationOptions, setOrganizationOptions] = useState<KiloOrganizationOption[]>([]);
  const [selectedOrganizationId, setSelectedOrganizationId] = useState('');
  const selectedOrganizationIdRef = useRef('');
  const credential = useAccountCredential();
  const { data: organizations, isError } = useQuery({
    queryFn: async ({ signal }) =>
      fetchKiloOrganizations({
        apiBaseUrl,
        fetch: fetchFromWindow,
        signal,
        token: await credential.tokenFor('kilo-api:organizations.read'),
      }),
    queryKey: getOrganizationsQueryKey(token),
  });

  useEffect(() => {
    if (organizations === undefined) {
      if (isError && organizationOptions.length > 0) {
        setOrganizationOptions([]);
      }
      return;
    }

    let isCurrent = true;

    void (async (): Promise<void> => {
      const storedOrganizationId = await storage.getItem<string>(selectedOrganizationStorageKey);

      if (!isCurrent) {
        return;
      }

      setOrganizationOptions(organizations);
      const parsedStoredOrganizationId =
        selectedOrganizationIdSchema.safeParse(storedOrganizationId);
      const nextOrganizationId = getSelectableOrganizationId({
        organizations,
        selectedOrganizationId: selectedOrganizationIdRef.current,
        storedOrganizationId: parsedStoredOrganizationId.success
          ? parsedStoredOrganizationId.data
          : null,
      });

      selectedOrganizationIdRef.current = nextOrganizationId;
      setSelectedOrganizationId(nextOrganizationId);

      if (nextOrganizationId === '') {
        await storage.removeItem(selectedOrganizationStorageKey);
      }
    })();

    return () => {
      isCurrent = false;
    };
  }, [isError, organizationOptions.length, organizations]);

  const selectOrganization = (organizationId: string): void => {
    selectedOrganizationIdRef.current = organizationId;
    setSelectedOrganizationId(organizationId);

    if (organizationId === '') {
      void storage.removeItem(selectedOrganizationStorageKey);
      return;
    }

    void storage.setItem(selectedOrganizationStorageKey, organizationId);
  };

  return { organizationOptions, selectOrganization, selectedOrganizationId };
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
