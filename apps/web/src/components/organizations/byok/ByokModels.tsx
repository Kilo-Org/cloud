'use client';

import React, { useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Table2, TriangleAlert } from 'lucide-react';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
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

const trackingLabels = {
  reported: 'Provider-reported',
  estimated: 'Estimate available',
  'if-reported': 'Only if reported',
  unavailable: 'Unavailable',
} satisfies Record<ByokModel['costTracking'], string>;

const disclaimer =
  'Cost tracking is best effort. Kilo uses provider-reported costs or estimates based on token usage when rates are available. Your bill may differ.';

export function ByokModelsTable({
  models,
  compact = false,
}: {
  models: ByokModel[];
  compact?: boolean;
}) {
  const [search, setSearch] = useState('');
  const query = search.trim().toLowerCase();
  const rows = models.filter(({ name, id }) => `${name} ${id}`.toLowerCase().includes(query));
  const warnings = models.some(model => model.warning);

  return (
    <div className="min-w-0 space-y-3">
      {compact && <p className="text-muted-foreground text-xs">{disclaimer}</p>}
      {models.length > 8 && (
        <Input
          type="search"
          aria-label="Filter models"
          placeholder="Filter by name or model ID"
          value={search}
          onChange={event => setSearch(event.target.value)}
        />
      )}
      <div className={`overflow-auto rounded-md border ${compact ? 'max-h-48' : 'max-h-[55dvh]'}`}>
        <Table
          aria-label="Models and cost tracking"
          className="table-fixed max-sm:block max-sm:[&_tr]:grid max-sm:[&_tr]:grid-cols-[minmax(0,1fr)_7rem] max-sm:[&_tr]:items-center"
        >
          <TableHeader className="bg-card sticky top-0 max-sm:block">
            <TableRow className="h-9 max-sm:[&_th]:flex max-sm:[&_th]:items-center">
              <TableHead scope="col" className="h-9">
                Model
              </TableHead>
              <TableHead scope="col" className="h-9 whitespace-normal sm:w-40">
                Cost tracking
              </TableHead>
              {warnings && (
                <TableHead scope="col" className="h-9 w-[33%] max-sm:sr-only">
                  Warning
                </TableHead>
              )}
            </TableRow>
          </TableHeader>
          <TableBody className="max-sm:block">
            {rows.map(({ id, name, costTracking, warning }) => (
              <TableRow key={`${id}:${name}`} className="h-auto text-xs sm:text-sm">
                <TableCell className="py-2 wrap-anywhere">
                  {name !== id && <div>{name}</div>}
                  <code className="text-muted-foreground text-xs">{id}</code>
                </TableCell>
                <TableCell className="py-2 wrap-anywhere">{trackingLabels[costTracking]}</TableCell>
                {warnings && (
                  <TableCell className="py-2 wrap-anywhere max-sm:col-span-2 max-sm:pt-0 max-sm:empty:hidden">
                    {warning ? (
                      <span className="flex items-start gap-1.5 text-xs">
                        <TriangleAlert aria-hidden className="size-4 shrink-0 text-amber-500" />
                        {warning}
                      </span>
                    ) : (
                      <span className="text-muted-foreground hidden sm:inline">—</span>
                    )}
                  </TableCell>
                )}
              </TableRow>
            ))}
            {!rows.length && (
              <TableRow>
                <TableCell
                  colSpan={warnings ? 3 : 2}
                  className="text-muted-foreground col-span-2 text-center"
                >
                  {models.length ? 'No matching models' : 'No models available'}
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </div>
    </div>
  );
}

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
      <DialogContent className="max-h-[calc(100dvh-2rem)] max-w-3xl overflow-y-auto p-4 sm:p-6">
        <DialogHeader className="text-left">
          <DialogTitle className="pr-8 wrap-anywhere">{title}</DialogTitle>
          <DialogDescription>
            {note && `${note} `}
            {disclaimer}
          </DialogDescription>
        </DialogHeader>
        {children}
      </DialogContent>
    </Dialog>
  );
}

export function KeyModelsDialog({ provider, models }: { provider: string; models: ByokModel[] }) {
  if (!models.length) return null;
  return (
    <ModelsDialog
      title={`${provider} models`}
      label={`${models.length} supported model${models.length === 1 ? '' : 's'}`}
    >
      <ByokModelsTable models={models} />
    </ModelsDialog>
  );
}

type Connection = 'chatgpt' | 'claude';

function ConnectionModels({ connection }: { connection: Connection }) {
  const trpc = useTRPC();
  const { data, isError, refetch } = useQuery(
    trpc.byok.listConnectionModels.queryOptions({ connection })
  );
  if (data) return <ByokModelsTable models={data} />;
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
          ? 'Only Responses API requests can use ChatGPT. Access depends on your plan.'
          : 'Only Messages API requests can use linked billing. Access depends on your Claude API organization.'
      }
    >
      <ConnectionModels connection={connection} />
    </ModelsDialog>
  );
}
