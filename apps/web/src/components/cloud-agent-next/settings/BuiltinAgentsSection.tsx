'use client';

import { findModelVariantKeys } from '@kilocode/app-shared/model-variants';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import { Check, Lock, RotateCcw } from 'lucide-react';
import { modelNameWithRetirement } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/retirement';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { ModelCombobox, type ModelOption } from '@/components/shared/ModelCombobox';
import { VariantCombobox } from '@/components/shared/VariantCombobox';
import { useModelSelectorList } from '@/lib/hooks/use-openrouter-models';
import { CLOUD_AGENT_METADATA_STALE_TIME } from '@/lib/cloud-agent/constants';
import { cn } from '@/lib/utils';
import {
  useSetBuiltinAgentsMutation,
  type CloudAgentSettingsData,
} from '@/hooks/useCloudAgentSettings';
import {
  CLOUD_AGENT_BUILTIN_AGENTS,
  type BuiltinAgentOverride,
  type BuiltinAgentSettings,
  type CloudAgentBuiltinAgentSlug,
} from '@kilocode/cloud-agent-profile';
import { SettingHint } from './SettingHint';

const MODEL_CATALOG_CACHE_OPTIONS = {
  staleTime: CLOUD_AGENT_METADATA_STALE_TIME,
  gcTime: CLOUD_AGENT_METADATA_STALE_TIME,
};

type BuiltinAgentsSectionProps = {
  organizationId?: string;
  settings: CloudAgentSettingsData;
};

export function BuiltinAgentsSection({ organizationId, settings }: BuiltinAgentsSectionProps) {
  const setBuiltinAgents = useSetBuiltinAgentsMutation(organizationId);
  const [agents, setAgents] = useState<BuiltinAgentSettings>(settings.builtinAgents);
  const [modelCatalogRequested, setModelCatalogRequested] = useState(false);
  const cachedCatalogErrorRef = useRef<unknown>(undefined);
  const hasSavedModelOverride = CLOUD_AGENT_BUILTIN_AGENTS.some(agent => {
    const override = agents[agent.slug];
    return override?.model !== undefined || override?.variant !== undefined;
  });
  const modelCatalogEnabled = modelCatalogRequested || hasSavedModelOverride;
  const {
    data: modelsData,
    isLoading: modelsLoading,
    isFetching: modelsFetching,
    error: modelsError,
    refetch: refetchModelCatalog,
  } = useModelSelectorList(undefined, modelCatalogEnabled, 'member', MODEL_CATALOG_CACHE_OPTIONS);
  const requestModelCatalog = useCallback(() => {
    // The shared query entry can hold an error from another surface. Only show
    // an error produced by an attempt made after picker intent.
    cachedCatalogErrorRef.current = modelsError;
    if (!modelCatalogRequested) setModelCatalogRequested(true);
    // If the query was already enabled (saved override) or failed on an earlier
    // attempt, enabling it again does not start a fetch. Retry on intent so the
    // error can surface and the user can recover.
    if (modelCatalogEnabled && modelsError && !modelsFetching) {
      void refetchModelCatalog();
    }
  }, [
    modelCatalogEnabled,
    modelCatalogRequested,
    modelsError,
    modelsFetching,
    refetchModelCatalog,
  ]);

  useEffect(() => {
    // Once a fetch starts, any previous error is stale. Whatever settles is
    // produced by the attempt that followed picker intent.
    if (modelsFetching) cachedCatalogErrorRef.current = undefined;
  }, [modelsFetching]);

  useEffect(() => {
    if (!setBuiltinAgents.isPending) setAgents(settings.builtinAgents);
  }, [settings.builtinAgents, setBuiltinAgents.isPending]);

  const modelOptions = useMemo<ModelOption[]>(() => {
    if (!modelCatalogEnabled) return [];
    return (modelsData?.data ?? []).map(model => ({
      id: model.id,
      name: modelNameWithRetirement(model),
      isFree: model.isFree,
      mayTrainOnYourPrompts: model.mayTrainOnYourPrompts,
      hasUserByokAvailable: model.hasUserByokAvailable,
      variants: findModelVariantKeys(model.opencode, model.id),
    }));
  }, [modelsData, modelCatalogEnabled]);

  // Only a successful catalog response proves a saved model is gone. While the
  // list loads, or a refresh fails while React Query keeps the last response,
  // the saved override may still be usable.
  const catalogLoaded = modelsData !== undefined && !modelsError;
  const modelIds = useMemo(() => new Set(modelOptions.map(model => model.id)), [modelOptions]);
  const intentCatalogError =
    modelCatalogRequested && modelsError !== cachedCatalogErrorRef.current ? modelsError : null;
  const catalogError =
    !modelsFetching && intentCatalogError
      ? 'Models could not be loaded. Reload the page to try again.'
      : undefined;
  // On the commit that flips the query to enabled, React Query has not started
  // fetching yet, so isLoading still reflects the disabled query. Clear loading
  // once a fetch settles in an error state.
  const catalogLoading = modelCatalogRequested
    ? !catalogError && (!modelsData || modelsFetching)
    : modelCatalogEnabled
      ? modelsFetching || (!modelsError && !modelsData)
      : modelsLoading;

  // A variant saved by the v1 picker must not reach the v2 agent config: keep a key the saved
  // model still lists, migrate legacy `instant` to `none`, and drop anything else. While the
  // catalog loads or fails, a saved variant cannot be judged and stays as it is.
  const variantFor = (override: BuiltinAgentOverride | undefined) => {
    if (!override || !catalogLoaded || override.variant === undefined) return override;
    const model = modelOptions.find(option => option.id === override.model);
    if (!model) return override;
    const variants = model.variants ?? [];
    if (variants.includes(override.variant)) return override;
    const { variant: stale, ...rest } = override;
    return stale === 'instant' && variants.includes('none') ? { ...rest, variant: 'none' } : rest;
  };

  const save = (next: BuiltinAgentSettings) => {
    const normalized: BuiltinAgentSettings = {};
    for (const agent of CLOUD_AGENT_BUILTIN_AGENTS) {
      const override = variantFor(next[agent.slug]);
      if (override !== undefined) normalized[agent.slug] = override;
    }
    setAgents(normalized);
    setBuiltinAgents.mutate(
      { agents: normalized },
      {
        onError: error => {
          setAgents(settings.builtinAgents);
          toast.error(error.message);
        },
      }
    );
  };

  const updateAgent = (slug: CloudAgentBuiltinAgentSlug, patch: Partial<BuiltinAgentOverride>) => {
    const current = agents[slug] ?? {};
    const nextOverride: BuiltinAgentOverride = { ...current, ...patch };
    if (nextOverride.model == null) {
      delete nextOverride.model;
      delete nextOverride.variant;
    }
    if (nextOverride.disable !== true) delete nextOverride.disable;
    if (nextOverride.variant === '') delete nextOverride.variant;
    const next = { ...agents };
    if (Object.keys(nextOverride).length === 0) delete next[slug];
    else next[slug] = nextOverride;
    save(next);
  };

  const primaryAgents = CLOUD_AGENT_BUILTIN_AGENTS.filter(agent => agent.kind === 'primary');
  const hasPrimaryModelOverrides = primaryAgents.some(agent => agents[agent.slug]?.model);

  return (
    <>
      <section aria-labelledby="agent-modes-heading" className="flex flex-col gap-2">
        <div className="flex items-center gap-1">
          <h4 id="agent-modes-heading" className="text-sm font-medium">
            Modes
          </h4>
          <SettingHint label="Modes">
            Modes shown in your agent picker. You choose the model in each session.
          </SettingHint>
        </div>
        <div className="flex flex-col gap-2 rounded-lg border px-3 py-2.5">
          <div role="group" aria-labelledby="agent-modes-heading" className="flex flex-wrap gap-2">
            {primaryAgents.map(agent => {
              const enabled = agents[agent.slug]?.disable !== true;
              if (!agent.canDisable) {
                return (
                  <Tooltip key={agent.slug}>
                    <TooltipTrigger asChild>
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        className="cursor-default rounded-full pointer-coarse:min-h-11"
                        aria-pressed
                        aria-disabled
                        onClick={event => event.preventDefault()}
                      >
                        <Lock className="size-3.5" aria-hidden />
                        {agent.name}
                        <span className="sr-only">, always on</span>
                      </Button>
                    </TooltipTrigger>
                    <TooltipContent>Always on. New sessions start in {agent.name}.</TooltipContent>
                  </Tooltip>
                );
              }
              return (
                <Button
                  key={agent.slug}
                  type="button"
                  variant={enabled ? 'secondary' : 'outline'}
                  size="sm"
                  className={cn(
                    'rounded-full pointer-coarse:min-h-11',
                    !enabled && 'text-muted-foreground'
                  )}
                  aria-pressed={enabled}
                  title={agent.description}
                  disabled={setBuiltinAgents.isPending}
                  onClick={() => updateAgent(agent.slug, { disable: enabled })}
                >
                  {enabled && <Check className="size-3.5" aria-hidden />}
                  {agent.name}
                </Button>
              );
            })}
          </div>
          {hasPrimaryModelOverrides && (
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <p className="text-muted-foreground">
                Previously saved mode models are still active.
              </p>
              <Button
                type="button"
                variant="link"
                size="sm"
                disabled={setBuiltinAgents.isPending}
                onClick={() => {
                  const next = { ...agents };
                  for (const agent of primaryAgents) {
                    if (next[agent.slug]?.disable === true) next[agent.slug] = { disable: true };
                    else delete next[agent.slug];
                  }
                  save(next);
                }}
              >
                Use session model for all modes
              </Button>
            </div>
          )}
        </div>
      </section>
      <section aria-labelledby="background-models-heading" className="flex flex-col gap-2">
        <div className="flex items-center gap-1">
          <h4 id="background-models-heading" className="text-sm font-medium">
            Background models
          </h4>
          <SettingHint label="Background models">
            Used only when the model is available to the session. Otherwise the session model is
            used.
          </SettingHint>
        </div>
        <div className="divide-y rounded-lg border">
          {CLOUD_AGENT_BUILTIN_AGENTS.filter(agent => agent.kind === 'subagent').map(agent => {
            const override = agents[agent.slug];
            const savedModel = override?.model ?? undefined;
            const savedModelInCatalog = savedModel !== undefined && modelIds.has(savedModel);
            const savedModelUnavailable =
              savedModel !== undefined && catalogLoaded && !savedModelInCatalog;
            // Keep the saved model selectable in the list so the trigger names it
            // instead of showing the "Session model" placeholder, even while the
            // catalog is deferred, loading, or failed. Once a successful catalog
            // response omits it, the row marks it unavailable.
            const rowModelOptions: ModelOption[] =
              savedModel !== undefined && !savedModelInCatalog
                ? [
                    ...modelOptions,
                    { id: savedModel, name: savedModel, unavailable: savedModelUnavailable },
                  ]
                : modelOptions;
            const variants = savedModel
              ? (modelOptions.find(model => model.id === savedModel)?.variants ?? [])
              : [];
            return (
              <div
                key={agent.slug}
                className="flex min-h-13 flex-col gap-2 px-3 py-2.5 sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="flex min-w-0 items-center gap-1">
                  <span className="text-sm font-medium">{agent.name}</span>
                  <SettingHint label={agent.name}>{agent.description}</SettingHint>
                </div>
                <div className="flex shrink-0 flex-wrap items-center gap-2">
                  <ModelCombobox
                    models={rowModelOptions}
                    value={savedModel}
                    onValueChange={model =>
                      updateAgent(agent.slug, {
                        model,
                        variant: undefined,
                      })
                    }
                    onLoadModels={requestModelCatalog}
                    isLoading={catalogLoading}
                    error={catalogError}
                    disabled={setBuiltinAgents.isPending}
                    variant="compact"
                    placeholder="Session model"
                    triggerAriaLabel={`Model for ${agent.name}`}
                    modal
                  />
                  {savedModelUnavailable && (
                    <Badge variant="outline" className="text-muted-foreground">
                      Unavailable
                    </Badge>
                  )}
                  {savedModel && variants.length > 0 && (
                    <VariantCombobox
                      variants={variants}
                      value={override?.variant}
                      onValueChange={variant => updateAgent(agent.slug, { variant })}
                      onClear={() => updateAgent(agent.slug, { variant: undefined })}
                      triggerAriaLabel={`Thinking effort for ${agent.name}`}
                      disabled={setBuiltinAgents.isPending}
                    />
                  )}
                  {override?.model && (
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-sm"
                          className="text-muted-foreground"
                          aria-label={`Use session model for ${agent.name}`}
                          disabled={setBuiltinAgents.isPending}
                          onClick={() => updateAgent(agent.slug, { model: undefined })}
                        >
                          <RotateCcw className="size-4" aria-hidden />
                        </Button>
                      </TooltipTrigger>
                      <TooltipContent>Use session model</TooltipContent>
                    </Tooltip>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </section>
    </>
  );
}
