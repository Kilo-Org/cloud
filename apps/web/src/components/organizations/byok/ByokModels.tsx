'use client';

import React, { memo, useMemo, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Check, Minus, Table2, X } from 'lucide-react';
import { usePreferredModels } from '@/components/shared/usePreferredModels';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { useTRPC } from '@/lib/trpc/utils';
import type { ByokModel } from '@/lib/byok/types';
import { cn } from '@/lib/utils';

export const costTrackingDisclaimer = 'Cost tracking is best effort and may differ from your bill.';
const keyPreviewRows = 5;
export const subscriptionNote =
  'We assume a subscription covers this usage, so we don’t estimate per-request costs.';

function SubscriptionIndicator() {
  return (
    <Tooltip>
      <TooltipTrigger
        type="button"
        aria-label="Subscription assumed"
        className="text-muted-foreground focus-visible:ring-ring mx-auto flex h-5 w-8 cursor-help items-center justify-center rounded-sm focus-visible:ring-2 focus-visible:outline-none"
      >
        <Minus aria-hidden className="size-4" />
      </TooltipTrigger>
      <TooltipContent side="top" sideOffset={4} className="max-w-60">
        {subscriptionNote}
      </TooltipContent>
    </Tooltip>
  );
}

function ModelIndicator({ value, label }: { value: boolean | null; label: string }) {
  const Icon = value === null ? Minus : value ? Check : X;
  const color =
    value === null
      ? 'text-muted-foreground'
      : value
        ? 'text-status-success-icon'
        : 'text-status-destructive-icon';
  return (
    <span title={label}>
      <Icon className={`mx-auto size-4 ${color}`} aria-hidden />
      <span className="sr-only">{label}</span>
    </span>
  );
}

export const ByokModelsTable = memo(function ByokModelsTable({
  models,
  subscription = false,
  compact = false,
}: {
  models: ByokModel[];
  subscription?: boolean;
  compact?: boolean;
}) {
  const [search, setSearch] = useState('');
  const [expanded, setExpanded] = useState(false);
  const preferred = usePreferredModels();
  const orderedModels = useMemo(() => {
    const preferredRanks = new Map(preferred.map((id, index) => [id, index]));
    // Keep the catalog order within each group, including lists without availability data.
    function rank({ id, available }: ByokModel) {
      const index = preferredRanks.get(id);
      if (index !== undefined) return index;
      if (available === true) return preferred.length;
      if (available === false) return preferred.length + 2;
      return preferred.length + 1;
    }
    return models.toSorted((a, b) => rank(a) - rank(b));
  }, [models, preferred]);
  const query = search.trim().toLowerCase();
  const matches = orderedModels.filter(({ name, id }) =>
    `${name} ${id}`.toLowerCase().includes(query)
  );
  const rows = compact && !expanded ? matches.slice(0, keyPreviewRows) : matches;
  const showAvailability = models.some(model => model.available !== undefined);
  // A gateway can report costs even for managed plans, such as MiniMax via Vercel.
  // The key form shows the cost tracking notes itself.
  const showSubscriptionNote =
    !compact && subscription && models.some(model => !model.costTracking);
  const filter = (models.length > 8 || search.length > 0) && (
    <Input
      type="search"
      className={compact ? 'h-8 min-w-40 flex-1' : 'shrink-0'}
      aria-label="Filter models"
      placeholder="Filter by name or model ID"
      value={search}
      onChange={event => setSearch(event.target.value)}
    />
  );

  return (
    <div className="flex min-h-0 min-w-0 flex-col gap-2">
      {showSubscriptionNote && (
        <p className="text-muted-foreground hidden text-xs pointer-coarse:block">
          {subscriptionNote}
        </p>
      )}
      {compact ? (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <h3 className="text-sm font-medium">Supported models</h3>
          {filter}
        </div>
      ) : (
        filter
      )}
      {/* Contain the absolute screen-reader labels here, and let the key form own its scroll. */}
      <div
        className={cn(
          'relative rounded-md border',
          !compact && 'min-h-0 max-h-[55dvh] overflow-auto'
        )}
      >
        <Table
          aria-label="Models and cost tracking"
          className="table-fixed [&_td]:px-2 [&_td]:py-1.5 [&_th]:h-8 [&_th]:px-2 [&_tr]:h-8"
        >
          <TableHeader className="bg-card sticky top-0">
            <TableRow>
              <TableHead scope="col">Model</TableHead>
              {showAvailability && (
                <TableHead scope="col" className="w-18 text-center sm:w-24">
                  Available
                </TableHead>
              )}
              <TableHead scope="col" className="w-18 text-center whitespace-normal sm:w-28">
                Cost tracking
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map(({ id, name, costTracking, available }) => (
              <TableRow key={`${id}:${name}`}>
                <TableCell>
                  <div className="flex flex-wrap items-baseline gap-x-2 text-xs wrap-anywhere sm:text-sm">
                    {name !== id && <span>{name}</span>}
                    <code className="text-muted-foreground text-xs">{id}</code>
                  </div>
                </TableCell>
                {showAvailability && (
                  <TableCell>
                    <ModelIndicator
                      value={available ?? null}
                      label={
                        available == null
                          ? 'Availability unknown'
                          : available
                            ? 'Available'
                            : 'Not available'
                      }
                    />
                  </TableCell>
                )}
                <TableCell>
                  {subscription && !costTracking ? (
                    <SubscriptionIndicator />
                  ) : (
                    <ModelIndicator
                      value={costTracking || null}
                      label={costTracking ? 'Cost tracking supported' : 'Cost tracking unavailable'}
                    />
                  )}
                </TableCell>
              </TableRow>
            ))}
            {!rows.length && (
              <TableRow>
                <TableCell
                  colSpan={showAvailability ? 3 : 2}
                  className="text-muted-foreground text-center"
                >
                  {models.length ? 'No matching models' : 'No models available'}
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </div>
      {compact && matches.length > keyPreviewRows && (
        <button
          type="button"
          className="text-muted-foreground hover:text-foreground focus-visible:ring-ring pointer-coarse:min-h-11 w-fit rounded-sm text-xs underline underline-offset-4 focus-visible:ring-2 focus-visible:outline-none"
          aria-expanded={expanded}
          onClick={() => setExpanded(value => !value)}
        >
          {expanded ? 'Show fewer models' : `Show all ${matches.length} models`}
        </button>
      )}
    </div>
  );
});

function ModelsDialog({
  title,
  label,
  note,
  children,
}: {
  title: string;
  label: string;
  note?: string;
  children: ReactNode;
}) {
  return (
    <Dialog>
      <DialogTrigger className="text-muted-foreground hover:text-foreground focus-visible:ring-ring pointer-coarse:min-h-11 inline-flex w-fit items-center gap-1.5 rounded-sm text-sm underline underline-offset-4 focus-visible:ring-2 focus-visible:outline-none">
        <Table2 aria-hidden className="size-4" />
        {label}
      </DialogTrigger>
      <DialogContent className="max-h-[calc(100dvh-2rem)] max-w-2xl grid-rows-[auto_minmax(0,1fr)] gap-3 p-4">
        <DialogHeader className="text-left">
          <DialogTitle className="pr-8 wrap-anywhere">{title}</DialogTitle>
          <DialogDescription className="text-xs">
            {note && `${note} `}
            {costTrackingDisclaimer}
          </DialogDescription>
        </DialogHeader>
        {children}
      </DialogContent>
    </Dialog>
  );
}

export function KeyModelsDialog({
  provider,
  models,
  subscription,
}: {
  provider: string;
  models: ByokModel[];
  subscription: boolean;
}) {
  if (!models.length) return null;
  return (
    <ModelsDialog
      title={`${provider} models`}
      label={`${models.length} supported model${models.length === 1 ? '' : 's'}`}
    >
      <ByokModelsTable models={models} subscription={subscription} />
    </ModelsDialog>
  );
}

type Connection = 'chatgpt' | 'claude';

function ConnectionModels({ connection }: { connection: Connection }) {
  const trpc = useTRPC();
  const { data, isError, refetch } = useQuery(
    trpc.byok.listConnectionModels.queryOptions({ connection })
  );
  if (data) return <ByokModelsTable models={data} subscription={connection === 'chatgpt'} />;
  if (isError)
    return (
      <p role="alert">
        Could not load models.{' '}
        <button type="button" className="underline" onClick={() => void refetch()}>
          Try again
        </button>
      </p>
    );
  return (
    <p role="status" className="text-muted-foreground">
      Loading models…
    </p>
  );
}

export function ConnectionModelsDialog({ connection }: { connection: Connection }) {
  const chatGpt = connection === 'chatgpt';
  return (
    <ModelsDialog
      title={chatGpt ? 'ChatGPT subscription models' : 'Claude linked billing models'}
      label="View models"
      note={
        chatGpt
          ? 'Responses API only. Access depends on your plan.'
          : 'Messages API only. Access depends on your Claude organization.'
      }
    >
      <ConnectionModels connection={connection} />
    </ModelsDialog>
  );
}
