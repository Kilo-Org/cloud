'use client';

import { useState } from 'react';
import { CommandEmpty } from '@/components/ui/command';
import { Building2 } from 'lucide-react';
import { useTRPC } from '@/lib/trpc/utils';
import { useQuery } from '@tanstack/react-query';
import { useDebouncedValue } from '@/components/organizations/guardrails/mcp-and-skills/use-debounced-value';
import { SearchCombobox } from './SearchCombobox';

type OrganizationComboboxProps = {
  value: string;
  onValueChange: (value: string) => void;
  placeholder?: string;
};

export function OrganizationCombobox({
  value,
  onValueChange,
  placeholder = 'Select organization...',
}: OrganizationComboboxProps) {
  const trpc = useTRPC();
  const [searchQuery, setSearchQuery] = useState('');
  const debouncedSearch = useDebouncedValue(searchQuery, 300);

  const { data: organizations, isLoading } = useQuery({
    ...trpc.organizations.admin.search.queryOptions({
      search: debouncedSearch,
      limit: 20,
    }),
    enabled: debouncedSearch.length >= 1,
  });

  const selectedOrg = organizations?.find(org => org.id === value);
  const displayValue = selectedOrg?.name ?? (value || placeholder);

  return (
    <SearchCombobox
      value={value}
      displayValue={displayValue}
      onValueChange={onValueChange}
      searchQuery={searchQuery}
      onSearchQueryChange={setSearchQuery}
      searchPlaceholder="Search by name or UUID..."
      loadingText="Searching..."
      isLoading={isLoading}
      emptyState={
        !isLoading && debouncedSearch.length < 1 ? (
          <CommandEmpty>Type to search organizations...</CommandEmpty>
        ) : !isLoading && debouncedSearch.length >= 1 && organizations?.length === 0 ? (
          <CommandEmpty>No organizations found</CommandEmpty>
        ) : null
      }
      items={organizations}
      getItemValue={org => org.id}
      renderItem={org => (
        <div className="flex flex-col">
          <span className="truncate">{org.name}</span>
          <span className="text-muted-foreground truncate font-mono text-xs">{org.id}</span>
        </div>
      )}
      icon={Building2}
    />
  );
}
