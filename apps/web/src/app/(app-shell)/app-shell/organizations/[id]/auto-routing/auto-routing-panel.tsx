'use client';

import type {
  AutoRoutingModeResponse,
  CustomRouterListResponse,
  CustomRouterSummary,
} from '@kilocode/auto-routing-contracts';
import { useQueryClient } from '@tanstack/react-query';
import { RefreshCw, Workflow } from 'lucide-react';
import { useRef, useState } from 'react';
import { CustomRouterItem } from '@/components/auto-routing/CustomRouterItem';
import {
  PlatformRoutingModeCard,
  type RoutingModeSelection,
} from '@/components/auto-routing/PlatformRoutingModeCard';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { cn } from '@/lib/utils';
import { useTRPC } from '@/lib/trpc/utils';
import {
  deleteOrganizationCustomRouter,
  refreshOrganizationCustomRouters,
  updateOrganizationAutoRoutingMode,
} from './actions';

type Feedback = {
  status: 'idle' | 'pending' | 'failed';
  message: string;
};

type AutoRoutingPanelProps = Readonly<{
  organizationId: string;
  initialMode: AutoRoutingModeResponse;
  initialRouters: CustomRouterListResponse;
  initialCanEdit: boolean;
}>;

/**
 * Organization Auto routing on its own shell page. The mode selector and the
 * custom routers list are loaded and mutated through server actions so the
 * shell session cookie stays the only credential and no purchase or benchmark
 * start path is exposed.
 */
export function AutoRoutingPanel({
  organizationId,
  initialMode,
  initialRouters,
  initialCanEdit,
}: AutoRoutingPanelProps) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const [mode, setMode] = useState(initialMode);
  const [selectedMode, setSelectedMode] = useState<RoutingModeSelection>(
    initialMode.configuredMode ?? 'inherit'
  );
  const [modeFeedback, setModeFeedback] = useState<Feedback>({ status: 'idle', message: '' });
  const [routers, setRouters] = useState<CustomRouterSummary[]>(
    initialRouters.routers.filter(router => router.scope === 'org')
  );
  const [canEdit, setCanEdit] = useState(initialCanEdit);
  const [refreshFeedback, setRefreshFeedback] = useState<Feedback>({
    status: 'idle',
    message: '',
  });
  const [deleteFeedback, setDeleteFeedback] = useState<Feedback>({ status: 'idle', message: '' });
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const refreshRequestRef = useRef(0);

  const savedMode = mode.configuredMode ?? 'inherit';
  const modeSaving = modeFeedback.status === 'pending';

  const saveMode = async () => {
    if (!canEdit || modeSaving || selectedMode === savedMode) return;
    setModeFeedback({ status: 'pending', message: '' });
    try {
      const result = await updateOrganizationAutoRoutingMode({
        organizationId,
        mode: selectedMode === 'inherit' ? null : selectedMode,
      });
      if (!result.ok) {
        setModeFeedback({ status: 'failed', message: result.error });
        return;
      }
      setMode(result.mode);
      setSelectedMode(result.mode.configuredMode ?? 'inherit');
      setModeFeedback({ status: 'idle', message: '' });
    } catch (error) {
      setModeFeedback({
        status: 'failed',
        message:
          error instanceof Error && error.message.length > 0
            ? error.message
            : 'Could not save the routing mode. Try again.',
      });
    }
  };

  const refreshRouters = async () => {
    if (refreshFeedback.status === 'pending' || deletingId !== null) return;
    const requestId = ++refreshRequestRef.current;
    setRefreshFeedback({ status: 'pending', message: '' });
    try {
      const result = await refreshOrganizationCustomRouters({ organizationId });
      if (requestId !== refreshRequestRef.current) {
        setRefreshFeedback({ status: 'idle', message: '' });
        return;
      }
      if (!result.ok) {
        setRefreshFeedback({ status: 'failed', message: result.error });
        return;
      }
      setRouters(result.routers.routers.filter(router => router.scope === 'org'));
      setCanEdit(result.canEdit);
      setRefreshFeedback({ status: 'idle', message: '' });
    } catch (error) {
      if (requestId !== refreshRequestRef.current) {
        setRefreshFeedback({ status: 'idle', message: '' });
        return;
      }
      setRefreshFeedback({
        status: 'failed',
        message:
          error instanceof Error && error.message.length > 0
            ? error.message
            : 'Could not refresh custom routers. Try again.',
      });
    }
  };

  const deleteRouter = async (router: CustomRouterSummary) => {
    if (deletingId !== null) return;
    setDeletingId(router.id);
    setDeleteFeedback({ status: 'idle', message: '' });
    try {
      const result = await deleteOrganizationCustomRouter({
        organizationId,
        slug: router.slug,
      });
      if (!result.ok) {
        setDeleteFeedback({ status: 'failed', message: result.error });
        return;
      }
      refreshRequestRef.current += 1;
      setRouters(current => current.filter(item => item.id !== router.id));
      void queryClient.invalidateQueries({ queryKey: trpc.models.selectorList.pathKey() });
    } catch (error) {
      setDeleteFeedback({
        status: 'failed',
        message:
          error instanceof Error && error.message.length > 0
            ? error.message
            : 'Could not delete the custom router. Try again.',
      });
    } finally {
      setDeletingId(null);
    }
  };

  return (
    <div className="space-y-6">
      <PlatformRoutingModeCard
        organizationId={organizationId}
        cardId={`platform-routing-mode-${organizationId}`}
        selectedMode={selectedMode}
        savedMode={savedMode}
        defaultMode={mode.defaultMode}
        onModeChange={value => {
          setSelectedMode(value);
          setModeFeedback({ status: 'idle', message: '' });
        }}
        onSave={() => void saveMode()}
        readonly={!canEdit}
        saving={modeSaving}
        saveError={modeFeedback.status === 'failed' ? modeFeedback.message : undefined}
      />

      <Card id={`custom-routers-${organizationId}`}>
        <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div className="space-y-1.5">
            <CardTitle className="flex items-center gap-2">
              <Workflow className="size-5" aria-hidden />
              Custom routers
            </CardTitle>
            <CardDescription>
              Route each request to the best model in a pool you choose. Use the router&apos;s model
              ID like any other model.
            </CardDescription>
          </div>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={refreshFeedback.status === 'pending' || deletingId !== null}
            onClick={() => void refreshRouters()}
          >
            <RefreshCw
              className={cn('size-4', refreshFeedback.status === 'pending' && 'animate-spin')}
              aria-hidden
            />
            Refresh
          </Button>
        </CardHeader>
        <CardContent className="space-y-3">
          {refreshFeedback.status === 'failed' ? (
            <Alert variant="destructive">
              <AlertTitle>Could not refresh custom routers</AlertTitle>
              <AlertDescription>
                <p>{refreshFeedback.message}</p>
                <Button
                  type="button"
                  variant="secondary"
                  className="min-h-11"
                  onClick={() => void refreshRouters()}
                >
                  Try again
                </Button>
              </AlertDescription>
            </Alert>
          ) : null}
          {deleteFeedback.status === 'failed' ? (
            <Alert variant="destructive">
              <AlertTitle>Could not delete custom router</AlertTitle>
              <AlertDescription>{deleteFeedback.message}</AlertDescription>
            </Alert>
          ) : null}
          {routers.length === 0 ? (
            <div
              className="bg-muted/30 space-y-3 rounded-md border border-dashed p-4"
              role="status"
            >
              <p className="text-muted-foreground text-sm">
                No custom routers have been created for this organization.
              </p>
            </div>
          ) : (
            <ul className="space-y-3">
              {routers.map(router => (
                <CustomRouterItem
                  key={router.id}
                  router={router}
                  organizationId={organizationId}
                  canDelete={canEdit && router.canEdit}
                  deleting={deletingId === router.id}
                  deleteDisabled={deletingId !== null}
                  onDelete={() => deleteRouter(router)}
                />
              ))}
            </ul>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
