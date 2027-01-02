'use client';

import { useId, type ReactNode } from 'react';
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
        queryClient.invalidateQueries({ queryKey: trpc.models.selectorList.pathKey() }),
        queryClient.invalidateQueries({
          queryKey: trpc.organizations.getSummary.queryKey({ organizationId }),
        }),
        queryClient.invalidateQueries({
          queryKey: trpc.organizations.getPaymentSummary.queryKey({ organizationId }),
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
    <div className="space-y-4">
      <Card>
        <CardContent className="space-y-6 pt-6">
          <PolicyRow
            id={`${id}-new-models`}
            disabled={!canEdit || newModelsMutation.isPending}
            label="Enable new models by default"
            help={
              newModelsEnabled
                ? 'Members can use new models as soon as an enabled provider offers them.'
                : 'New models stay disabled until an admin enables them on the Models tab. Each new model is listed in the audit log.'
            }
          >
            <Switch
              id={`${id}-new-models`}
              checked={newModelsEnabled}
              disabled={!canEdit || newModelsMutation.isPending}
              aria-describedby={`${id}-new-models-help`}
              onCheckedChange={checked =>
                newModelsMutation.mutate({ organizationId, disable_new_models: !checked })
              }
            />
          </PolicyRow>
          <PolicyRow
            id={`${id}-data-collection`}
            disabled={!canEdit || isReadOnly}
            label="Data collection"
            help="Controls whether requests can use providers that may train on your data. We recommend Kilo default. For more control, choose specific models and providers instead."
          >
            <DataCollectionSelect
              id={`${id}-data-collection`}
              describedBy={`${id}-data-collection-help`}
              organizationId={organizationId}
              value={dataCollection}
              disabled={!canEdit || isReadOnly}
            />
          </PolicyRow>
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

function PolicyRow({
  id,
  label,
  help,
  disabled,
  children,
}: {
  id: string;
  label: ReactNode;
  help: string;
  disabled: boolean;
  children: ReactNode;
}) {
  return (
    <div
      data-disabled={disabled}
      className="group flex flex-col gap-2 md:flex-row md:items-center md:justify-between md:gap-8"
    >
      <div className="max-w-2xl space-y-1">
        <Label htmlFor={id}>{label}</Label>
        <p id={`${id}-help`} className="text-muted-foreground text-sm">
          {help}
        </p>
      </div>
      <div className="flex shrink-0 md:w-64 md:justify-end">{children}</div>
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
          Choose where requests paid with Kilo credits are processed. Kilo sends them through the
          Vercel AI Gateway or OpenRouter. Selecting a region or turning off OpenRouter can reduce
          the models available.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-6 pt-2">
        <PolicyRow
          id={`${id}-region`}
          disabled={disabled}
          label="Inference region"
          help="Models run only in the selected region, through the Vercel AI Gateway. Models not available there return an error. Some providers charge more for regional inference; see the model details for prices."
        >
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
        </PolicyRow>

        <PolicyRow
          id={`${id}-openrouter`}
          disabled={disabled || !!regionName}
          label={
            <>
              Allow OpenRouter
              <img src="/logos/openrouter.svg" alt="" width={18} height={13} />
            </>
          }
          help={
            regionName
              ? 'Off because OpenRouter cannot keep requests in the selected region.'
              : 'When off, models that require OpenRouter return an error.'
          }
        >
          <Switch
            id={`${id}-openrouter`}
            checked={openRouterOn}
            disabled={disabled || !!regionName}
            aria-describedby={`${id}-openrouter-help`}
            onCheckedChange={checked => onChange({ disable_openrouter: !checked })}
          />
        </PolicyRow>

        <div className="space-y-4">
          <div className="space-y-1">
            <h3 className="text-sm font-medium">Kilo Auto and custom routers</h3>
            <p className="text-muted-foreground text-sm">
              To choose a model, these send the start of each prompt to a classifier through
              OpenRouter, or through the Vercel AI Gateway if you select a region. If your policies
              block the classifier, they may use a fallback model.
            </p>
          </div>

          <div className="space-y-1">
            <h3 className="text-sm font-medium">Your own API keys (BYOK)</h3>
            <p className="text-muted-foreground text-sm">
              These settings don&apos;t apply to requests with your organization&apos;s own API
              keys, including OpenRouter and Vercel AI Gateway keys. Your agreement with the
              provider applies instead.
            </p>
          </div>

          <div className="space-y-1">
            <h3 className="text-sm font-medium">Features that require OpenRouter</h3>
            <p className="text-muted-foreground text-sm">
              Voice transcription, per-request spending limits, audio input (Chat Completions and
              Responses APIs) and video input (Chat Completions API).
            </p>
            <p className="text-muted-foreground text-sm">
              To use them with Kilo credits, select Global and allow OpenRouter. Or use your
              organization&apos;s own OpenRouter key.
            </p>
          </div>
        </div>
      </CardContent>
    </Card>
  );
}
