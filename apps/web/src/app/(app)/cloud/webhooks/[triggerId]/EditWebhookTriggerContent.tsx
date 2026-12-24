'use client';

import { findModelVariantKeys } from '@kilocode/app-shared/model-variants';
import { use, useCallback, useMemo, useRef, useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useTRPC } from '@/lib/trpc/utils';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { toast } from 'sonner';
import { getWebhookRoutes } from '@/lib/webhook-routes';
import { modelNameWithRetirement } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/retirement';

import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import {
  TriggerForm,
  type TriggerFormData,
  type TriggerFormProps,
} from '@/components/webhook-triggers/TriggerForm';
import { useInvokeWebhookTrigger } from '@/components/webhook-triggers';
import type { RepositoryOption } from '@/components/shared/RepositoryCombobox';
import type { ModelOption } from '@/components/shared/ModelCombobox';
import { useModelSelectorList } from '@/lib/hooks/use-openrouter-models';
import { Badge } from '@/components/ui/badge';
import { ArrowLeft, Webhook, ExternalLink, RefreshCw } from 'lucide-react';

type EditWebhookTriggerContentProps = {
  params: Promise<{ triggerId: string }>;
  organizationId?: string;
};

const EMPTY_REPOSITORIES: RepositoryOption[] = [];

export function EditWebhookTriggerContent({
  params,
  organizationId,
}: EditWebhookTriggerContentProps) {
  const { triggerId } = use(params);
  const trpc = useTRPC();
  const router = useRouter();
  const queryClient = useQueryClient();
  const { invokeTrigger, isInvoking, invokingTriggerId } = useInvokeWebhookTrigger(organizationId);
  const saveAndInvokeInFlightRef = useRef(false);
  const [isSaveAndInvoking, setIsSaveAndInvoking] = useState(false);

  // Build URLs based on context
  const routes = getWebhookRoutes(organizationId);

  // Fetch trigger configuration
  const {
    data: triggerData,
    isLoading: isLoadingTrigger,
    error: triggerError,
    refetch: refetchTrigger,
  } = useQuery(
    trpc.webhookTriggers.get.queryOptions({
      triggerId,
      organizationId: organizationId ?? undefined,
      includeCapabilities: true,
    })
  );

  const isEditableTrigger =
    triggerData !== undefined &&
    triggerData.canEdit !== false &&
    triggerData.targetType !== 'kiloclaw_chat';
  const shouldRetryCapabilities = isEditableTrigger && triggerData?.capabilitiesError === true;

  // Keep the fallback query disabled so capabilities are never fetched on mount;
  // it exists only for the form's manual retry after the combined read degraded.
  const { isFetching: isRetryingCapabilities, refetch: refetchCapabilities } = useQuery(
    trpc.webhookTriggers.capabilities.queryOptions(
      {
        organizationId,
        githubRepo: triggerData?.githubRepo || undefined,
      },
      { enabled: false }
    )
  );
  type RetryCapabilities = NonNullable<Awaited<ReturnType<typeof refetchCapabilities>>['data']>;
  const [retriedCapabilities, setRetriedCapabilities] = useState<{
    source: typeof triggerData;
    capabilities: RetryCapabilities;
  }>();

  const retriedForCurrentRead =
    shouldRetryCapabilities && retriedCapabilities?.source === triggerData
      ? retriedCapabilities.capabilities
      : undefined;
  const capabilities =
    retriedForCurrentRead ??
    (triggerData
      ? {
          canSetSandboxAllocation: triggerData.canSetSandboxAllocation ?? false,
          sandboxSelection: triggerData.sandboxSelection,
        }
      : undefined);
  const hasCapabilitiesError = shouldRetryCapabilities && !retriedForCurrentRead;
  const isLoadingCapabilities =
    shouldRetryCapabilities && isRetryingCapabilities && !retriedForCurrentRead;

  const handleRetryCapabilities = useCallback(async () => {
    try {
      const result = await refetchCapabilities();
      if (result.data && triggerData) {
        setRetriedCapabilities({ source: triggerData, capabilities: result.data });
      }
    } catch {
      // Keep the error alert so the user can retry again.
    }
  }, [refetchCapabilities, triggerData]);

  // Fetch models only for triggers that render the editable form
  const { data: modelsData, isLoading: isLoadingModels } = useModelSelectorList(
    organizationId,
    isEditableTrigger,
    'shared_services'
  );

  // Transform models to ModelOption format
  const modelOptions = useMemo<ModelOption[]>(
    () =>
      (modelsData?.data || []).map(model => ({
        id: model.id,
        name: modelNameWithRetirement(model),
        isFree: model.isFree,
        mayTrainOnYourPrompts: model.mayTrainOnYourPrompts,
        hasUserByokAvailable: model.hasUserByokAvailable,
        variants: findModelVariantKeys(model.opencode, model.id),
      })),
    [modelsData?.data]
  );

  // Transform trigger data to form initial data
  const initialData: TriggerFormProps['initialData'] = useMemo(() => {
    if (!triggerData) return undefined;
    return {
      triggerId: triggerData.triggerId,
      targetType:
        triggerData.targetType === 'cloud_agent_chat' ? 'cloud_agent_chat' : 'cloud_agent',
      cloudAgentSessionId: triggerData.cloudAgentSessionId,
      executionUserId: triggerData.executionUserId,
      activationMode: triggerData.activationMode === 'scheduled' ? 'scheduled' : 'webhook',
      cronExpression: triggerData.cronExpression,
      cronTimezone: triggerData.cronTimezone,
      githubRepo: triggerData.githubRepo ?? '',
      mode: triggerData.mode ?? 'code',
      model: triggerData.model ?? '',
      variant: triggerData.variant ?? undefined,
      sandboxAllocation: triggerData.sandboxAllocation ?? undefined,
      promptTemplate: triggerData.promptTemplate,
      profileId: triggerData.profileId ?? undefined,
      environmentId: triggerData.environmentId,
      bodySchema: triggerData.bodySchema,
      autoCommit: triggerData.autoCommit ?? undefined,
      condenseOnComplete: triggerData.condenseOnComplete ?? undefined,
      skipIfRunning: triggerData.skipIfRunning ?? false,
      isActive: triggerData.isActive,
      webhookAuthHeader: triggerData.webhookAuthHeader ?? undefined,
      webhookAuthConfigured: triggerData.webhookAuthConfigured,
    };
  }, [triggerData]);

  // Update mutation
  const { mutateAsync: updateTrigger, isPending: isUpdatePending } = useMutation(
    trpc.webhookTriggers.update.mutationOptions({
      onSuccess: () => {
        toast.success('Webhook trigger updated successfully');
        // Invalidate the triggers list cache
        void queryClient.invalidateQueries({ queryKey: trpc.webhookTriggers.list.queryKey() });
        // Refetch current trigger data
        void refetchTrigger();
      },
      onError: err => {
        toast.error(`Failed to update trigger: ${err.message}`);
      },
    })
  );

  // Delete mutation
  const { mutateAsync: deleteTriggerAsync, isPending: isDeletePending } = useMutation(
    trpc.webhookTriggers.delete.mutationOptions({
      onSuccess: () => {
        toast.success('Webhook trigger deleted successfully');
        // Invalidate the triggers list cache
        void queryClient.invalidateQueries({ queryKey: trpc.webhookTriggers.list.queryKey() });
        // Navigate back to list (context-aware)
        void router.push(routes.list);
      },
      onError: err => {
        toast.error(`Failed to delete trigger: ${err.message}`);
      },
    })
  );

  // Handle form submission
  const handleSubmit = useCallback(
    async (formData: TriggerFormData) => {
      await updateTrigger({
        triggerId: formData.triggerId,
        cronExpression: formData.cronExpression,
        cronTimezone: formData.cronTimezone,
        mode: formData.mode,
        model: formData.model,
        variant: formData.variant,
        sandboxAllocation: formData.sandboxAllocation,
        promptTemplate: formData.promptTemplate,
        profileId: formData.profileId,
        environmentId: formData.environmentId,
        bodySchema: formData.bodySchema,
        autoCommit: formData.autoCommit ?? null,
        condenseOnComplete: formData.condenseOnComplete ?? null,
        skipIfRunning: formData.skipIfRunning,
        isActive: formData.isActive,
        webhookAuth: formData.webhookAuth.enabled
          ? {
              header: formData.webhookAuth.header,
              ...(formData.webhookAuth.secret ? { secret: formData.webhookAuth.secret } : {}),
            }
          : { header: null, secret: null },
        organizationId: organizationId ?? undefined,
      });
    },
    [updateTrigger, organizationId]
  );

  const handleSaveAndInvoke = useCallback(
    async (formData: TriggerFormData) => {
      if (saveAndInvokeInFlightRef.current) return;

      saveAndInvokeInFlightRef.current = true;
      setIsSaveAndInvoking(true);
      try {
        await handleSubmit(formData);
        await invokeTrigger(formData.triggerId);
      } catch {
        return;
      } finally {
        saveAndInvokeInFlightRef.current = false;
        setIsSaveAndInvoking(false);
      }
    },
    [handleSubmit, invokeTrigger]
  );

  // Handle cancel
  const handleCancel = useCallback(() => {
    router.push(routes.list);
  }, [router, routes.list]);

  // Handle delete
  const handleDelete = useCallback(async () => {
    await deleteTriggerAsync({
      triggerId,
      organizationId: organizationId ?? undefined,
    });
  }, [deleteTriggerAsync, triggerId, organizationId]);

  // Loading state
  if (isLoadingTrigger) {
    return (
      <>
        <div className="mb-6">
          <div className="mb-4">
            <Skeleton className="h-8 w-48" />
          </div>
          <div className="flex items-center gap-3">
            <Skeleton className="h-8 w-8 rounded-full" />
            <Skeleton className="h-9 w-64" />
          </div>
          <Skeleton className="mt-2 h-5 w-96" />
        </div>
        <Card>
          <CardHeader>
            <Skeleton className="h-6 w-32" />
            <Skeleton className="h-4 w-64" />
          </CardHeader>
          <CardContent className="space-y-6">
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-32 w-full" />
            <Skeleton className="h-10 w-full" />
          </CardContent>
        </Card>
      </>
    );
  }

  // Error/404 state
  if (triggerError) {
    const isNotFound = triggerError.message.includes('not found');
    return (
      <>
        <div className="mb-6">
          <div className="mb-4">
            <Button variant="ghost" size="sm" asChild>
              <Link href={routes.list}>
                <ArrowLeft className="mr-2 h-4 w-4" />
                Back to Webhooks / Triggers
              </Link>
            </Button>
          </div>
        </div>
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Webhook className="h-5 w-5" />
              {isNotFound ? 'Trigger Not Found' : 'Error Loading Trigger'}
            </CardTitle>
            <CardDescription>
              {isNotFound
                ? `The webhook trigger "${triggerId}" does not exist or you don't have access to it.`
                : `An error occurred while loading the trigger: ${triggerError.message}`}
            </CardDescription>
          </CardHeader>
          <CardContent>
            <div className="flex gap-2">
              <Button variant="outline" asChild>
                <Link href={routes.list}>
                  <ArrowLeft className="mr-2 h-4 w-4" />
                  Back to List
                </Link>
              </Button>
              {!isNotFound && (
                <Button variant="outline" onClick={() => refetchTrigger()}>
                  <RefreshCw className="mr-2 h-4 w-4" />
                  Retry
                </Button>
              )}
            </div>
          </CardContent>
        </Card>
      </>
    );
  }

  if (triggerData?.canEdit === false) {
    const creatorRunLock = triggerData.canEditReason === 'creator_run';
    return (
      <>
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
            <h1 className="text-3xl font-bold">{triggerId}</h1>
          </div>
          <p className="text-muted-foreground mt-2">
            {creatorRunLock
              ? 'This trigger runs as its creator. Only the trigger creator can edit it.'
              : 'Your organization role does not allow editing webhook triggers.'}
          </p>
          <div className="mt-4 flex flex-wrap gap-2">
            <Button variant="outline" size="sm" asChild>
              <Link href={routes.requests(triggerId)}>
                <ExternalLink className="mr-2 h-4 w-4" />
                View Captured Requests
              </Link>
            </Button>
          </div>
        </div>

        <Card>
          <CardHeader>
            <CardTitle className="text-lg">Trigger Details</CardTitle>
            <CardDescription>
              {creatorRunLock
                ? 'Editing is restricted to the trigger creator.'
                : 'Ask an organization owner or admin if this trigger needs a change.'}
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div>
              <p className="text-muted-foreground text-xs font-medium uppercase">Webhook URL</p>
              <code className="bg-muted mt-1 block truncate rounded-md px-3 py-2 text-xs">
                {triggerData.inboundUrl}
              </code>
            </div>
            <div>
              <p className="text-muted-foreground text-xs font-medium uppercase">Status</p>
              <p className="mt-1 text-sm">
                {triggerData.isActive ? (
                  <Badge
                    variant="outline"
                    className="border-green-500/30 bg-green-500/15 text-green-400"
                  >
                    Active
                  </Badge>
                ) : (
                  <Badge
                    variant="outline"
                    className="border-amber-500/30 bg-amber-500/15 text-amber-400"
                  >
                    Paused
                  </Badge>
                )}
              </p>
            </div>
            <div>
              <p className="text-muted-foreground text-xs font-medium uppercase">Prompt Template</p>
              <pre className="bg-muted mt-1 whitespace-pre-wrap rounded-md px-3 py-2 text-xs">
                {triggerData.promptTemplate}
              </pre>
            </div>
          </CardContent>
        </Card>
      </>
    );
  }

  const isKiloclawChat = triggerData?.targetType === 'kiloclaw_chat';
  const isScheduled = triggerData?.activationMode === 'scheduled';
  const isInvokePending = isInvoking && invokingTriggerId === triggerId;
  const isActionPending =
    isUpdatePending || isDeletePending || isInvokePending || isSaveAndInvoking;

  return (
    <>
      {/* Header */}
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
          <h1 className="text-3xl font-bold">
            {isKiloclawChat ? '' : 'Edit: '}
            {triggerId}
          </h1>
          {isKiloclawChat && (
            <Badge variant="outline" className="border-blue-500/30 bg-blue-500/15 text-blue-400">
              KiloClaw Chat
            </Badge>
          )}
        </div>
        <p className="text-muted-foreground mt-2">
          {isKiloclawChat
            ? 'This webhook sends messages to your KiloClaw Chat instance. Manage it in KiloClaw Settings.'
            : 'Update the configuration for this webhook trigger.'}
        </p>

        {/* Link to view captured requests */}
        <div className="mt-4 flex flex-wrap gap-2">
          <Button variant="outline" size="sm" asChild>
            <Link href={routes.requests(triggerId)}>
              <ExternalLink className="mr-2 h-4 w-4" />
              View Captured Requests
            </Link>
          </Button>
          {isKiloclawChat && (
            <Button variant="outline" size="sm" asChild>
              <Link href="/claw/settings">Manage in KiloClaw Settings</Link>
            </Button>
          )}
          {triggerData?.targetType === 'cloud_agent_chat' && triggerData.isActive && (
            <Button
              variant="outline"
              size="sm"
              disabled={isActionPending}
              onClick={() => {
                if (!window.confirm('Pause this trigger? Unsaved changes will be discarded.')) {
                  return;
                }
                void updateTrigger({ triggerId, organizationId, isActive: false }).catch(
                  () => undefined
                );
              }}
            >
              Pause trigger
            </Button>
          )}
        </div>
      </div>

      {isKiloclawChat ? (
        // KiloClaw Chat triggers — read-only summary, managed in KiloClaw Settings
        <Card>
          <CardHeader>
            <CardTitle className="text-lg">Trigger Details</CardTitle>
            <CardDescription className="text-blue-400">
              This trigger is managed from KiloClaw Settings. Use the link above to edit the prompt
              template, pause/resume, or rotate the URL.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div>
              <p className="text-muted-foreground text-xs font-medium uppercase">Webhook URL</p>
              <code className="bg-muted mt-1 block truncate rounded-md px-3 py-2 text-xs">
                {triggerData?.inboundUrl}
              </code>
            </div>
            <div className="flex gap-8">
              <div>
                <p className="text-muted-foreground text-xs font-medium uppercase">Status</p>
                <p className="mt-1 text-sm">
                  {triggerData?.isActive ? (
                    <Badge
                      variant="outline"
                      className="border-green-500/30 bg-green-500/15 text-green-400"
                    >
                      Active
                    </Badge>
                  ) : (
                    <Badge
                      variant="outline"
                      className="border-amber-500/30 bg-amber-500/15 text-amber-400"
                    >
                      Paused
                    </Badge>
                  )}
                </p>
              </div>
              <div>
                <p className="text-muted-foreground text-xs font-medium uppercase">Target Type</p>
                <p className="mt-1 text-sm">KiloClaw Chat</p>
              </div>
            </div>
            <div>
              <p className="text-muted-foreground text-xs font-medium uppercase">Prompt Template</p>
              <pre className="bg-muted mt-1 whitespace-pre-wrap rounded-md px-3 py-2 text-xs">
                {triggerData?.promptTemplate}
              </pre>
            </div>
          </CardContent>
        </Card>
      ) : (
        // Cloud Agent triggers — full editable form
        <TriggerForm
          mode="edit"
          organizationId={organizationId}
          initialData={initialData}
          repositories={EMPTY_REPOSITORIES}
          isLoadingRepositories={false}
          models={modelOptions}
          isLoadingModels={isLoadingModels}
          canSetSandboxAllocation={capabilities?.canSetSandboxAllocation ?? false}
          sandboxSelection={capabilities?.sandboxSelection}
          isLoadingCapabilities={isLoadingCapabilities}
          hasCapabilitiesError={hasCapabilitiesError}
          onRetryCapabilities={handleRetryCapabilities}
          onSubmit={handleSubmit}
          onSaveAndInvoke={
            !isKiloclawChat && isScheduled && triggerData?.canRun ? handleSaveAndInvoke : undefined
          }
          onCancel={handleCancel}
          onDelete={handleDelete}
          isLoading={isActionPending}
          inboundUrl={triggerData?.inboundUrl}
        />
      )}
    </>
  );
}
