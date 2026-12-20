import { useQuery } from '@tanstack/react-query';
import { useRouter } from 'expo-router';
import { useCallback, useDeferredValue, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import {
  type WorkspacePickerRow,
  WorkspacePickerSheet,
} from '@/components/agents/workspace-picker-sheet';
import { PickerSheet } from '@/components/picker-sheet';
import { type StackedWorkspaceTarget } from '@/lib/picker-bridge';
import { UNFENCED_ROUTE_KEY, useRouteRegistry, workspacePickerSlot } from '@/lib/route-registry';
import { useTRPC } from '@/lib/trpc';

/**
 * The new-session workspace picker, presented as the standard native formSheet.
 * The bridge carries the scope, the current pick and the selection callback;
 * the route lists the account's workspaces, with search, loading, empty, error
 * and happy states.
 */
export default function WorkspacePickerScreen() {
  const router = useRouter();
  const trpc = useTRPC();
  const { t } = useTranslation();
  useRouteRegistry(UNFENCED_ROUTE_KEY);
  const [bridge] = useState(() => workspacePickerSlot.get(UNFENCED_ROUTE_KEY));
  const [search, setSearch] = useState('');
  const deferredSearch = useDeferredValue(search);
  const selectedRef = useRef(false);

  const query = useQuery(
    trpc.cliSessionsV2.listWorkspaces.queryOptions(
      {
        organizationId: bridge?.organizationId ?? null,
        search: deferredSearch.trim() || undefined,
        limit: 100,
      },
      { enabled: bridge !== undefined, staleTime: 5_000 }
    )
  );

  const workspaces = useMemo<WorkspacePickerRow[]>(
    () =>
      (query.data?.workspaces ?? []).map(row => ({
        worktreeId: row.worktreeId,
        name: row.name ?? row.defaultTitle ?? row.branch ?? row.worktreeId,
        branch: row.branch,
        gitUrl: row.gitUrl,
        stackDepth: row.stackDepth,
      })),
    [query.data]
  );

  const close = useCallback(() => {
    workspacePickerSlot.clear(UNFENCED_ROUTE_KEY);
    router.back();
  }, [router]);

  const handleSelect = useCallback(
    (target: StackedWorkspaceTarget) => {
      if (selectedRef.current) {
        return;
      }
      selectedRef.current = true;
      bridge?.onSelect(target);
      close();
    },
    [bridge, close]
  );

  if (!bridge) {
    return (
      <PickerSheet
        title={t('agentChat.workspacePicker.title')}
        onDone={close}
        onCancel={close}
        scrollable={false}
        expired
      />
    );
  }

  const errorMessage = query.error instanceof Error ? query.error.message : null;

  return (
    <WorkspacePickerSheet
      workspaces={workspaces}
      currentWorktreeId={bridge.currentWorktreeId}
      search={search}
      onSearchChange={setSearch}
      isLoading={query.isPending}
      isError={query.isError}
      errorMessage={errorMessage}
      isRetrying={query.isFetching}
      onRetry={() => {
        void query.refetch();
      }}
      onSelect={handleSelect}
      onClose={close}
    />
  );
}
