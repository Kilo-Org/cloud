'use client';

import {
  AutoRouterSchema,
  AutoRoutingModeSchema,
  CUSTOM_ROUTER_SLUG_PATTERN,
  DEFAULT_AUTO_ROUTER,
  DEFAULT_AUTO_ROUTING_MODE,
  MAX_CUSTOM_ROUTER_ENTRIES,
  MAX_CUSTOM_ROUTER_NAME_LENGTH,
  RESERVED_USER_CUSTOM_ROUTER_SLUG,
  customRouterEntryKey,
  customRouterModelId,
  isVirtualAutoModelId,
  suggestMeasuredAs,
  type AutoRouter,
  type AutoRoutingMode,
  type CustomRouterEntry,
  type OwnerType,
  type CustomRouterSummary,
} from '@kilocode/auto-routing-contracts';
import { isDirectByokModelId } from '@kilocode/worker-utils/direct-byok-model';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Trash2 } from 'lucide-react';
import React, { useId, useMemo, useRef, useState } from 'react';
import { ModelCombobox, type ModelOption } from '@/components/shared/ModelCombobox';
import { modelNameWithRetirement } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/retirement';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { adminFetch } from '@/lib/admin/admin-fetch';
import { useModelSelectorList } from '@/lib/hooks/use-openrouter-models';
import { useTRPC } from '@/lib/trpc/utils';
import { benchmarkRequestErrorCopy, blockedModelCopy } from './benchmark-display';
import {
  BASE_ROUTER_OPTIONS,
  MODE_OPTIONS,
  customRouterItemEndpoint,
  customRoutersEndpoint,
  entryLabel,
  fetchPlatformMeasurements,
  readCustomRouterResponse,
} from './custom-router-display';

type Draft = {
  name: string;
  slug: string;
  baseRouter: AutoRouter;
  mode: AutoRoutingMode;
  entries: CustomRouterEntry[];
  defaultEntryKey: string | null;
};

function initialDraft(router: CustomRouterSummary | undefined): Draft {
  if (!router) {
    return {
      name: '',
      slug: '',
      baseRouter: DEFAULT_AUTO_ROUTER,
      mode: DEFAULT_AUTO_ROUTING_MODE,
      entries: [],
      defaultEntryKey: null,
    };
  }
  return {
    name: router.name,
    slug: router.slug,
    baseRouter: router.baseRouter,
    mode: router.mode,
    entries: router.entries.map(item => item.entry),
    defaultEntryKey: router.defaultEntryKey,
  };
}

export function slugError(scope: OwnerType, slug: string): string | null {
  if (!CUSTOM_ROUTER_SLUG_PATTERN.test(slug)) {
    return 'Use 1–40 lowercase letters, digits, or hyphens. Start and end with a letter or digit.';
  }
  if (scope === 'user' && slug === RESERVED_USER_CUSTOM_ROUTER_SLUG) {
    return `The slug ${RESERVED_USER_CUSTOM_ROUTER_SLUG} is reserved for organization routers.`;
  }
  return null;
}

type Props = {
  scope: OwnerType;
  organizationId: string | undefined;
  router: CustomRouterSummary | undefined;
  onClose: () => void;
  onSaved: (router: CustomRouterSummary) => void;
};

export function CustomRouterDialog({ scope, organizationId, router, onClose, onSaved }: Props) {
  const idPrefix = useId();
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState<Draft>(() => initialDraft(router));
  const [addModelId, setAddModelId] = useState<string | undefined>();
  const [addFailure, setAddFailure] = useState<string | null>(null);
  const [checkingAdd, setCheckingAdd] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const openerRef = useRef<HTMLElement | null>(null);
  const modelsQuery = useModelSelectorList(organizationId);
  const measurementsQuery = useQuery({
    queryKey: [
      'auto-routing-platform-measurements',
      draft.baseRouter,
      organizationId ?? 'personal',
    ],
    queryFn: () => fetchPlatformMeasurements(draft.baseRouter, organizationId),
  });
  const measuredModels = useMemo(
    () => measurementsQuery.data?.models.map(item => item.model) ?? [],
    [measurementsQuery.data]
  );
  const measurementOptions = useMemo<ModelOption[]>(
    () =>
      measuredModels.map(model => ({
        id: model,
        name: model,
      })),
    [measuredModels]
  );

  const entryKeys = useMemo(
    () => new Set(draft.entries.map(customRouterEntryKey)),
    [draft.entries]
  );
  const modelOptions = useMemo<ModelOption[]>(
    () =>
      (modelsQuery.data?.data ?? [])
        .filter(
          model =>
            !isVirtualAutoModelId(model.id) &&
            !model.isCustomLlm &&
            !entryKeys.has(customRouterEntryKey({ kind: 'gateway', model: model.id }))
        )
        .map(model => ({
          id: model.id,
          name: modelNameWithRetirement(model),
          isFree: model.isFree,
          mayTrainOnYourPrompts: model.mayTrainOnYourPrompts,
          hasUserByokAvailable: model.hasUserByokAvailable,
        })),
    [modelsQuery.data, entryKeys]
  );

  const saveMutation = useMutation({
    mutationFn: async (): Promise<CustomRouterSummary> => {
      const fields = {
        name: draft.name.trim(),
        baseRouter: draft.baseRouter,
        mode: draft.mode,
        entries: draft.entries,
        defaultEntryKey: draft.defaultEntryKey,
      };
      const entriesChanged =
        router !== undefined &&
        (draft.entries.length !== router.entries.length ||
          draft.entries.some(
            (entry, index) =>
              customRouterEntryKey(entry) !== router.entries[index]?.key ||
              entry.measuredAs !== router.entries[index]?.entry.measuredAs
          ));
      const patch = router
        ? {
            name: fields.name,
            ...(draft.baseRouter !== router.baseRouter ? { baseRouter: draft.baseRouter } : {}),
            ...(draft.mode !== router.mode ? { mode: draft.mode } : {}),
            ...(entriesChanged ? { entries: draft.entries } : {}),
            ...(entriesChanged || draft.defaultEntryKey !== router.defaultEntryKey
              ? { defaultEntryKey: draft.defaultEntryKey }
              : {}),
          }
        : fields;
      const response = router
        ? await adminFetch(customRouterItemEndpoint(router.scope, router.slug, organizationId), {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(patch),
          })
        : await adminFetch(customRoutersEndpoint(organizationId), {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ ...fields, scope, slug: draft.slug }),
          });
      return readCustomRouterResponse(response);
    },
    onSuccess: onSaved,
  });

  const nameError = draft.name.trim() ? null : 'Enter a name.';
  const currentSlugError = router ? null : slugError(scope, draft.slug);
  const entriesError = draft.entries.length === 0 ? 'Add at least one model.' : null;
  const canSave = !nameError && !currentSlugError && !entriesError && draft.defaultEntryKey;
  const atEntryLimit = draft.entries.length >= MAX_CUSTOM_ROUTER_ENTRIES;
  const pending = saveMutation.isPending;

  /**
   * A permanently failed pair cannot enter a pool. The lookup is read-only and
   * never admits a benchmark; a transport failure refuses the add rather than
   * letting an unchecked model in, and the same click retries safely.
   */
  const addModel = async () => {
    if (!addModelId || atEntryLimit || checkingAdd) return;
    setAddFailure(null);
    setCheckingAdd(true);
    let blockedCopy: string | null = null;
    try {
      const result = await queryClient.fetchQuery(
        trpc.customRouterBenchmarks.blockedModels.queryOptions({
          models: [addModelId],
          baseRouter: draft.baseRouter,
          organizationId,
        })
      );
      if (result.blocked.length > 0) blockedCopy = result.blocked.map(blockedModelCopy).join(' ');
    } catch (error) {
      const failure = benchmarkRequestErrorCopy(error);
      setAddFailure(`${failure.title}. ${failure.description}`);
      return;
    } finally {
      setCheckingAdd(false);
    }
    if (blockedCopy !== null) {
      setAddFailure(blockedCopy);
      return;
    }
    const entry: CustomRouterEntry = { kind: 'gateway', model: addModelId };
    setDraft(current => ({
      ...current,
      entries: [...current.entries, entry],
      defaultEntryKey: current.defaultEntryKey ?? customRouterEntryKey(entry),
    }));
    setAddModelId(undefined);
  };

  const removeEntry = (key: string) => {
    setDraft(current => {
      const entries = current.entries.filter(entry => customRouterEntryKey(entry) !== key);
      const first = entries[0];
      return {
        ...current,
        entries,
        defaultEntryKey:
          current.defaultEntryKey === key
            ? first
              ? customRouterEntryKey(first)
              : null
            : current.defaultEntryKey,
      };
    });
  };

  const setMeasuredAs = (key: string, measuredAs: string | undefined) => {
    setDraft(current => ({
      ...current,
      entries: current.entries.map(entry => {
        if (customRouterEntryKey(entry) !== key) return entry;
        const updatedEntry = { ...entry };
        if (measuredAs) updatedEntry.measuredAs = measuredAs;
        else delete updatedEntry.measuredAs;
        return updatedEntry;
      }),
    }));
  };

  const handleSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    setSubmitted(true);
    if (canSave) saveMutation.mutate();
  };

  const fieldId = (name: string) => `${idPrefix}-${name}`;
  const modelIdPreview = draft.slug ? customRouterModelId(scope, draft.slug) : null;

  return (
    <Dialog open onOpenChange={open => (!open && !pending ? onClose() : undefined)}>
      <DialogContent
        className="max-h-[90vh] overflow-y-auto sm:max-w-2xl"
        onOpenAutoFocus={() => {
          const active = document.activeElement;
          if (
            active &&
            active !== document.body &&
            active !== document.documentElement &&
            typeof (active as HTMLElement).focus === 'function'
          ) {
            openerRef.current = active as HTMLElement;
          }
        }}
        onCloseAutoFocus={event => {
          const opener = openerRef.current;
          openerRef.current = null;
          if (
            !opener ||
            !opener.isConnected ||
            opener === document.body ||
            opener === document.documentElement ||
            Boolean((opener as { disabled?: unknown }).disabled)
          ) {
            return;
          }
          event.preventDefault();
          opener.focus();
        }}
      >
        <form onSubmit={handleSubmit} className="space-y-6" noValidate>
          <DialogHeader>
            <DialogTitle>{router ? `Edit ${router.name}` : 'Create custom router'}</DialogTitle>
            <DialogDescription>
              A custom router picks a model from its pool for each request. Use its model ID like
              any other model.
            </DialogDescription>
          </DialogHeader>

          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-2">
              <Label htmlFor={fieldId('name')}>Name</Label>
              <Input
                id={fieldId('name')}
                value={draft.name}
                maxLength={MAX_CUSTOM_ROUTER_NAME_LENGTH}
                disabled={pending}
                aria-describedby={submitted && nameError ? fieldId('name-error') : undefined}
                aria-invalid={submitted && nameError ? true : undefined}
                onChange={event => setDraft(current => ({ ...current, name: event.target.value }))}
              />
              {submitted && nameError ? (
                <p id={fieldId('name-error')} role="alert" className="text-destructive text-sm">
                  {nameError}
                </p>
              ) : null}
            </div>
            <div className="space-y-2">
              <Label htmlFor={fieldId('slug')}>Slug</Label>
              <Input
                id={fieldId('slug')}
                value={draft.slug}
                disabled={pending || router !== undefined}
                className="font-mono"
                aria-describedby={
                  submitted && currentSlugError
                    ? `${fieldId('slug-help')} ${fieldId('slug-error')}`
                    : fieldId('slug-help')
                }
                aria-invalid={submitted && currentSlugError ? true : undefined}
                onChange={event =>
                  setDraft(current => ({ ...current, slug: event.target.value.toLowerCase() }))
                }
              />
              <p id={fieldId('slug-help')} className="text-muted-foreground text-xs">
                {router
                  ? 'The slug is part of the model ID and cannot change.'
                  : modelIdPreview
                    ? `Model ID: ${modelIdPreview}`
                    : 'The slug becomes part of the model ID.'}
              </p>
              {submitted && currentSlugError ? (
                <p id={fieldId('slug-error')} role="alert" className="text-destructive text-sm">
                  {currentSlugError}
                </p>
              ) : null}
            </div>
            <div className="space-y-2">
              <Label htmlFor={fieldId('base')}>Benchmark difficulty</Label>
              <Select
                value={draft.baseRouter}
                disabled={pending}
                onValueChange={value => {
                  setDraft(current => ({ ...current, baseRouter: AutoRouterSchema.parse(value) }));
                  setAddFailure(null);
                }}
              >
                <SelectTrigger id={fieldId('base')} aria-describedby={fieldId('base-help')}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {BASE_ROUTER_OPTIONS.map(option => (
                    <SelectItem key={option.value} value={option.value}>
                      {option.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <p id={fieldId('base-help')} className="text-muted-foreground text-xs">
                Uses the Efficient or Frontier benchmark dataset and routing thresholds. Does not
                change this router&apos;s mode or model pool.
              </p>
            </div>
            <div className="space-y-2">
              <Label htmlFor={fieldId('mode')}>Routing mode</Label>
              <Select
                value={draft.mode}
                disabled={pending}
                onValueChange={value =>
                  setDraft(current => ({ ...current, mode: AutoRoutingModeSchema.parse(value) }))
                }
              >
                <SelectTrigger id={fieldId('mode')}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {MODE_OPTIONS.map(option => (
                    <SelectItem key={option.value} value={option.value}>
                      {option.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <p className="text-muted-foreground text-xs">
                Only applies to this custom router, independently of the platform routing mode.
              </p>
            </div>
          </div>

          <div className="space-y-3">
            <div>
              <h3 className="text-sm font-medium">Model pool</h3>
              <p className="text-muted-foreground text-sm">
                Up to {MAX_CUSTOM_ROUTER_ENTRIES} models. Add local and other client models with{' '}
                <code className="font-mono">kilo auto router add</code> in the CLI.
              </p>
            </div>
            {draft.entries.length > 0 ? (
              <ul className="space-y-2">
                {draft.entries.map(entry => {
                  const key = customRouterEntryKey(entry);
                  const canLink =
                    entry.kind === 'client' ||
                    entry.measuredAs !== undefined ||
                    isDirectByokModelId(entry.model);
                  const suggestion = canLink
                    ? suggestMeasuredAs(
                        {
                          provider: entry.kind === 'client' ? entry.provider : null,
                          model: entry.model,
                        },
                        measuredModels
                      )
                    : null;
                  const linkOptions =
                    entry.measuredAs && !measuredModels.includes(entry.measuredAs)
                      ? [{ id: entry.measuredAs, name: entry.measuredAs }, ...measurementOptions]
                      : measurementOptions;
                  return (
                    <li key={key} className="bg-card space-y-3 rounded-md border px-3 py-2">
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex min-w-0 flex-wrap items-center gap-2">
                          <span className="truncate font-mono text-sm">{entryLabel(entry)}</span>
                          {entry.kind === 'client' ? (
                            <Badge variant="secondary">Client</Badge>
                          ) : null}
                          {entry.measuredAs ? (
                            <Badge
                              variant="outline"
                              className="max-w-full whitespace-normal break-all"
                            >
                              Linked to {entry.measuredAs}
                            </Badge>
                          ) : null}
                        </div>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          className="size-8 shrink-0"
                          disabled={pending}
                          aria-label={`Remove ${entryLabel(entry)} from pool`}
                          onClick={() => removeEntry(key)}
                        >
                          <Trash2 className="size-4" aria-hidden />
                        </Button>
                      </div>
                      {canLink ? (
                        <div className="space-y-2">
                          <p className="text-muted-foreground text-xs">
                            Link this entry to a platform model to reuse its benchmark measurements.
                            Linking does not change which model handles requests.
                          </p>
                          {!entry.measuredAs && suggestion ? (
                            <div className="flex flex-wrap items-center gap-2 text-sm">
                              <span className="break-all">Suggested: {suggestion}</span>
                              <Button
                                type="button"
                                variant="secondary"
                                size="sm"
                                disabled={pending}
                                onClick={() => setMeasuredAs(key, suggestion)}
                              >
                                Confirm link
                              </Button>
                            </div>
                          ) : null}
                          <ModelCombobox
                            id={fieldId(`measurement-${key}`)}
                            label={`Platform measurement for ${entryLabel(entry)}`}
                            models={linkOptions}
                            value={entry.measuredAs}
                            onValueChange={value => setMeasuredAs(key, value)}
                            isLoading={measurementsQuery.isLoading}
                            loadingText="Loading platform measurements..."
                            emptyStateText="No platform measurements available"
                            placeholder="Choose a platform model"
                            disabled={pending || measurementsQuery.isError}
                            modal
                          />
                          {entry.measuredAs ? (
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              disabled={pending}
                              onClick={() => setMeasuredAs(key, undefined)}
                            >
                              Clear link
                            </Button>
                          ) : null}
                          {measurementsQuery.isError ? (
                            <div role="alert" className="text-destructive text-sm">
                              Could not load platform measurements. Existing links are unchanged.
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                onClick={() => void measurementsQuery.refetch()}
                              >
                                Retry measurements
                              </Button>
                            </div>
                          ) : null}
                        </div>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            ) : (
              <p
                className="bg-muted/30 text-muted-foreground rounded-md border border-dashed p-4 text-sm"
                role="status"
              >
                No models yet. Add the first model to the pool.
              </p>
            )}
            {submitted && entriesError ? (
              <p id={fieldId('entries-error')} role="alert" className="text-destructive text-sm">
                {entriesError}
              </p>
            ) : null}
            <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
              <div className="min-w-0 flex-1">
                <ModelCombobox
                  id={fieldId('add-model')}
                  label="Add model"
                  models={modelOptions}
                  value={addModelId}
                  onValueChange={value => {
                    setAddModelId(value);
                    setAddFailure(null);
                  }}
                  isLoading={modelsQuery.isLoading}
                  disabled={pending || atEntryLimit}
                  modal
                />
              </div>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                className="sm:mb-0.5"
                disabled={pending || !addModelId || atEntryLimit || checkingAdd}
                onClick={() => void addModel()}
              >
                {checkingAdd ? 'Checking model…' : 'Add model'}
              </Button>
            </div>
            {addFailure !== null ? (
              <div role="alert" className="text-destructive text-sm">
                {addFailure}
              </div>
            ) : null}
          </div>

          <div className="space-y-2">
            <Label htmlFor={fieldId('default')}>Default model</Label>
            <Select
              value={draft.defaultEntryKey ?? undefined}
              disabled={pending || draft.entries.length === 0}
              onValueChange={value => setDraft(current => ({ ...current, defaultEntryKey: value }))}
            >
              <SelectTrigger id={fieldId('default')} aria-describedby={fieldId('default-help')}>
                <SelectValue placeholder="Choose a pool model" />
              </SelectTrigger>
              <SelectContent>
                {draft.entries.map(entry => (
                  <SelectItem key={customRouterEntryKey(entry)} value={customRouterEntryKey(entry)}>
                    {entryLabel(entry)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <p id={fieldId('default-help')} className="text-muted-foreground text-xs">
              Used when the router cannot decide.
            </p>
          </div>

          {saveMutation.error ? (
            <Alert variant="destructive">
              <AlertTitle>Could not save the router</AlertTitle>
              <AlertDescription>{saveMutation.error.message}</AlertDescription>
            </Alert>
          ) : null}

          <DialogFooter className="gap-2">
            <Button type="button" variant="outline" disabled={pending} onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={pending}>
              {pending ? 'Saving router…' : router ? 'Save router' : 'Create router'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
