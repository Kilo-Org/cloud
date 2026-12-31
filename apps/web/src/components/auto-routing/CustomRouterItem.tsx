'use client';

import type { CustomRouterSummary } from '@kilocode/auto-routing-contracts';
import React, { useMemo } from 'react';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { InlineDeleteConfirmation } from '@/components/ui/inline-delete-confirmation';
import { cn } from '@/lib/utils';
import { useModelAliasTargets } from '@/lib/hooks/use-openrouter-models';
import { PoolBenchmarkWarnings } from './PoolBenchmarkWarnings';
import {
  BASE_ROUTER_OPTIONS,
  EMPTY_ALIAS_TARGETS,
  MODE_OPTIONS,
  aliasTargetsFromEntries,
  entryLabel,
  entryRoutingStatus,
} from './custom-router-display';

type Props = {
  router: CustomRouterSummary;
  organizationId: string | undefined;
  canDelete: boolean;
  deleting: boolean;
  deleteDisabled?: boolean;
  onDelete: () => Promise<void>;
  actions?: React.ReactNode;
};

export function CustomRouterItem({
  router,
  organizationId: _organizationId,
  canDelete,
  deleting,
  deleteDisabled = false,
  onDelete,
  actions,
}: Props) {
  const baseLabel = BASE_ROUTER_OPTIONS.find(option => option.value === router.baseRouter)?.label;
  const modeLabel = MODE_OPTIONS.find(option => option.value === router.mode)?.label;
  const defaultEntry = router.entries.find(entry => entry.key === router.defaultEntryKey);
  const needsEval = router.entries.some(entry => entry.needsClientEval);

  // The list response directly carries the latest request's paused summary, so the item
  // renders paused entries without a per-router progress query or poll timer.
  const pausedRequest = router.pausedBenchmark
    ? { reason: router.pausedBenchmark.reason, models: router.pausedBenchmark.pausedModels }
    : null;

  // The status response carries the resolved alias target, which distinguishes "still serving the
  // benchmarked target" from "must re-benchmark". Read only the narrow alias-target map for an
  // alias entry whose status omitted the field (an older Worker); concrete pools never query it.
  const needsCatalogAliasTargets = router.entries.some(
    entry =>
      entry.entry.kind === 'gateway' &&
      entry.entry.model.startsWith('~') &&
      entry.aliasTarget === undefined
  );
  const aliasTargetsQuery = useModelAliasTargets(needsCatalogAliasTargets);
  const aliasTargets = useMemo(
    () =>
      needsCatalogAliasTargets
        ? aliasTargetsFromEntries(aliasTargetsQuery.data)
        : EMPTY_ALIAS_TARGETS,
    [needsCatalogAliasTargets, aliasTargetsQuery.data]
  );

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
        {canDelete || actions ? (
          <div className="flex shrink-0 flex-wrap items-start gap-2">
            {actions}
            {canDelete ? (
              <InlineDeleteConfirmation
                onDelete={onDelete}
                isLoading={deleting}
                disabled={deleteDisabled}
                confirmText="Delete router"
                warningText={`Requests that use ${router.modelId} will fail.`}
              />
            ) : null}
          </div>
        ) : null}
      </div>

      <PoolBenchmarkWarnings router={router} aliasTargets={aliasTargets} />

      <ul className="space-y-1.5">
        {router.entries.map(entry => {
          const status = entryRoutingStatus(entry, { paused: pausedRequest, aliasTargets });
          const label = entryLabel(entry.entry);
          const servingModels = [
            ...new Set(
              entry.variants
                .map(variant => variant.servingModel ?? null)
                .filter((model): model is string => model !== null && model !== label)
            ),
          ];
          return (
            <li
              key={entry.key}
              className="flex flex-col gap-1 text-sm sm:flex-row sm:items-center sm:justify-between"
            >
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <span className="truncate font-mono">{label}</span>
                {servingModels.length > 0 ? (
                  <span className="text-muted-foreground font-mono text-xs break-all">
                    Serving {servingModels.join(', ')}
                  </span>
                ) : null}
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

      {needsEval ? (
        <Alert>
          <AlertTitle>Client eval needed</AlertTitle>
          <AlertDescription>
            <span>
              Some models in this pool are measured on your machine. Run{' '}
              <code className="font-mono">kilo auto eval {router.modelId}</code> in the CLI.
            </span>
          </AlertDescription>
        </Alert>
      ) : null}
    </li>
  );
}
