'use client';

import { getModelVariantKeys, getModelVariants } from '@kilocode/app-shared/model-variants';
import { useCallback, useMemo, useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useTRPC } from '@/lib/trpc/utils';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { toast } from 'sonner';
import { getWebhookRoutes } from '@/lib/webhook-routes';
import { modelNameWithRetirement } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/retirement';

import { Button } from '@/components/ui/button';
import { LinkButton } from '@/components/Button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { TriggerForm, type TriggerFormData } from '@/components/webhook-triggers/TriggerForm';
import type { GitHubRepository } from '@/components/webhook-triggers/types';
import type { RepositoryOption } from '@/components/shared/RepositoryCombobox';
import type { ModelOption } from '@/components/shared/ModelCombobox';
import { useModelSelectorList } from '@/lib/hooks/use-openrouter-models';
import { ArrowLeft, Webhook, AlertCircle } from 'lucide-react';

type CreateWebhookTriggerContentProps = {
  organizationId?: string;
};

export function CreateWebhookTriggerContent({ organizationId }: CreateWebhookTriggerContentProps) {
  const trpc = useTRPC();
  const router = useRouter();
  const queryClient = useQueryClient();
  const [githubRepo, setGithubRepo] = useState('');
  const [isExistingChat, setIsExistingChat] = useState(false);

  // Build URLs based on context
  const routes = getWebhookRoutes(organizationId);

  const integrationsPath = organizationId
    ? `/organizations/${organizationId}/integrations`
    : '/integrations';

  const {
    data: capabilities,
    isPending: isLoadingCapabilities,
    isError: hasCapabilitiesError,
    refetch: refetchCapabilities,
  } = useQuery(
    trpc.webhookTriggers.capabilities.queryOptions({
      organizationId,
      githubRepo: githubRepo || undefined,
    })
  );

  // Fetch GitHub repositories
  const {
    data: githubRepoData,
    isLoading: isLoadingRepos,
    error: repoError,
  } = useQuery(
    organizationId
      ? trpc.organizations.cloudAgentNext.listGitHubRepositories.queryOptions({
          organizationId,
          forceRefresh: false,
        })
      : trpc.cloudAgentNext.listGitHubRepositories.queryOptions({
          forceRefresh: false,
        })
  );

  // Check if GitHub integration is missing
  const isGitHubIntegrationMissing =
    !isLoadingRepos && githubRepoData?.integrationInstalled === false;

  // Fetch models
  const { data: modelsData, isLoading: isLoadingModels } = useModelSelectorList(
    organizationId,
    true,
    'shared_services'
  );

  // Transform repositories to RepositoryOption format
  const repositories = useMemo<RepositoryOption[]>(() => {
    const repos = (githubRepoData?.repositories || []) as GitHubRepository[];
    return repos.map(repo => ({
      id: repo.id,
      fullName: repo.fullName,
      private: repo.private,
      platform: 'github' as const,
    }));
  }, [githubRepoData?.repositories]);

  // Transform models to ModelOption format
  const modelOptions = useMemo<ModelOption[]>(
    () =>
      (modelsData?.data || []).map(model => ({
        id: model.id,
        name: modelNameWithRetirement(model),
        isFree: model.isFree,
        mayTrainOnYourPrompts: model.mayTrainOnYourPrompts,
        hasUserByokAvailable: model.hasUserByokAvailable,
        variants: getModelVariants(model.opencode)
          ? getModelVariantKeys(model.opencode)
          : undefined,
      })),
    [modelsData?.data]
  );

  // Create mutation
  const { mutateAsync: createTrigger, isPending: isCreatePending } = useMutation(
    trpc.webhookTriggers.create.mutationOptions({
      onSuccess: data => {
        // Show success toast with the webhook URL
        toast.success('Webhook trigger created successfully', {
          description: `Webhook URL: ${data.inboundUrl}`,
          duration: 5000,
        });

        // Invalidate the triggers list cache
        void queryClient.invalidateQueries({ queryKey: trpc.webhookTriggers.list.queryKey() });

        // Navigate to the trigger detail page (context-aware)
        void router.push(routes.edit(data.triggerId));
      },
      onError: err => {
        toast.error(`Failed to create trigger: ${err.message}`);
      },
    })
  );

  // Handle form submission
  const handleSubmit = useCallback(
    async (formData: TriggerFormData) => {
      await createTrigger({
        triggerId: formData.triggerId,
        ...(formData.targetType === 'cloud_agent_chat'
          ? {
              targetType: formData.targetType,
              cloudAgentSessionId: formData.cloudAgentSessionId,
            }
          : {}),
        runAsCreator: formData.runAsCreator,
        activationMode: formData.activationMode,
        cronExpression: formData.cronExpression,
        cronTimezone: formData.cronTimezone,
        githubRepo: formData.githubRepo,
        mode: formData.mode,
        model: formData.model,
        variant: formData.variant ?? undefined,
        sandboxAllocation: formData.sandboxAllocation ?? undefined,
        promptTemplate: formData.promptTemplate,
        profileId: formData.profileId,
        environmentId: formData.environmentId,
        bodySchema: formData.bodySchema,
        autoCommit: formData.autoCommit,
        condenseOnComplete: formData.condenseOnComplete,
        skipIfRunning: formData.skipIfRunning,
        webhookAuth: formData.webhookAuth.enabled
          ? {
              header: formData.webhookAuth.header ?? '',
              secret: formData.webhookAuth.secret ?? '',
            }
          : undefined,
        organizationId: organizationId ?? undefined,
      });
    },
    [createTrigger, organizationId]
  );

  // Handle cancel
  const handleCancel = useCallback(() => {
    router.push(routes.list);
  }, [router, routes.list]);

  // Common header component
  const headerContent = (
    <div className="mb-6">
      <div className="mb-4">
        <Button variant="ghost" size="sm" asChild>
          <Link href={routes.list}>
            <ArrowLeft className="mr-2 h-4 w-4" />
            Back to Webhooks / Triggers
          </Link>
        </Button>
      </div>
      <div className="flex items-center gap-3">
        <Webhook className="h-8 w-8" />
        <h1 className="text-3xl font-bold">Create Trigger</h1>
      </div>
      <p className="text-muted-foreground mt-2">
        Configure a new trigger to automatically start cloud agent sessions.
      </p>
    </div>
  );

  return (
    <>
      {headerContent}

      {/* GitHub integration missing - non-blocking banner */}
      {isGitHubIntegrationMissing && !isExistingChat && (
        <Card className="mb-6">
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <AlertCircle className="h-5 w-5 text-amber-400" />
              GitHub integration not connected
            </CardTitle>
            <CardDescription>
              {githubRepoData?.errorMessage ||
                'Connect a GitHub integration to select repositories for webhook triggers.'}
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-4 md:flex-row md:items-center md:justify-between">
            <p className="text-sm text-gray-300">
              Webhook triggers require access to your GitHub repositories. Scheduled triggers can
              still be created.
            </p>
            <div className="flex flex-wrap gap-3">
              <LinkButton href={integrationsPath} variant="primary" size="md">
                Open integrations
              </LinkButton>
              <Button variant="outline" onClick={() => router.refresh()}>
                Refresh
              </Button>
            </div>
          </CardContent>
        </Card>
      )}

      {/* Form */}
      <TriggerForm
        mode="create"
        organizationId={organizationId}
        repositories={repositories}
        isLoadingRepositories={isLoadingRepos}
        repositoriesError={repoError?.message}
        models={modelOptions}
        isLoadingModels={isLoadingModels}
        canSetSandboxAllocation={capabilities?.canSetSandboxAllocation ?? false}
        sandboxSelection={capabilities?.sandboxSelection}
        onRepositoryChange={setGithubRepo}
        onTargetTypeChange={target => setIsExistingChat(target === 'cloud_agent_chat')}
        isLoadingCapabilities={isLoadingCapabilities}
        hasCapabilitiesError={hasCapabilitiesError}
        onRetryCapabilities={() => void refetchCapabilities()}
        onSubmit={handleSubmit}
        onCancel={handleCancel}
        isLoading={isCreatePending}
      />
    </>
  );
}
