'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { LoaderCircle, Sparkles } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { useTRPC } from '@/lib/trpc/utils';
import {
  smartFolderPresetSchema,
  type SmartFolderPreset,
  type WorkspaceOrder,
} from '@/lib/cloud-agent/workspace-folders';
import { sidebarUserQueryKey } from '../hooks/sidebar-queries';
import {
  getSmartFolderToggle,
  SIDEBAR_SORT_OPTIONS,
  SMART_FOLDER_DEFINITIONS,
  syncWorkspaceFolderMutationCaches,
  syncWorkspaceOrderMutationCaches,
} from './sidebar-settings';
import { cn } from '@/lib/utils';

export function SidebarSettingsSection({
  organizationId,
  currentUserId,
}: {
  organizationId?: string;
  currentUserId?: string;
}) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const scope = { organizationId: organizationId ?? null };
  const foldersOptions = trpc.workspaceFolders.list.queryOptions(scope);
  const currentUserReady = currentUserId !== undefined;
  const foldersQuery = useQuery({
    ...foldersOptions,
    queryKey: sidebarUserQueryKey(foldersOptions.queryKey, currentUserId),
    staleTime: 60_000,
    enabled: currentUserReady,
  });
  const preferencesQuery = useQuery({
    ...trpc.cloudAgentSettings.getWorkspaceOrder.queryOptions(),
    enabled: currentUserReady,
  });

  const createFolder = useMutation(
    trpc.workspaceFolders.create.mutationOptions({
      onSuccess: (folder, variables) => {
        syncWorkspaceFolderMutationCaches({
          queryClient,
          trpc,
          organizationId: variables.organizationId ?? null,
          currentUserId,
          mutation: { type: 'create', folder },
        });
      },
    })
  );
  const deleteFolder = useMutation(
    trpc.workspaceFolders.delete.mutationOptions({
      onSuccess: (_result, variables) => {
        syncWorkspaceFolderMutationCaches({
          queryClient,
          trpc,
          organizationId: variables.organizationId ?? null,
          currentUserId,
          mutation: { type: 'delete', folderId: variables.folderId },
        });
      },
    })
  );
  const setWorkspaceOrder = useMutation(
    trpc.cloudAgentSettings.setWorkspaceOrder.mutationOptions({
      onSuccess: ({ workspaceOrder }) => {
        syncWorkspaceOrderMutationCaches({
          queryClient,
          trpc,
          workspaceOrder,
          currentUserId,
        });
      },
    })
  );

  const folders = foldersQuery.data?.folders ?? [];
  const smartFolderFor = (preset: SmartFolderPreset) =>
    folders.find(folder => folder.kind === 'smart' && folder.smartPreset === preset);
  const busy = createFolder.isPending || deleteFolder.isPending || setWorkspaceOrder.isPending;

  const toggleSmartFolder = (preset: SmartFolderPreset, enabled: boolean) => {
    const toggle = getSmartFolderToggle(folders, preset, enabled);
    if (!toggle) return;
    if (toggle.action === 'delete') {
      deleteFolder.mutate({ ...scope, folderId: toggle.folderId });
      return;
    }
    createFolder.mutate({
      ...scope,
      name: toggle.definition.name,
      color: toggle.definition.color,
      kind: 'smart',
      smartPreset: smartFolderPresetSchema.parse(preset),
    });
  };

  if (!currentUserReady || foldersQuery.isPending || preferencesQuery.isPending) {
    return (
      <div role="status" className="flex flex-col gap-4">
        <span className="sr-only">Loading sidebar settings...</span>
        <Skeleton className="h-5 w-40" />
        <Skeleton className="h-24 w-full" />
      </div>
    );
  }

  if (foldersQuery.isError || preferencesQuery.isError) {
    return (
      <div role="alert" className="flex flex-col items-start gap-3">
        <p className="text-sm">Could not load sidebar settings.</p>
        <Button
          variant="outline"
          size="sm"
          onClick={() => {
            void foldersQuery.refetch();
            void preferencesQuery.refetch();
          }}
        >
          Retry
        </Button>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-8">
      <section className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="text-sm font-medium">Workspace order</h3>
          <Badge variant="secondary">Only you</Badge>
        </div>
        <p className="text-muted-foreground text-sm">
          This order is personal to you. It applies to your personal account and to all your
          organizations, including workspaces in regular and smart folders.
        </p>
        <div className="flex flex-wrap gap-2">
          {SIDEBAR_SORT_OPTIONS.map(option => (
            <Button
              key={option.value}
              type="button"
              size="sm"
              variant={
                preferencesQuery.data?.workspaceOrder === option.value ? 'default' : 'outline'
              }
              disabled={busy}
              onClick={() =>
                setWorkspaceOrder.mutate({
                  workspaceOrder: option.value satisfies WorkspaceOrder,
                })
              }
            >
              {option.label}
            </Button>
          ))}
        </div>
      </section>

      <section className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="flex items-center gap-1.5 text-sm font-medium">
            <Sparkles className="size-4" aria-hidden /> Smart folders
          </h3>
          <Badge variant="secondary">Only you</Badge>
        </div>
        <p className="text-muted-foreground text-sm">
          Smart folders automatically include existing and future matching workspaces. Remove one
          without deleting any workspace.
        </p>
        <p className="text-muted-foreground text-sm">
          Workspaces in regular folders stay there, except when they need your attention. Done
          includes older completed workspaces too.
        </p>
        <div className="flex flex-col gap-3">
          {SMART_FOLDER_DEFINITIONS.map(definition => {
            const folder = smartFolderFor(definition.preset);
            const enabled = Boolean(folder);
            return (
              <div
                key={definition.preset}
                data-testid={`smart-folder-${definition.preset}`}
                className={cn(
                  'flex flex-col gap-2 rounded-lg border p-3 sm:flex-row sm:items-center sm:justify-between',
                  enabled && 'bg-muted/30'
                )}
              >
                <div className="min-w-0">
                  <p className="text-sm font-medium">{definition.name}</p>
                  <p className="text-muted-foreground text-xs">{definition.description}</p>
                </div>
                <div className="flex shrink-0 flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant={enabled ? 'outline' : 'default'}
                    disabled={busy}
                    aria-pressed={enabled}
                    onClick={() => toggleSmartFolder(definition.preset, !enabled)}
                  >
                    {busy && (
                      <LoaderCircle className="size-3.5 animate-spin motion-reduce:animate-none" />
                    )}
                    {enabled ? 'Remove' : 'Add to sidebar'}
                  </Button>
                </div>
              </div>
            );
          })}
        </div>
      </section>

      <p className="text-muted-foreground text-xs">
        Drag a workspace onto a regular folder to move it. Smart folders do not accept drops. To
        reorder workspaces within a regular folder or Ungrouped, set Workspace order to Manual.
      </p>
    </div>
  );
}
