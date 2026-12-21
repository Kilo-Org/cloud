'use client';

import React, { useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Check, Minus, Table2, X } from 'lucide-react';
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

const disclaimer = 'Cost tracking is best effort and may differ from your bill.';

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
  const showAvailability = models.some(model => model.available !== undefined);

  return (
    <div className="min-w-0 space-y-2">
      {compact && <p className="text-muted-foreground text-xs">{disclaimer}</p>}
      {(models.length > 8 || search.length > 0) && (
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
                  <ModelIndicator
                    value={costTracking || null}
                    label={costTracking ? 'Cost tracking supported' : 'Cost tracking unavailable'}
                  />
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
      <DialogContent className="max-h-[calc(100dvh-2rem)] max-w-2xl gap-3 overflow-y-auto p-4">
        <DialogHeader className="text-left">
          <DialogTitle className="pr-8 wrap-anywhere">{title}</DialogTitle>
          <DialogDescription className="text-xs">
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
          ? 'Responses API only. Access depends on your plan.'
          : 'Messages API only. Access depends on your Claude organization.'
      }
    >
      <ConnectionModels connection={connection} />
    </ModelsDialog>
  );
}
