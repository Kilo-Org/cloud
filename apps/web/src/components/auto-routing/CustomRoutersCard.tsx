'use client';

import type {
  CustomRouterListResponse,
  OwnerType,
  CustomRouterSummary,
} from '@kilocode/auto-routing-contracts';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Pencil, Plus, Workflow } from 'lucide-react';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import { useBrowserViewer, useUtsBrowserStatus } from '@/components/auth/UtsSessionProvider';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { useTRPC } from '@/lib/trpc/utils';
import { isPeerSignOutNotice } from '@/lib/auth/browser-sign-out';
import { showErrorToast } from '@/lib/observability/error-toast';
import { CustomRouterDialog } from './CustomRouterDialog';
import { PoolBenchmarkButton } from './PoolBenchmarkButton';
import {
  CUSTOM_ROUTERS_POLL_INTERVAL_MS,
  clearCustomRoutersQueries,
  customRoutersQueryKey,
  deleteCustomRouter,
  fetchCustomRouters,
  hasUnsettledEntries,
} from './custom-router-display';
import { CustomRouterItem } from './CustomRouterItem';

type Props = {
  organizationId?: string;
  readonly?: boolean;
};

type EditorState = { router: CustomRouterSummary | undefined } | null;

export function CustomRoutersCard({ organizationId, readonly = false }: Props) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const viewer = useBrowserViewer();
  const utsStatus = useUtsBrowserStatus();
  const viewerId = viewer.kiloUserId ?? viewer.id;
  const resolvedViewerScopeKey =
    viewer.status === 'authenticated' && viewerId
      ? `${viewerId}:${utsStatus?.viewerSession ?? 'none'}:${utsStatus?.identityReset ?? 0}`
      : null;
  const lastViewerScopeKeyRef = useRef<string | null>(null);
  if (resolvedViewerScopeKey !== null) lastViewerScopeKeyRef.current = resolvedViewerScopeKey;
  // A transiently unavailable viewer read keeps the last resolved scope so cached routers and
  // an open editor survive instead of being treated as a sign-out or viewer switch.
  const viewerScopeKey =
    resolvedViewerScopeKey ??
    (viewer.status === 'authenticated' ? lastViewerScopeKeyRef.current : null);
  const hasViewerIdentity = viewerScopeKey !== null;
  const [peerSignedOut, setPeerSignedOut] = useState(false);
  const clearedAfterPeerNoticeRef = useRef(false);
  const peerNoticeIdentityRef = useRef<string | null | undefined>(undefined);
  const currentViewerIdentityRef = useRef<string>('signed-out');
  currentViewerIdentityRef.current = viewerScopeKey ?? 'signed-out';
  useEffect(() => {
    if (!peerSignedOut) {
      clearedAfterPeerNoticeRef.current = false;
      return;
    }
    if (resolvedViewerScopeKey === null) {
      clearedAfterPeerNoticeRef.current = true;
      return;
    }
    if (
      clearedAfterPeerNoticeRef.current ||
      peerNoticeIdentityRef.current !== resolvedViewerScopeKey
    ) {
      peerNoticeIdentityRef.current = undefined;
      clearedAfterPeerNoticeRef.current = false;
      setPeerSignedOut(false);
    }
  }, [peerSignedOut, resolvedViewerScopeKey]);
  const effectiveViewerKey =
    hasViewerIdentity && !peerSignedOut ? (viewerScopeKey ?? 'signed-out') : 'signed-out';
  const queryKey = useMemo(
    () => customRoutersQueryKey(organizationId, effectiveViewerKey),
    [organizationId, effectiveViewerKey]
  );
  const scope: OwnerType = organizationId ? 'org' : 'user';
  const [editor, setEditor] = useState<EditorState>(null);
  const previousViewerKeyRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    const previous = previousViewerKeyRef.current;
    previousViewerKeyRef.current = effectiveViewerKey;
    if (previous !== undefined && previous !== effectiveViewerKey) {
      clearCustomRoutersQueries(
        queryClient,
        hasViewerIdentity && !peerSignedOut ? effectiveViewerKey : undefined
      );
      setEditor(null);
    }
  }, [effectiveViewerKey, hasViewerIdentity, peerSignedOut, queryClient]);
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.storageArea && event.storageArea !== window.localStorage) return;
      if (!isPeerSignOutNotice(event.key, event.newValue)) return;
      clearCustomRoutersQueries(queryClient);
      peerNoticeIdentityRef.current = currentViewerIdentityRef.current;
      setPeerSignedOut(true);
      setEditor(null);
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [queryClient]);

  const query = useQuery({
    queryKey,
    queryFn: () => fetchCustomRouters(organizationId),
    enabled: hasViewerIdentity && !peerSignedOut,
    refetchInterval: current =>
      hasViewerIdentity &&
      !peerSignedOut &&
      current.state.data &&
      hasUnsettledEntries(current.state.data.routers.filter(router => router.scope === scope))
        ? CUSTOM_ROUTERS_POLL_INTERVAL_MS
        : false,
  });
  useEffect(() => {
    if (query.isError) setEditor(null);
  }, [query.isError]);

  const deleteMutation = useMutation({
    mutationFn: (router: CustomRouterSummary) => deleteCustomRouter(router, organizationId),
    onSuccess: (_result, router) => {
      queryClient.setQueryData<CustomRouterListResponse>(queryKey, current =>
        current ? { routers: current.routers.filter(item => item.id !== router.id) } : current
      );
      toast.success(`Deleted ${router.name}`);
      void queryClient.invalidateQueries({ queryKey: trpc.models.selectorList.pathKey() });
    },
    onError: error =>
      showErrorToast('delete_failed', error.message, { flow: 'custom_routers', step: 'delete' }),
  });

  const routers = (query.data?.routers ?? []).filter(router => router.scope === scope);
  const canCreate =
    !readonly &&
    hasViewerIdentity &&
    !peerSignedOut &&
    !query.isError &&
    query.data?.canCreate !== false;

  const header = (
    <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
      <div className="space-y-1.5">
        <CardTitle className="flex items-center gap-2">
          <Workflow className="size-5" aria-hidden />
          Custom routers
        </CardTitle>
        <CardDescription>
          Route each request to the best model in a pool you choose. Use the router&apos;s model ID
          like any other model.
        </CardDescription>
      </div>
      {canCreate && query.data ? (
        <Button
          type="button"
          variant="secondary"
          size="sm"
          onClick={() => setEditor({ router: undefined })}
        >
          <Plus className="size-4" aria-hidden />
          Create router
        </Button>
      ) : null}
    </CardHeader>
  );

  if (!hasViewerIdentity || peerSignedOut || query.isLoading) {
    return (
      <Card className="w-full">
        {header}
        <CardContent className="space-y-3" aria-busy="true">
          <Skeleton className="h-20 w-full" />
          <Skeleton className="h-20 w-full" />
        </CardContent>
      </Card>
    );
  }

  if (query.isError) {
    return (
      <Card className="w-full">
        {header}
        <CardContent className="space-y-4">
          <Alert variant="destructive">
            <AlertTitle>Could not load custom routers</AlertTitle>
            <AlertDescription>{query.error.message}</AlertDescription>
          </Alert>
          <Button type="button" variant="secondary" onClick={() => void query.refetch()}>
            Try again
          </Button>
        </CardContent>
      </Card>
    );
  }

  return (
    <Card className="w-full" id={`custom-routers-${scope}`}>
      {header}
      <CardContent className="space-y-3">
        {routers.length === 0 ? (
          <div className="bg-muted/30 space-y-3 rounded-md border border-dashed p-4" role="status">
            <p className="text-muted-foreground text-sm">
              {canCreate
                ? 'No custom routers yet. Create one to route between models you pick, including local models added from the CLI.'
                : 'No custom routers yet. Organization owners, admins, and billing managers can create them.'}
            </p>
          </div>
        ) : (
          <ul className="space-y-3">
            {routers.map(router => (
              <CustomRouterItem
                key={router.id}
                router={router}
                organizationId={organizationId}
                canDelete={!readonly && router.canEdit}
                deleting={deleteMutation.isPending && deleteMutation.variables?.id === router.id}
                onDelete={() => deleteMutation.mutateAsync(router)}
                actions={
                  !readonly && router.canEdit ? (
                    <>
                      <PoolBenchmarkButton router={router} organizationId={organizationId} />
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        disabled={
                          deleteMutation.isPending && deleteMutation.variables?.id === router.id
                        }
                        onClick={() => setEditor({ router })}
                      >
                        <Pencil className="size-4" aria-hidden />
                        Edit
                      </Button>
                    </>
                  ) : null
                }
              />
            ))}
          </ul>
        )}
      </CardContent>
      {editor ? (
        <CustomRouterDialog
          scope={scope}
          organizationId={organizationId}
          router={editor.router}
          onClose={() => setEditor(null)}
          onSaved={saved => {
            setEditor(null);
            toast.success(editor.router ? `Saved ${saved.name}` : `Created ${saved.name}`);
            void queryClient.invalidateQueries({ queryKey });
            void queryClient.invalidateQueries({ queryKey: trpc.models.selectorList.pathKey() });
          }}
        />
      ) : null}
    </Card>
  );
}
