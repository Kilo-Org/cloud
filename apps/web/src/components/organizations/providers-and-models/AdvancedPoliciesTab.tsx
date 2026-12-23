'use client';

import { useId } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import type { inferRouterOutputs } from '@trpc/server';
import { useTRPC } from '@/lib/trpc/utils';
import { useOrganizationReadOnly } from '@/lib/organizations/use-organization-read-only';
import type { RootRouter } from '@/routers/root-router';
import {
  DataCollectionSelect,
  type DataCollection,
} from '@/components/organizations/OrganizationDataCollectionCard';
import {
  OrganizationDataRegionSchema,
  type OrganizationDataRegion,
} from '@kilocode/db/schema-types';
import { ORGANIZATION_DATA_REGION_NAMES } from '@kilocode/web-shared/lib/ai-gateway/gateway-config';

type GatewaySettings =
  inferRouterOutputs<RootRouter>['organizations']['settings']['getGatewaySettings'];

type Props = {
  organizationId: string;
  canEdit: boolean;
  settings: GatewaySettings;
  dataCollection: DataCollection;
};

const GLOBAL_REGION = 'global';

export function AdvancedPoliciesTab({ organizationId, canEdit, settings, dataCollection }: Props) {
  const id = useId();
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const isReadOnly = useOrganizationReadOnly(organizationId);

  const mutationCallbacks = {
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: trpc.organizations.settings.getGatewaySettings.queryKey({ organizationId }),
        }),
        queryClient.invalidateQueries({
          queryKey: trpc.organizations.settings.listAvailableModels.pathKey(),
        }),
        queryClient.invalidateQueries({
          queryKey: trpc.organizations.settings.getProvidersAndModelsSummary.pathKey(),
        }),
      ]);
      toast.success('Advanced policies saved');
    },
    onError: (error: { message: string }) => {
      toast.error(`Could not save advanced policies: ${error.message}`);
    },
  };
  const mutation = useMutation(
    trpc.organizations.settings.updateGatewaySettings.mutationOptions(mutationCallbacks)
  );
  const newModelsMutation = useMutation(
    trpc.organizations.settings.updateNewModelsPolicy.mutationOptions({
      ...mutationCallbacks,
      onSuccess: async () => {
        // The Models tab reads the rewritten lists from the organization, not gateway settings.
        await Promise.all([
          queryClient.invalidateQueries({
            queryKey: trpc.organizations.withMembers.queryKey({ organizationId }),
          }),
          queryClient.invalidateQueries({ queryKey: ['organization-defaults', organizationId] }),
        ]);
        await mutationCallbacks.onSuccess();
      },
    })
  );
  const newModelsEnabled = !settings.disable_new_models;

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader>
          <CardTitle>New models</CardTitle>
          <CardDescription>
            Choose when members can use new models from enabled providers.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <div className="space-y-2">
            <div className="flex min-h-11 items-center gap-3">
              <Switch
                id={`${id}-new-models`}
                checked={newModelsEnabled}
                disabled={!canEdit || newModelsMutation.isPending}
                aria-describedby={`${id}-new-models-help`}
                onCheckedChange={checked =>
                  newModelsMutation.mutate({ organizationId, disable_new_models: !checked })
                }
              />
              <Label htmlFor={`${id}-new-models`}>Enable new models by default</Label>
            </div>
            <p id={`${id}-new-models-help`} className="text-muted-foreground ml-12 text-sm">
              {newModelsEnabled
                ? 'Members can use new models as soon as a provider offers them.'
                : 'Members can use new models once an admin enables them on the Models tab. Kilo records each new model in the audit log.'}
            </p>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle id={`${id}-data-collection-title`}>Data collection</CardTitle>
          <CardDescription id={`${id}-data-collection-help`}>
            We recommend Kilo default. To control data use, select specific models and providers
            instead.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <div className="max-w-md">
            <DataCollectionSelect
              id={`${id}-data-collection`}
              labelledBy={`${id}-data-collection-title`}
              describedBy={`${id}-data-collection-help`}
              organizationId={organizationId}
              value={dataCollection}
              disabled={!canEdit || isReadOnly}
            />
          </div>
        </CardContent>
      </Card>

      <GatewayPoliciesCard
        id={id}
        settings={settings}
        disabled={!canEdit || mutation.isPending}
        onChange={input => mutation.mutate({ organizationId, ...input })}
      />

      {!canEdit && (
        <p className="text-muted-foreground text-sm">
          Only organization owners and admins can change advanced policies.
        </p>
      )}
    </div>
  );
}

function GatewayPoliciesCard({
  id,
  settings,
  disabled,
  onChange,
}: {
  id: string;
  settings: GatewaySettings;
  disabled: boolean;
  onChange: (
    input: { disable_openrouter: boolean } | { data_region: OrganizationDataRegion | null }
  ) => void;
}) {
  const regionName = settings.data_region
    ? ORGANIZATION_DATA_REGION_NAMES[settings.data_region]
    : null;
  // OpenRouter cannot keep requests in a region, so a region turns it off.
  const openRouterOn = !regionName && !settings.disable_openrouter;

  return (
    <Card>
      <CardHeader>
        <CardTitle>Request routing</CardTitle>
        <CardDescription>
          Control where requests paid with Kilo credits are processed. Kilo sends these requests
          through the Vercel AI Gateway or OpenRouter. Members may see fewer models if you turn off
          OpenRouter or select an inference region.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-8">
        <div className="max-w-md space-y-2">
          <Label htmlFor={`${id}-region`}>Inference region</Label>
          <Select
            value={settings.data_region ?? GLOBAL_REGION}
            disabled={disabled}
            onValueChange={value =>
              onChange({
                data_region:
                  value === GLOBAL_REGION ? null : OrganizationDataRegionSchema.parse(value),
              })
            }
          >
            <SelectTrigger
              id={`${id}-region`}
              aria-describedby={`${id}-region-help`}
              className="min-h-11 w-full"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={GLOBAL_REGION} className="min-h-11">
                Global
              </SelectItem>
              {OrganizationDataRegionSchema.options.map(region => (
                <SelectItem key={region} value={region} className="min-h-11">
                  {ORGANIZATION_DATA_REGION_NAMES[region]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <p id={`${id}-region-help`} className="text-muted-foreground text-sm">
            Keeps model inference in the selected region. Requests run only through the Vercel AI
            Gateway, in that region. A model that is not available there returns an error instead of
            running elsewhere.
          </p>
        </div>

        <div className="space-y-2">
          <div className="flex min-h-11 items-center gap-3">
            <Switch
              id={`${id}-openrouter`}
              checked={openRouterOn}
              disabled={disabled || !!regionName}
              aria-describedby={`${id}-openrouter-help`}
              onCheckedChange={checked => onChange({ disable_openrouter: !checked })}
            />
            <Label htmlFor={`${id}-openrouter`}>
              Allow OpenRouter
              <img src="/logos/openrouter.svg" alt="" width={18} height={13} />
            </Label>
          </div>
          <p id={`${id}-openrouter-help`} className="text-muted-foreground ml-12 text-sm">
            {regionName
              ? 'OpenRouter is off while an inference region is selected, because it cannot keep requests in a region.'
              : 'When off, requests paid with Kilo credits cannot use OpenRouter. Models that require it will return an error.'}
          </p>
        </div>

        <div className="space-y-2">
          <h3 className="text-sm font-medium">Kilo Auto and custom routers</h3>
          <p className="text-muted-foreground text-sm">
            To choose a model, these send the start of prompts to a classifier through OpenRouter.
            If your policies don&apos;t allow that, they skip this step and may use a fallback
            model.
          </p>
        </div>

        <div className="space-y-2">
          <h3 className="text-sm font-medium">Your own API keys (BYOK)</h3>
          <p className="text-muted-foreground text-sm">
            These routing settings don&apos;t apply to requests that use your organization&apos;s
            own API keys, including OpenRouter and Vercel AI Gateway keys. Your agreement with the
            provider applies instead.
          </p>
        </div>

        <div className="space-y-2">
          <h3 className="text-sm font-medium">Requests that require OpenRouter</h3>
          <p className="text-muted-foreground text-sm">
            Voice transcription and requests with a per-request spending limit require OpenRouter.
            So do audio inputs (<code>input_audio</code>) in Chat Completions and Responses, and
            video inputs (<code>video_url</code>) in Chat Completions.
          </p>
          <p className="text-muted-foreground text-sm">
            To use these features with Kilo credits, select Global and turn on Allow OpenRouter. You
            can also use your organization&apos;s own OpenRouter key.
          </p>
        </div>
      </CardContent>
    </Card>
  );
}
