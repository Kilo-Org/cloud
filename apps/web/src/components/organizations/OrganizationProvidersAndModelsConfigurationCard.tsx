'use client';

import { useRef, useState } from 'react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { LoadingCard } from '@/components/LoadingCard';
import { ErrorCard } from '@/components/ErrorCard';
import { Settings } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { CardLinkFooter } from '@/components/ui/card.client';
import { ChevronRight } from 'lucide-react';
import { CondensedProviderAndModelsList } from '@/components/models/CondensedProviderAndModelsList';
import { DefaultModelDialog } from './providers-and-models/DefaultModelDialog';
import { AvailableModelsDialog } from './providers-and-models/AvailableModelsDialog';
import {
  useOrganizationProvidersAndModelsSummary,
  useOrganizationWithMembers,
} from '@/app/api/organizations/hooks';

export { computeProviderSelectionsForSummaryCard } from '@/lib/organizations/providers-and-models-summary';

type OrganizationProvidersAndModelsConfigurationCardProps = {
  organizationId: string;
  readonly: boolean;
};

export function OrganizationProvidersAndModelsConfigurationCard({
  organizationId,
  readonly,
}: OrganizationProvidersAndModelsConfigurationCardProps) {
  const [isDefaultModelDialogOpen, setIsDefaultModelDialogOpen] = useState(false);
  const [isAvailableModelsDialogOpen, setIsAvailableModelsDialogOpen] = useState(false);
  const availableModelsTriggerRef = useRef<HTMLElement | null>(null);
  const organization = useOrganizationWithMembers(organizationId);
  const organizationData = organization.data;
  const summary = useOrganizationProvidersAndModelsSummary(organizationId);

  if (organization.isLoading || summary.isLoading) {
    return (
      <LoadingCard
        title="Providers and models"
        description="Loading providers and models..."
        rowCount={3}
      />
    );
  }

  if (!organizationData) {
    return (
      <ErrorCard
        title="Providers and models"
        description="Error loading organization data"
        error={organization.error}
        onRetry={() => void organization.refetch()}
      />
    );
  }

  const providers = summary.data?.providers ?? [];
  const providerCount = providers.length;
  const modelCount = summary.data?.modelCount;
  const providersUnavailable = summary.data?.providersUnavailable ?? false;

  return (
    <Card className="flex flex-col">
      <CardHeader className="mb-2">
        <CardTitle>
          <Settings className="mr-2 inline h-5 w-5" />
          Providers and models
        </CardTitle>
      </CardHeader>
      <CardDescription className="mb-6 px-6">
        {summary.isError ? (
          <span className="inline-flex items-center gap-2">
            {modelCount === undefined
              ? 'Could not load available models'
              : 'Could not load providers.'}
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void summary.refetch()}
              disabled={summary.isFetching}
            >
              Retry
            </Button>
          </span>
        ) : modelCount === undefined ? (
          'Loading available models…'
        ) : (
          <>
            {providersUnavailable
              ? 'Could not load providers. '
              : `${providerCount} ${providerCount === 1 ? 'provider' : 'providers'} and `}
            <button
              onClick={event => {
                availableModelsTriggerRef.current = event.currentTarget;
                setIsAvailableModelsDialogOpen(true);
              }}
              className="cursor-pointer text-primary underline hover:text-primary-hover"
            >
              {modelCount} {modelCount === 1 ? 'model' : 'models'}
            </button>{' '}
            available to you
          </>
        )}
      </CardDescription>
      <CardContent className="flex-1 overflow-hidden">
        <CondensedProviderAndModelsList
          providers={providers}
          isLoading={summary.isLoading}
          defaultModel={organizationData.settings?.default_model}
          onDefaultModelClick={() => {
            setIsDefaultModelDialogOpen(true);
          }}
          readonly={readonly}
        />
        <CardLinkFooter
          href={`/organizations/${organizationId}/providers-and-models`}
          className="flex items-center gap-2"
        >
          {readonly ? 'View ' : 'Configure '} providers and models
          <span className="ml-auto">
            <ChevronRight className="h-4 w-4" />
          </span>
        </CardLinkFooter>
      </CardContent>

      <DefaultModelDialog
        open={isDefaultModelDialogOpen}
        onOpenChange={setIsDefaultModelDialogOpen}
        organizationId={organizationId}
        organizationSettings={organizationData?.settings}
        currentDefaultModel={organizationData?.settings?.default_model}
        organizationPlan={organizationData?.plan}
      />

      <AvailableModelsDialog
        open={isAvailableModelsDialogOpen}
        onOpenChange={setIsAvailableModelsDialogOpen}
        onCloseAutoFocus={event => {
          const trigger = availableModelsTriggerRef.current;
          availableModelsTriggerRef.current = null;
          if (!trigger?.isConnected) return;
          event.preventDefault();
          trigger.focus();
        }}
        organizationId={organizationId}
      />
    </Card>
  );
}
