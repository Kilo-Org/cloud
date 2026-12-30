'use client';

import {
  AutoRoutingModeSchema,
  type AutoRoutingMode,
  type AutoRoutingModeResponse,
  type CustomRouterListResponse,
  type CustomRouterSummary,
} from '@kilocode/auto-routing-contracts';
import { RefreshCw, Route, Workflow } from 'lucide-react';
import { useId, useMemo, useRef, useState } from 'react';
import {
  BASE_ROUTER_OPTIONS,
  MODE_OPTIONS,
  entryLabel,
  entryRoutingStatus,
} from '@/components/auto-routing/custom-router-display';
import { PoolBenchmarkWarnings } from '@/components/auto-routing/PoolBenchmarkWarnings';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { InlineDeleteConfirmation } from '@/components/ui/inline-delete-confirmation';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { cn } from '@/lib/utils';
import { useModelAliasTargets } from '@/lib/hooks/use-openrouter-models';
import {
  deleteOrganizationCustomRouter,
  refreshOrganizationCustomRouters,
  updateOrganizationAutoRoutingMode,
} from './actions';

type ModeSelection = AutoRoutingMode | 'inherit';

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

function modeDescription(mode: ModeSelection): string {
  if (mode === 'inherit')
    return "Uses each member's personal mode, or the default if they have not set one.";
  if (mode === 'best_accuracy') return 'Picks the most accurate model.';
  if (mode === 'cheapest') {
    return 'Picks the cheapest model that meets the accuracy threshold.';
  }
  return 'Picks the best accuracy per dollar among models that meet the accuracy threshold.';
}

function CustomRouterItem({
  router,
  canDelete,
  deleting,
  deleteDisabled,
  aliasTargets,
  onDelete,
}: Readonly<{
  router: CustomRouterSummary;
  canDelete: boolean;
  deleting: boolean;
  deleteDisabled: boolean;
  aliasTargets: ReadonlyMap<string, string>;
  onDelete: (router: CustomRouterSummary) => Promise<void>;
}>) {
  const baseLabel = BASE_ROUTER_OPTIONS.find(option => option.value === router.baseRouter)?.label;
  const modeLabel = MODE_OPTIONS.find(option => option.value === router.mode)?.label;
  const defaultEntry = router.entries.find(entry => entry.key === router.defaultEntryKey);
  const pausedRequest = router.pausedBenchmark
    ? { reason: router.pausedBenchmark.reason, models: router.pausedBenchmark.pausedModels }
    : null;

  return (
    <li className="bg-card space-y-3 rounded-md border p-4">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0 space-y-1">
          <p className="font-medium">{router.name}</p>
          <p className="text-muted-foreground truncate font-mono text-sm">{router.modelId}</p>
          <p className="text-muted-foreground text-sm">
            {baseLabel ?? router.baseRouter} benchmark difficulty · {modeLabel ?? router.mode}
            {defaultEntry ? ` · Default: ${entryLabel(defaultEntry.entry)}` : null}
          </p>
        </div>
        {canDelete ? (
          <div className="flex shrink-0 flex-wrap items-start gap-2">
            <InlineDeleteConfirmation
              onDelete={() => onDelete(router)}
              isLoading={deleting}
              disabled={deleteDisabled}
              confirmText="Delete router"
              warningText={`Requests that use ${router.modelId} will fail.`}
            />
          </div>
        ) : null}
      </div>

      <PoolBenchmarkWarnings router={router} aliasTargets={aliasTargets} />

      <ul className="space-y-1.5">
        {router.entries.map(entry => {
          const status = entryRoutingStatus(entry, { paused: pausedRequest, aliasTargets });
          const label = entryLabel(entry.entry);
          return (
            <li
              key={entry.key}
              className="flex flex-col gap-1 text-sm sm:flex-row sm:items-center sm:justify-between"
            >
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <span className="truncate font-mono">{label}</span>
                {entry.entry.kind === 'client' ? <Badge variant="secondary">Client</Badge> : null}
                {entry.entry.measuredAs ? (
                  <Badge variant="outline" className="max-w-full whitespace-normal break-all">
                    Linked to {entry.entry.measuredAs}
                  </Badge>
                ) : null}
              </div>
              <div className="flex flex-col sm:items-end">
                <span
                  data-status={status.kind}
                  className={cn(
                    'font-medium',
                    status.tone === 'destructive' && 'text-destructive',
                    status.tone === 'warning' && 'text-amber-500',
                    status.tone === 'muted' && 'text-muted-foreground'
                  )}
                >
                  {status.label}
                </span>
                {status.detail ? (
                  <span className="text-muted-foreground text-xs">{status.detail}</span>
                ) : null}
              </div>
            </li>
          );
        })}
      </ul>
    </li>
  );
}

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
  const modeId = useId();
  const [mode, setMode] = useState(initialMode);
  const [selectedMode, setSelectedMode] = useState<ModeSelection>(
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

  const aliasIds = useMemo(
    () =>
      [
        ...new Set(
          routers.flatMap(router =>
            router.entries.flatMap(entry =>
              entry.entry.kind === 'gateway' && entry.entry.model.startsWith('~')
                ? [entry.entry.model]
                : []
            )
          )
        ),
      ].sort(),
    [routers]
  );
  const aliasTargetsQuery = useModelAliasTargets(aliasIds);
  const aliasTargets = useMemo(() => {
    const targets = new Map<string, string>();
    for (const [alias, target] of Object.entries(aliasTargetsQuery.data ?? {})) {
      targets.set(alias, target);
    }
    return targets;
  }, [aliasTargetsQuery.data]);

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
      <Card id={`platform-routing-mode-${organizationId}`}>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Route className="size-5" aria-hidden />
            Platform routing mode
          </CardTitle>
          <CardDescription>
            Choose how Efficient and Frontier pick a model for each request. Custom routers have
            their own mode.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="max-w-sm space-y-2">
            <Label htmlFor={modeId}>Routing mode</Label>
            <Select
              value={selectedMode}
              disabled={!canEdit || modeSaving}
              onValueChange={value => {
                setSelectedMode(
                  value === 'inherit' ? 'inherit' : AutoRoutingModeSchema.parse(value)
                );
                setModeFeedback({ status: 'idle', message: '' });
              }}
            >
              <SelectTrigger
                id={modeId}
                aria-describedby={`${modeId}-help`}
                className="min-h-11 w-full"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="inherit" className="min-h-11">
                  No organization override
                </SelectItem>
                {MODE_OPTIONS.map(option => (
                  <SelectItem key={option.value} value={option.value} className="min-h-11">
                    {option.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <p id={`${modeId}-help`} className="text-muted-foreground text-sm">
              {modeDescription(selectedMode)}
            </p>
          </div>
          <p className="text-muted-foreground text-sm">
            An organization mode overrides personal modes for organization requests.
          </p>
          {canEdit ? (
            <Button
              type="button"
              className="min-h-11"
              disabled={modeSaving || selectedMode === savedMode}
              onClick={() => void saveMode()}
            >
              {modeSaving ? 'Saving…' : 'Save mode'}
            </Button>
          ) : (
            <p className="text-muted-foreground text-sm">
              Only organization owners, admins, and billing managers can change this mode.
            </p>
          )}
          {modeFeedback.status === 'failed' ? (
            <Alert variant="destructive">
              <AlertTitle>Could not save platform routing mode</AlertTitle>
              <AlertDescription>{modeFeedback.message}</AlertDescription>
            </Alert>
          ) : null}
        </CardContent>
      </Card>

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
                  canDelete={canEdit && router.canEdit}
                  deleting={deletingId === router.id}
                  deleteDisabled={deletingId !== null}
                  aliasTargets={aliasTargets}
                  onDelete={deleteRouter}
                />
              ))}
            </ul>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
