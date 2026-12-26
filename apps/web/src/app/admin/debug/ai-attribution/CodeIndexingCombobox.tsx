'use client';

import { useState } from 'react';
import { CommandEmpty } from '@/components/ui/command';
import { FolderCode, FileCode, GitBranch } from 'lucide-react';
import { useTRPC } from '@/lib/trpc/utils';
import { useQuery } from '@tanstack/react-query';
import { useDebouncedValue } from '@/components/organizations/guardrails/mcp-and-skills/use-debounced-value';
import { SearchCombobox } from './SearchCombobox';

type ProjectComboboxProps = {
  organizationId: string;
  value: string;
  onValueChange: (value: string) => void;
  placeholder?: string;
  disabled?: boolean;
};

export function ProjectCombobox({
  organizationId,
  value,
  onValueChange,
  placeholder = 'Select project...',
  disabled = false,
}: ProjectComboboxProps) {
  const trpc = useTRPC();
  const [searchQuery, setSearchQuery] = useState('');
  const debouncedSearch = useDebouncedValue(searchQuery, 300);

  const { data: projects, isLoading } = useQuery({
    ...trpc.admin.aiAttribution.searchProjects.queryOptions({
      organization_id: organizationId,
      search: debouncedSearch,
      limit: 20,
    }),
    enabled: !!organizationId,
  });

  return (
    <SearchCombobox
      value={value}
      displayValue={value || placeholder}
      onValueChange={onValueChange}
      disabled={disabled || !organizationId}
      searchQuery={searchQuery}
      onSearchQueryChange={setSearchQuery}
      searchPlaceholder="Search projects..."
      isLoading={isLoading}
      emptyState={
        !isLoading && projects?.length === 0 ? <CommandEmpty>No projects found</CommandEmpty> : null
      }
      items={projects}
      getItemValue={projectId => projectId}
      renderItem={projectId => <span className="truncate font-mono">{projectId}</span>}
      icon={FolderCode}
    />
  );
}

type FilePathComboboxProps = {
  organizationId: string;
  projectId: string;
  value: string;
  onValueChange: (value: string) => void;
  placeholder?: string;
  disabled?: boolean;
};

export function FilePathCombobox({
  organizationId,
  projectId,
  value,
  onValueChange,
  placeholder = 'Select file path...',
  disabled = false,
}: FilePathComboboxProps) {
  const trpc = useTRPC();
  const [searchQuery, setSearchQuery] = useState('');
  const debouncedSearch = useDebouncedValue(searchQuery, 300);

  const { data: filePaths, isLoading } = useQuery({
    ...trpc.admin.aiAttribution.searchFilePaths.queryOptions({
      organization_id: organizationId,
      project_id: projectId,
      search: debouncedSearch,
      limit: 20,
    }),
    enabled: !!organizationId && !!projectId,
  });

  return (
    <SearchCombobox
      value={value}
      displayValue={value || placeholder}
      onValueChange={onValueChange}
      disabled={disabled || !organizationId || !projectId}
      searchQuery={searchQuery}
      onSearchQueryChange={setSearchQuery}
      searchPlaceholder="Search file paths..."
      isLoading={isLoading}
      emptyState={
        !isLoading && filePaths?.length === 0 ? (
          <CommandEmpty>No file paths found</CommandEmpty>
        ) : null
      }
      items={filePaths}
      getItemValue={filePath => filePath}
      renderItem={filePath => <span className="truncate font-mono text-sm">{filePath}</span>}
      icon={FileCode}
    />
  );
}

type BranchComboboxProps = {
  organizationId: string;
  projectId: string;
  value: string;
  onValueChange: (value: string) => void;
  placeholder?: string;
  disabled?: boolean;
};

export function BranchCombobox({
  organizationId,
  projectId,
  value,
  onValueChange,
  placeholder = 'Select branch (optional)...',
  disabled = false,
}: BranchComboboxProps) {
  const trpc = useTRPC();
  const [searchQuery, setSearchQuery] = useState('');
  const debouncedSearch = useDebouncedValue(searchQuery, 300);

  const { data: branches, isLoading } = useQuery({
    ...trpc.admin.aiAttribution.searchBranches.queryOptions({
      organization_id: organizationId,
      project_id: projectId,
      search: debouncedSearch,
      limit: 20,
    }),
    enabled: !!organizationId && !!projectId,
  });

  return (
    <SearchCombobox
      value={value}
      displayValue={value || placeholder}
      onValueChange={onValueChange}
      disabled={disabled || !organizationId || !projectId}
      searchQuery={searchQuery}
      onSearchQueryChange={setSearchQuery}
      searchPlaceholder="Search branches..."
      isLoading={isLoading}
      emptyState={
        !isLoading && branches?.length === 0 ? <CommandEmpty>No branches found</CommandEmpty> : null
      }
      items={branches}
      getItemValue={branch => branch}
      renderItem={branch => <span className="truncate font-mono">{branch}</span>}
      icon={GitBranch}
    />
  );
}
