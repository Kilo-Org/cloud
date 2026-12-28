'use client';

import { useCallback, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { inferRouterOutputs } from '@trpc/server';
import { useTRPC } from '@/lib/trpc/utils';
import type { RootRouter } from '@/routers/root-router';
import { modelNameWithRetirement } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/retirement';
import { useModelSelectorList } from '@/lib/hooks/use-openrouter-models';
import { CLOUD_AGENT_METADATA_STALE_TIME } from '@/lib/cloud-agent/constants';
import { ModelCombobox, type ModelOption } from '@/components/shared/ModelCombobox';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Label } from '@/components/ui/label';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { DIRECT_BYOK_PROVIDERS_META } from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok/direct-byok-meta';
import { API_KIND_LABELS, isApiKind, type ApiKind } from '@/lib/api-kind-labels';
import { byokKeyLabel } from '@/lib/byok/provider-names';
import { isByokPrivateProviderId } from '@kilocode/db/schema-types';
import { cn } from '@/lib/utils';
import { byokCardContentClass } from './ByokConnections';

type ByokRoutingPreview = inferRouterOutputs<RootRouter>['byok']['previewRouting'];
type RouteStep = Extract<ByokRoutingPreview, { kind: 'routes' }>['steps'][number];

const API_KINDS = Object.keys(API_KIND_LABELS).filter(isApiKind);

const GATEWAY_NAMES = { vercel: 'Vercel AI Gateway', openrouter: 'OpenRouter' } as const;

const MODEL_CATALOG_CACHE_OPTIONS = {
  staleTime: CLOUD_AGENT_METADATA_STALE_TIME,
  gcTime: CLOUD_AGENT_METADATA_STALE_TIME,
};

/** Whether picker intent has requested the routing preview's model catalog. */
export function shouldLoadRoutingPreviewModelCatalog(requested: boolean) {
  return requested;
}

// Provider model IDs such as `synthetic/...` route straight to their provider, not through this list.
const DIRECT_BYOK_MODEL_PREFIXES = Object.keys(DIRECT_BYOK_PROVIDERS_META).map(id => `${id}/`);

/** Whether the preview can route `modelId`; direct provider and private provider ids are not routed by it. */
export function isRoutingPreviewModelId(modelId: string) {
  if (DIRECT_BYOK_MODEL_PREFIXES.some(prefix => modelId.startsWith(prefix))) return false;
  return !isByokPrivateProviderId(modelId.slice(0, Math.max(0, modelId.indexOf('/'))));
}

function formatApiKinds(apiKinds: readonly ApiKind[]) {
  return apiKinds.map(apiKind => API_KIND_LABELS[apiKind]).join(' and ');
}

type StepDescription = { title: string; detail: string };

/** A provider key, or an organization's private provider, which is named by its own name. */
function keyTitle(providerId: string, getProviderName: (providerId: string) => string) {
  const name = getProviderName(providerId);
  return isByokPrivateProviderId(providerId) ? `${name} private provider` : byokKeyLabel([name]);
}

export function describeRouteStep(
  step: RouteStep,
  getProviderName: (providerId: string) => string,
  isOrganization: boolean
): StepDescription {
  const description = describeStepReason(step, getProviderName, isOrganization);
  // An allowed fallback is tried only when the routes above cannot serve, so its own detail stays.
  const keepsDetail = step.route === 'kilo' && step.byokFallback === 'allowed';
  return step.outcome === 'unreached' && !keepsDetail
    ? { title: description.title, detail: 'Not tried: a route above serves this model.' }
    : description;
}

const FALLBACK_OFF_DETAIL =
  'Falling back to Kilo credits is off, so the request fails if the routes above cannot serve it.';

/**
 * Whether no route above step `index` serves the request, so a Kilo route that is refused or cannot
 * serve the API is where it fails.
 */
export function failsAtStep(steps: readonly RouteStep[], index: number) {
  const step = steps[index];
  return (
    step?.route === 'kilo' &&
    (step.byokFallback === 'refused' || !step.servesApiKind) &&
    step.outcome === 'skipped' &&
    !steps.slice(0, index).some(earlier => earlier.outcome === 'used')
  );
}

function describeStepReason(
  step: RouteStep,
  getProviderName: (providerId: string) => string,
  isOrganization: boolean
): StepDescription {
  switch (step.route) {
    case 'direct-byok': {
      const isPrivateProvider = isByokPrivateProviderId(step.providerId);
      const title = keyTitle(step.providerId, getProviderName);
      const holder = isPrivateProvider ? 'private provider' : 'key';
      switch (step.reason) {
        case 'serves':
          return { title, detail: 'Serves this model with Kilo catalog model IDs.' };
        case 'unsupported-api-kind':
          return {
            title,
            detail: `Skipped: the ${isPrivateProvider ? 'private provider' : 'provider'} serves this model over ${formatApiKinds(step.supportedApiKinds)} only.`,
          };
        case 'disabled':
          return { title, detail: `Skipped: the ${holder} is disabled.` };
        case 'not-catalog-mode':
          return {
            title,
            detail: isPrivateProvider
              ? 'Skipped: the private provider serves this model under its own model ID. Turn on Kilo catalog model IDs for the private provider or this model to use it.'
              : 'Skipped: the key uses provider model IDs. Turn on Kilo catalog model IDs to use it for this model.',
          };
      }
      break;
    }
    case 'chatgpt':
      if (step.outcome === 'skipped') {
        return {
          title: 'Sign in with ChatGPT',
          detail: 'Skipped: ChatGPT connections require the Responses API.',
        };
      }
      return {
        title: 'Sign in with ChatGPT',
        detail: isOrganization
          ? 'Used when the member sending the request has connected ChatGPT for this organization.'
          : 'Used when your ChatGPT connection is active.',
      };
    case 'vercel-byok': {
      const title = `${byokKeyLabel(step.providerIds.map(getProviderName))} via Vercel AI Gateway`;
      if (step.reason === 'disabled') return { title, detail: 'Skipped: the key is disabled.' };
      return { title, detail: 'Serves this model with the key.' };
    }
    case 'gateway-byok': {
      const title = byokKeyLabel([getProviderName(step.providerId)]);
      switch (step.reason) {
        case 'serves':
          return { title, detail: 'Serves this model through your gateway account.' };
        case 'disabled':
          return { title, detail: 'Skipped: the key is disabled.' };
        case 'model-unavailable':
          return { title, detail: 'Skipped: this gateway does not offer the model.' };
        case 'provider-settings':
          return { title, detail: 'Skipped: Vercel AI Gateway cannot serve this model.' };
      }
      break;
    }
    case 'unsupported-api-kind': {
      const served = `The ${keyTitle(step.providerId, getProviderName)} serves this model over ${formatApiKinds(step.supportedApiKinds)} only.`;
      return step.outcome === 'skipped'
        ? {
            title: 'API not supported by the key',
            detail: `${served} Falling back to Kilo credits is on, so the request continues on Kilo's route instead of failing.`,
          }
        : {
            title: 'Request fails',
            detail: step.kiloServesApiKind
              ? `${served} Falling back to Kilo credits is off, so the request fails instead of using Kilo credits.`
              : `${served} Kilo's gateways do not serve this API either, so the request fails.`,
          };
    }
    case 'kilo': {
      const gateway = GATEWAY_NAMES[step.gateway];
      if (!step.servesApiKind) {
        return {
          title: 'Kilo credits not used',
          detail: `${gateway} does not serve this API, so the request fails if the routes above cannot serve it.`,
        };
      }
      switch (step.byokFallback) {
        case 'none':
          return { title: `Kilo via ${gateway}`, detail: 'Paid with Kilo credits.' };
        case 'allowed':
          return {
            title: `Kilo via ${gateway}`,
            detail:
              'Used only when the BYOK routes above cannot serve the request, including when they fail or are rate limited. Paid with Kilo credits.',
          };
        case 'refused':
          return step.outcome === 'used'
            ? {
                title: `Kilo via ${gateway}`,
                detail:
                  'Used when there is no ChatGPT connection, or it is turned off. A connection that is on but cannot serve the request fails it instead, because falling back to Kilo credits is off. Paid with Kilo credits.',
              }
            : { title: 'Kilo credits not used', detail: FALLBACK_OFF_DETAIL };
      }
    }
  }
}

function OutcomeBadge({ step, fails }: { step: RouteStep; fails: boolean }) {
  if (fails || (step.route === 'unsupported-api-kind' && step.outcome === 'used')) {
    return <Badge variant="destructive">Fails</Badge>;
  }
  if (step.route === 'kilo' && step.byokFallback === 'allowed' && step.outcome === 'unreached') {
    return <Badge variant="secondary">Fallback</Badge>;
  }
  switch (step.outcome) {
    case 'used':
      return <Badge variant="new">Used</Badge>;
    case 'skipped':
      return <Badge variant="outline">Skipped</Badge>;
    case 'unreached':
      return <Badge variant="secondary">Not tried</Badge>;
    case 'conditional':
      return <Badge variant="beta">If connected</Badge>;
  }
}

function RouteList({
  preview,
  getProviderName,
  isOrganization,
}: {
  preview: ByokRoutingPreview;
  getProviderName: (providerId: string) => string;
  isOrganization: boolean;
}) {
  if (preview.kind === 'custom-llm') {
    return (
      <p className="text-muted-foreground text-sm">
        This is a promotional model. It always uses its own provider, not BYOK keys.
      </p>
    );
  }
  if (preview.kind === 'not-catalog-model') {
    return (
      <p className="text-muted-foreground text-sm">
        The preview covers Kilo catalog models. Auto models pick a catalog model for each request.
      </p>
    );
  }
  return (
    <ol className="divide-y rounded-md border" aria-label="Routes in the order they are tried">
      {preview.steps.map((step, index) => {
        const { title, detail } = describeRouteStep(step, getProviderName, isOrganization);
        const muted = step.outcome === 'skipped' || step.outcome === 'unreached';
        return (
          <li key={index} className="flex items-start gap-3 px-3 py-2.5">
            <span className="text-muted-foreground w-4 pt-0.5 text-right font-mono text-xs tabular-nums">
              {index + 1}
            </span>
            <div className="min-w-0 flex-1">
              <div
                className={cn('text-sm font-medium break-words', muted && 'text-muted-foreground')}
              >
                {title}
              </div>
              <p className="text-muted-foreground text-xs">{detail}</p>
            </div>
            <OutcomeBadge step={step} fails={failsAtStep(preview.steps, index)} />
          </li>
        );
      })}
    </ol>
  );
}

export function BYOKRoutingPreview({
  organizationId,
  getProviderName,
}: {
  organizationId?: string;
  getProviderName: (providerId: string) => string;
}) {
  const trpc = useTRPC();
  const [modelId, setModelId] = useState('');
  const [apiKind, setApiKind] = useState<ApiKind>('chat_completions');
  const [modelCatalogRequested, setModelCatalogRequested] = useState(false);
  const cachedCatalogErrorRef = useRef<unknown>(undefined);
  const {
    data: models,
    isLoading: modelsLoading,
    isFetching: modelsFetching,
    error: modelsError,
  } = useModelSelectorList(
    organizationId,
    shouldLoadRoutingPreviewModelCatalog(modelCatalogRequested),
    'member',
    MODEL_CATALOG_CACHE_OPTIONS
  );
  const requestModelCatalog = useCallback(() => {
    if (modelCatalogRequested) return;
    // The shared query entry can hold an error from another surface. Only show
    // an error produced by an attempt made after picker intent.
    cachedCatalogErrorRef.current = modelsError;
    setModelCatalogRequested(true);
  }, [modelCatalogRequested, modelsError]);
  const catalogError =
    modelCatalogRequested && modelsError !== cachedCatalogErrorRef.current ? modelsError : null;

  const modelOptions = useMemo<ModelOption[]>(
    () =>
      models?.data
        .filter(model => isRoutingPreviewModelId(model.id))
        .map(model => ({
          id: model.id,
          name: modelNameWithRetirement(model),
          isFree: model.isFree,
          mayTrainOnYourPrompts: model.mayTrainOnYourPrompts,
          hasUserByokAvailable: model.hasUserByokAvailable,
        })) ?? [],
    [models]
  );

  const {
    data: preview,
    isFetching,
    error: previewError,
  } = useQuery({
    ...trpc.byok.previewRouting.queryOptions({
      ...(organizationId && { organizationId }),
      modelId,
      apiKind,
    }),
    enabled: modelId !== '',
  });

  return (
    <Card>
      <CardHeader className="p-4 pb-3 sm:px-5">
        <CardTitle>Routing preview</CardTitle>
        <CardDescription>
          Pick a model to see which {organizationId ? 'organization ' : ''}keys serve it, in the
          order requests try them.
        </CardDescription>
      </CardHeader>
      <CardContent className={cn(byokCardContentClass, 'space-y-4')}>
        <div className="grid gap-4 sm:grid-cols-[minmax(0,1fr)_12rem]">
          <ModelCombobox
            id="byok-routing-preview-model"
            models={modelOptions}
            value={modelId}
            onValueChange={setModelId}
            isLoading={modelCatalogRequested ? !models || modelsFetching : modelsLoading}
            onLoadModels={requestModelCatalog}
            error={
              !modelsFetching && catalogError
                ? 'Models could not be loaded. Reload the page to try again.'
                : undefined
            }
          />
          <div className="space-y-2">
            <Label htmlFor="byok-routing-preview-api">API</Label>
            <Select
              value={apiKind}
              onValueChange={value => {
                if (isApiKind(value)) setApiKind(value);
              }}
            >
              <SelectTrigger id="byok-routing-preview-api" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {API_KINDS.map(kind => (
                  <SelectItem key={kind} value={kind}>
                    {API_KIND_LABELS[kind]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </div>
        {modelId === '' ? null : previewError ? (
          <p className="text-status-destructive text-sm">
            The routing preview could not be loaded. Try again in a moment.
          </p>
        ) : isFetching && !preview ? (
          <div className="space-y-2" aria-label="Loading routes">
            <Skeleton className="h-12 w-full" />
            <Skeleton className="h-12 w-full" />
          </div>
        ) : preview ? (
          <RouteList
            preview={preview}
            getProviderName={getProviderName}
            isOrganization={!!organizationId}
          />
        ) : null}
        <p className="text-muted-foreground text-xs">
          {organizationId
            ? 'Organization model and provider policies still apply: they can block the model or change which gateway serves it.'
            : 'A request that ignores a provider uses the next key that serves it.'}
        </p>
      </CardContent>
    </Card>
  );
}
