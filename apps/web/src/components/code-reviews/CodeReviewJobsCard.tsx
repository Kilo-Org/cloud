'use client';

import { type FormEvent, type ReactNode, useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  ExternalLink,
  GitPullRequest,
  Loader2,
  AlertCircle,
  ChevronDown,
  ChevronUp,
  ChevronLeft,
  ChevronRight,
  RotateCcw,
  Ban,
  Plus,
} from 'lucide-react';
import { getCodeReviewStatusIcon } from './code-review-status-icons';
import { getManualJobUrlError } from './manual-job-url-error';
import { toast } from 'sonner';
import { useTRPC } from '@/lib/trpc/utils';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { formatDistanceToNow } from 'date-fns';
import { CodeReviewStreamView } from './CodeReviewStreamView';
import { useOrganizationModels } from '@/components/cloud-agent/hooks/useOrganizationModels';
import { ModelCombobox, type ModelOption } from '@/components/shared/ModelCombobox';
import { PRIMARY_DEFAULT_MODEL } from '@kilocode/web-shared/lib/ai-gateway/models';
import { Switch } from '@/components/ui/switch';
import {
  COUNCIL_AGGREGATION_STRATEGIES,
  DEFAULT_COUNCIL_AGGREGATION_STRATEGY,
  type CouncilAggregationStrategy,
} from '@kilocode/db/schema-types';
import {
  COUNCIL_MIN_SPECIALISTS,
  formatAggregationStrategy,
} from '@kilocode/worker-utils/code-review-council';
import { CouncilSpecialistPicker } from './CouncilSpecialistPicker';
import {
  buildCouncilSpecialists,
  countEnabledSelections,
  defaultCouncilSelections,
  type CouncilSpecialistSelection,
} from '@/lib/code-reviews/core/council-selection';
import {
  getModelVariants,
  resolveThinkingEffort,
  thinkingEffortLabel,
} from '@/lib/code-reviews/core/model-variants';
import {
  getCodeReviewActionRequiredCopy,
  getCodeReviewActionRequiredRecoveryHref,
  getGitLabProjectUrlFromReviewUrl,
  isCodeReviewActionRequiredReason,
  type CodeReviewActionRequiredProjectContext,
} from '@/lib/code-reviews/action-required-shared';
import {
  getCodeReviewRepositoryUrl,
  getCodeReviewDetailHref,
  type CodeReviewUiPlatform,
} from '@/lib/code-reviews/code-review-links';
import { toSafeHttpUrl } from '@/lib/safe-http-url';
import { getCodeReviewCancellationCopy } from '@/lib/code-reviews/cancellation-copy';
import { getCodeReviewFailureRecovery } from '@/lib/code-reviews/error-recovery';
import { getCodeReviewTerminalReasonCopy } from '@/lib/code-reviews/terminal-reason-copy';
import {
  CODE_REVIEW_PLATFORM_CAPABILITIES,
  CODE_REVIEW_STATUS_LABELS,
  MANUAL_REVIEW_INSTRUCTIONS_MAX_LENGTH,
  canRetriggerReview,
  hasInFlightReview,
  isCancellableReviewStatus,
  isManualReviewPlatform,
  type CodeReviewStatus,
} from '@kilocode/app-shared/code-review';

type Platform = CodeReviewUiPlatform;

type CodeReviewJobsCardProps = {
  organizationId?: string;
  platform?: Platform;
  localCodeReviewDevelopmentEnabled?: boolean;
  defaultModelSlug?: string | null;
  defaultThinkingEffort?: string | null;
  /** Whether the council UI availability gate is enabled for this owner. */
  councilUiEnabled?: boolean;
};

const PAGE_SIZE = 10;
const DEFAULT_THINKING_EFFORT_VALUE = '__default__';

function selectInitialManualJobModel(params: {
  configuredModelSlug?: string | null;
  defaultModel?: string;
  modelOptions: ModelOption[];
}): string {
  const configuredModelSlug = params.configuredModelSlug?.trim();
  if (configuredModelSlug && params.modelOptions.some(model => model.id === configuredModelSlug)) {
    return configuredModelSlug;
  }
  if (params.defaultModel && params.modelOptions.some(model => model.id === params.defaultModel)) {
    return params.defaultModel;
  }
  if (params.modelOptions.some(model => model.id === PRIMARY_DEFAULT_MODEL)) {
    return PRIMARY_DEFAULT_MODEL;
  }
  return (
    params.modelOptions[0]?.id ??
    configuredModelSlug ??
    params.defaultModel ??
    PRIMARY_DEFAULT_MODEL
  );
}

function selectInitialManualJobThinkingEffort(
  configuredThinkingEffort: string | null | undefined,
  modelSlug: string,
  modelOptions: ModelOption[],
  isCatalogLoaded: boolean
): string | null {
  return resolveThinkingEffort({
    thinkingEffort: configuredThinkingEffort,
    modelSlug,
    modelOptions,
    catalogLoaded: isCatalogLoaded,
  });
}

export function CodeReviewJobsCard({
  organizationId,
  platform = 'github',
  localCodeReviewDevelopmentEnabled = false,
  defaultModelSlug,
  defaultThinkingEffort,
  councilUiEnabled = false,
}: CodeReviewJobsCardProps) {
  const [expandedReviewId, setExpandedReviewId] = useState<string | null>(null);
  const [currentPage, setCurrentPage] = useState(1);
  const [actionInProgressId, setActionInProgressId] = useState<string | null>(null);
  const [manualJobDialogOpen, setManualJobDialogOpen] = useState(false);
  const [manualJobUrl, setManualJobUrl] = useState('');
  const [manualJobUrlTouched, setManualJobUrlTouched] = useState(false);
  const [manualJobModelSlug, setManualJobModelSlug] = useState(
    defaultModelSlug ?? PRIMARY_DEFAULT_MODEL
  );
  const [manualJobThinkingEffort, setManualJobThinkingEffort] = useState<string | null>(null);
  const [manualJobInstructions, setManualJobInstructions] = useState('');
  const [manualJobCouncilEnabled, setManualJobCouncilEnabled] = useState(false);
  const [manualJobCouncilAggregation, setManualJobCouncilAggregation] =
    useState<CouncilAggregationStrategy>(DEFAULT_COUNCIL_AGGREGATION_STRATEGY);
  const [manualJobCouncilSelections, setManualJobCouncilSelections] = useState<
    Record<string, CouncilSpecialistSelection>
  >(() => defaultCouncilSelections());
  const [manualJobSubmitted, setManualJobSubmitted] = useState(false);
  const [manualJobSubmitError, setManualJobSubmitError] = useState<string | null>(null);

  const capabilities = CODE_REVIEW_PLATFORM_CAPABILITIES[platform];
  const councilControlsEnabled = capabilities.council && councilUiEnabled;
  const manualJobCouncilEnabledCount = countEnabledSelections(manualJobCouncilSelections);
  const manualJobCouncilBelowMin =
    manualJobCouncilEnabled && manualJobCouncilEnabledCount < COUNCIL_MIN_SPECIALISTS;

  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const router = useRouter();
  const manualJobSupported = capabilities.manualReview;
  const { modelOptions, isLoadingModels, isCatalogLoaded, defaultModel } = useOrganizationModels(
    organizationId,
    'shared_services',
    manualJobSupported && manualJobDialogOpen
  );

  const offset = (currentPage - 1) * PAGE_SIZE;
  const prLabel = platform === 'gitlab' ? 'merge requests' : 'pull requests';
  const changeLabel = platform === 'gitlab' ? 'merge request' : 'pull request';
  const platformLabel = capabilities.label;
  const urlPlaceholder =
    platform === 'gitlab'
      ? 'https://gitlab.com/group/project/-/merge_requests/123'
      : 'https://github.com/owner/repo/pull/123';
  const manualJobAvailableThinkingEfforts = getModelVariants(modelOptions, manualJobModelSlug);
  const manualJobUrlError = isManualReviewPlatform(platform)
    ? getManualJobUrlError(manualJobUrl, platform, localCodeReviewDevelopmentEnabled)
    : null;
  const showManualJobUrlError = (manualJobUrlTouched || manualJobSubmitted) && manualJobUrlError;
  const manualJobModelAllowed = modelOptions.some(model => model.id === manualJobModelSlug);
  const manualJobModelError =
    manualJobSubmitted &&
    !isLoadingModels &&
    (!manualJobModelSlug || modelOptions.length === 0 || !manualJobModelAllowed)
      ? 'Select a model available for this account.'
      : null;

  // Fetch code reviews with auto-refresh every 5 seconds if there are active jobs
  const { data, isLoading, isFetching } = useQuery({
    ...(organizationId
      ? trpc.codeReviews.listForOrganization.queryOptions({
          organizationId,
          limit: PAGE_SIZE,
          offset,
          platform,
        })
      : trpc.codeReviews.listForUser.queryOptions({
          limit: PAGE_SIZE,
          offset,
          platform,
        })),
    refetchInterval: query => {
      const result = query.state.data;
      if (!result || !result.success) return false;
      const reviews = result.reviews || [];
      return hasInFlightReview(reviews) ? 5000 : false; // Poll every 5s if active jobs
    },
  });

  const orgCreateManualReviewJobMutation = useMutation(
    trpc.organizations.reviewAgent.createManualReviewJob.mutationOptions({
      onSuccess: data => {
        void handleManualJobCreated(data);
      },
      onError: error => {
        setManualJobSubmitError(error.message);
        toast.error('Could not start Code Reviewer job', {
          description: error.message,
        });
      },
    })
  );

  const personalCreateManualReviewJobMutation = useMutation(
    trpc.personalReviewAgent.createManualReviewJob.mutationOptions({
      onSuccess: data => {
        void handleManualJobCreated(data);
      },
      onError: error => {
        setManualJobSubmitError(error.message);
        toast.error('Could not start Code Reviewer job', {
          description: error.message,
        });
      },
    })
  );

  const isManualJobSubmitting = organizationId
    ? orgCreateManualReviewJobMutation.isPending
    : personalCreateManualReviewJobMutation.isPending;
  const manualJobSubmitDisabled =
    isManualJobSubmitting ||
    isLoadingModels ||
    modelOptions.length === 0 ||
    !manualJobModelAllowed ||
    manualJobCouncilBelowMin;

  useEffect(() => {
    if (!manualJobDialogOpen || !isCatalogLoaded) return;
    if (
      manualJobThinkingEffort &&
      !manualJobAvailableThinkingEfforts.includes(manualJobThinkingEffort)
    ) {
      setManualJobThinkingEffort(null);
    }
  }, [
    isCatalogLoaded,
    manualJobAvailableThinkingEfforts,
    manualJobDialogOpen,
    manualJobThinkingEffort,
  ]);

  useEffect(() => {
    if (!manualJobDialogOpen || modelOptions.length === 0 || manualJobModelAllowed) {
      return;
    }

    const nextModelSlug = selectInitialManualJobModel({
      configuredModelSlug: defaultModelSlug,
      defaultModel,
      modelOptions,
    });
    setManualJobModelSlug(nextModelSlug);
    setManualJobThinkingEffort(
      selectInitialManualJobThinkingEffort(
        defaultThinkingEffort,
        nextModelSlug,
        modelOptions,
        isCatalogLoaded
      )
    );
  }, [
    defaultModel,
    defaultModelSlug,
    defaultThinkingEffort,
    isCatalogLoaded,
    manualJobDialogOpen,
    manualJobModelAllowed,
    modelOptions,
  ]);

  function resetManualJobForm() {
    const nextModelSlug = selectInitialManualJobModel({
      configuredModelSlug: defaultModelSlug,
      defaultModel,
      modelOptions,
    });
    setManualJobUrl('');
    setManualJobUrlTouched(false);
    setManualJobModelSlug(nextModelSlug);
    setManualJobThinkingEffort(
      selectInitialManualJobThinkingEffort(
        defaultThinkingEffort,
        nextModelSlug,
        modelOptions,
        isCatalogLoaded
      )
    );
    setManualJobInstructions('');
    setManualJobCouncilEnabled(false);
    setManualJobCouncilAggregation(DEFAULT_COUNCIL_AGGREGATION_STRATEGY);
    setManualJobCouncilSelections(defaultCouncilSelections());
    setManualJobSubmitted(false);
    setManualJobSubmitError(null);
  }

  function handleManualJobDialogOpenChange(open: boolean) {
    setManualJobDialogOpen(open);
    if (open || !isManualJobSubmitting) {
      resetManualJobForm();
    }
  }

  const invalidateJobsList = useCallback(async () => {
    await queryClient.invalidateQueries({
      queryKey: organizationId
        ? trpc.codeReviews.listForOrganization.queryKey({
            organizationId,
            limit: PAGE_SIZE,
            offset,
            platform,
          })
        : trpc.codeReviews.listForUser.queryKey({ limit: PAGE_SIZE, offset, platform }),
    });
  }, [queryClient, organizationId, trpc, offset, platform]);

  const handleStreamComplete = useCallback(() => {
    void invalidateJobsList();
  }, [invalidateJobsList]);

  async function handleManualJobCreated(data: {
    reviewId: string;
    outputMode: 'provider' | 'kilo';
  }) {
    toast.success('Code Reviewer job started', {
      description:
        data.outputMode === 'kilo'
          ? 'Findings will appear in Kilo and will not be posted.'
          : `Findings will be posted to ${platformLabel} when the job completes.`,
    });
    await invalidateJobsList();
    setManualJobDialogOpen(false);
    resetManualJobForm();
    router.push(getCodeReviewDetailHref(data.reviewId, organizationId));
  }

  function handleManualJobSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setManualJobSubmitted(true);
    setManualJobUrlTouched(true);
    setManualJobSubmitError(null);

    if (manualJobUrlError) {
      return;
    }

    if (!manualJobModelSlug || modelOptions.length === 0 || !manualJobModelAllowed) {
      return;
    }

    if (!isManualReviewPlatform(platform)) {
      setManualJobSubmitError(`Manual Code Reviewer jobs are not supported for ${platformLabel}.`);
      return;
    }

    if (manualJobCouncilEnabled && manualJobCouncilEnabledCount < COUNCIL_MIN_SPECIALISTS) {
      setManualJobSubmitError(`Select at least ${COUNCIL_MIN_SPECIALISTS} council specialists.`);
      return;
    }

    const council =
      councilControlsEnabled && manualJobCouncilEnabled
        ? {
            enabled: true,
            aggregation_strategy: manualJobCouncilAggregation,
            specialists: buildCouncilSpecialists(manualJobCouncilSelections),
          }
        : undefined;

    const input = {
      platform,
      url: manualJobUrl.trim(),
      modelSlug: manualJobModelSlug,
      thinkingEffort: manualJobThinkingEffort,
      instructions: manualJobInstructions.trim() || undefined,
      council,
    };

    if (organizationId) {
      orgCreateManualReviewJobMutation.mutate({ organizationId, ...input });
    } else {
      personalCreateManualReviewJobMutation.mutate(input);
    }
  }

  function renderJobsCardHeader(description: ReactNode) {
    return (
      <CardHeader className="gap-4 sm:flex-row sm:items-start sm:justify-between">
        <div className="space-y-1.5">
          <CardTitle className="flex items-center gap-2">
            <GitPullRequest className="h-5 w-5" />
            Code Review Jobs
          </CardTitle>
          <CardDescription>{description}</CardDescription>
        </div>
        {manualJobSupported && (
          <Button className="w-full gap-2 sm:w-auto" onClick={() => setManualJobDialogOpen(true)}>
            <Plus className="h-4 w-4" />
            New job
          </Button>
        )}
      </CardHeader>
    );
  }

  const manualJobDialog = manualJobSupported ? (
    <Dialog open={manualJobDialogOpen} onOpenChange={handleManualJobDialogOpenChange}>
      <DialogContent className="grid max-h-[85vh] max-w-lg grid-rows-[auto_minmax(0,1fr)_auto]">
        <DialogHeader>
          <DialogTitle>Start Code Reviewer job</DialogTitle>
          <DialogDescription>
            Review one {platformLabel} {changeLabel} with the selected model and instructions.
          </DialogDescription>
        </DialogHeader>
        <form
          id="manual-code-review-job-form"
          onSubmit={handleManualJobSubmit}
          className="min-h-0 overflow-y-auto pr-1"
        >
          <div className="flex flex-col gap-4">
            {localCodeReviewDevelopmentEnabled && (
              <Alert>
                <AlertCircle className="h-4 w-4" />
                <AlertTitle>Local read-only job</AlertTitle>
                <AlertDescription>
                  Public github.com and gitlab.com changes are supported. Kilo will not post
                  comments, statuses, or reactions.
                </AlertDescription>
              </Alert>
            )}

            {manualJobSubmitError && (
              <Alert variant="destructive">
                <AlertCircle className="h-4 w-4" />
                <AlertTitle>Can&apos;t start Code Reviewer job</AlertTitle>
                <AlertDescription>{manualJobSubmitError}</AlertDescription>
              </Alert>
            )}

            <div className="space-y-2">
              <Label htmlFor="manual-code-review-url">{platformLabel} URL</Label>
              <Input
                id="manual-code-review-url"
                type="url"
                value={manualJobUrl}
                onChange={event => setManualJobUrl(event.target.value)}
                onBlur={() => setManualJobUrlTouched(true)}
                placeholder={urlPlaceholder}
                aria-invalid={!!showManualJobUrlError}
                aria-describedby={
                  showManualJobUrlError
                    ? 'manual-code-review-url-error'
                    : 'manual-code-review-url-help'
                }
                disabled={isManualJobSubmitting}
              />
              {showManualJobUrlError ? (
                <p id="manual-code-review-url-error" className="text-destructive text-sm">
                  {manualJobUrlError}
                </p>
              ) : (
                <p id="manual-code-review-url-help" className="text-muted-foreground text-sm">
                  Paste the {changeLabel} URL from the selected {platformLabel} tab.
                </p>
              )}
            </div>

            <div className="space-y-2">
              <ModelCombobox
                label="Model"
                models={modelOptions}
                value={manualJobModelSlug}
                onValueChange={setManualJobModelSlug}
                isLoading={isLoadingModels}
                helperText="Choose the model for this review only."
                disabled={isManualJobSubmitting}
                required
                modal
              />
              {manualJobModelError && (
                <p className="text-destructive text-sm">{manualJobModelError}</p>
              )}
            </div>

            {manualJobAvailableThinkingEfforts.length > 0 && (
              <div className="space-y-2">
                <Label htmlFor="manual-code-review-thinking-effort">Thinking effort</Label>
                <Select
                  value={manualJobThinkingEffort ?? DEFAULT_THINKING_EFFORT_VALUE}
                  onValueChange={value =>
                    setManualJobThinkingEffort(
                      value === DEFAULT_THINKING_EFFORT_VALUE ? null : value
                    )
                  }
                  disabled={isManualJobSubmitting}
                >
                  <SelectTrigger id="manual-code-review-thinking-effort" className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={DEFAULT_THINKING_EFFORT_VALUE}>Default</SelectItem>
                    {manualJobAvailableThinkingEfforts.map(variant => (
                      <SelectItem key={variant} value={variant}>
                        {thinkingEffortLabel(variant)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <p className="text-muted-foreground text-sm">
                  Configure the model&apos;s reasoning intensity for this job.
                </p>
              </div>
            )}

            <div className="space-y-2">
              <Label htmlFor="manual-code-review-instructions">Instructions</Label>
              <Textarea
                id="manual-code-review-instructions"
                value={manualJobInstructions}
                onChange={event => setManualJobInstructions(event.target.value)}
                maxLength={MANUAL_REVIEW_INSTRUCTIONS_MAX_LENGTH}
                placeholder="Focus on the risk areas that matter for this change."
                className="min-h-28 resize-none"
                disabled={isManualJobSubmitting}
              />
              <p className="text-muted-foreground text-sm">
                Optional one-off instructions for this review. {manualJobInstructions.length}/
                {MANUAL_REVIEW_INSTRUCTIONS_MAX_LENGTH} characters.
              </p>
            </div>

            {councilControlsEnabled && (
              <div className="space-y-3 rounded-md border p-3">
                <div className="flex items-start justify-between gap-3">
                  <div className="grid gap-1 leading-none">
                    <Label htmlFor="manual-code-review-council" className="font-medium">
                      Council review
                    </Label>
                    <p className="text-muted-foreground text-sm">
                      Run multiple specialists, each on its own model, and combine their votes.
                    </p>
                  </div>
                  <Switch
                    id="manual-code-review-council"
                    checked={manualJobCouncilEnabled}
                    onCheckedChange={setManualJobCouncilEnabled}
                    disabled={isManualJobSubmitting}
                    aria-label="Enable council review"
                  />
                </div>

                {manualJobCouncilEnabled && (
                  <div className="space-y-4">
                    <CouncilSpecialistPicker
                      selections={manualJobCouncilSelections}
                      onChange={setManualJobCouncilSelections}
                      modelOptions={modelOptions}
                      isLoadingModels={isLoadingModels}
                      isCatalogLoaded={isCatalogLoaded}
                      disabled={isManualJobSubmitting}
                      defaultModelSlug={manualJobModelSlug}
                      modal
                    />

                    <div className="space-y-2">
                      <Label htmlFor="manual-code-review-council-aggregation">
                        Governance decision
                      </Label>
                      <Select
                        value={manualJobCouncilAggregation}
                        onValueChange={value =>
                          setManualJobCouncilAggregation(value as CouncilAggregationStrategy)
                        }
                        disabled={isManualJobSubmitting}
                      >
                        <SelectTrigger
                          id="manual-code-review-council-aggregation"
                          className="w-full"
                        >
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          {COUNCIL_AGGREGATION_STRATEGIES.map(strategy => (
                            <SelectItem key={strategy} value={strategy}>
                              {formatAggregationStrategy(strategy)}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                      <p
                        className={
                          manualJobCouncilBelowMin
                            ? 'text-destructive text-sm'
                            : 'text-muted-foreground text-sm'
                        }
                      >
                        Select {COUNCIL_MIN_SPECIALISTS}–4 specialists.{' '}
                        {manualJobCouncilEnabledCount} selected.
                      </p>
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        </form>
        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            onClick={() => setManualJobDialogOpen(false)}
            disabled={isManualJobSubmitting}
          >
            Cancel
          </Button>
          <Button
            type="submit"
            form="manual-code-review-job-form"
            disabled={manualJobSubmitDisabled}
          >
            {isManualJobSubmitting && <Loader2 className="h-4 w-4 animate-spin" />}
            Start job
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  ) : null;

  // Retrigger mutation for failed/cancelled/interrupted reviews
  const retriggerMutation = useMutation(
    trpc.codeReviews.retrigger.mutationOptions({
      onSuccess: async result => {
        if (!result.success) {
          // Dispatch marked the review failed again, so the retry never started.
          toast.error('Failed to retrigger code review', {
            description: result.error,
          });
        } else {
          toast.success('Code review retriggered', {
            description: 'The code review has been queued for processing.',
          });
        }
        setActionInProgressId(null);
        // Invalidate the query to refetch the list
        await queryClient.invalidateQueries({
          queryKey: organizationId
            ? trpc.codeReviews.listForOrganization.queryKey({
                organizationId,
                limit: PAGE_SIZE,
                offset,
                platform,
              })
            : trpc.codeReviews.listForUser.queryKey({ limit: PAGE_SIZE, offset, platform }),
        });
      },
      onError: error => {
        toast.error('Failed to retrigger code review', {
          description: error.message,
        });
        setActionInProgressId(null);
      },
    })
  );

  // Cancel mutation for pending/queued/running reviews
  const cancelMutation = useMutation(
    trpc.codeReviews.cancel.mutationOptions({
      onSuccess: async () => {
        toast.success('Code review cancelled', {
          description: 'The code review has been cancelled.',
        });
        setActionInProgressId(null);
        // Invalidate the query to refetch the list
        await queryClient.invalidateQueries({
          queryKey: organizationId
            ? trpc.codeReviews.listForOrganization.queryKey({
                organizationId,
                limit: PAGE_SIZE,
                offset,
                platform,
              })
            : trpc.codeReviews.listForUser.queryKey({ limit: PAGE_SIZE, offset, platform }),
        });
      },
      onError: error => {
        toast.error('Failed to cancel code review', {
          description: error.message,
        });
        setActionInProgressId(null);
      },
    })
  );

  if (isLoading) {
    return (
      <>
        <Card>{renderJobsCardHeader('Loading jobs...')}</Card>
        {manualJobDialog}
      </>
    );
  }

  const reviews = data?.success ? data.reviews : [];
  const total = data?.success ? data.total : 0;
  const hasMore = data?.success ? data.hasMore : false;
  const totalPages = Math.ceil(total / PAGE_SIZE);
  const hasPrevious = currentPage > 1;
  const hasNext = hasMore;

  // Show empty state only on first page with no reviews
  if (reviews.length === 0 && currentPage === 1) {
    return (
      <>
        <Card>
          {renderJobsCardHeader('No code reviews yet')}
          <CardContent>
            <p className="text-muted-foreground text-sm">
              Code review jobs will appear here when {prLabel} are reviewed.
            </p>
          </CardContent>
        </Card>
        {manualJobDialog}
      </>
    );
  }

  return (
    <>
      <Card>
        {renderJobsCardHeader(
          total > 0 ? (
            <>
              Showing {offset + 1}-{Math.min(offset + reviews.length, total)} of {total} code
              reviews
            </>
          ) : (
            'No code reviews'
          )
        )}
        <CardContent>
          <div className="space-y-3">
            {reviews.map(review => {
              const statusInfo = getCodeReviewStatusIcon(review.status);
              const statusLabel =
                CODE_REVIEW_STATUS_LABELS[review.status as CodeReviewStatus] ?? review.status;
              const StatusIcon = statusInfo.icon;
              const isExpanded = expandedReviewId === review.id;
              const canShowStream = ['running', 'queued'].includes(review.status);
              const actionRequiredReason = isCodeReviewActionRequiredReason(review.terminal_reason)
                ? review.terminal_reason
                : null;
              const actionRequiredProjectContext:
                | CodeReviewActionRequiredProjectContext
                | undefined =
                actionRequiredReason === 'gitlab_project_access_required'
                  ? {
                      projectFullName: review.repo_full_name,
                      projectUrl: getGitLabProjectUrlFromReviewUrl(review.pr_url),
                    }
                  : undefined;
              const actionRequiredCopy = actionRequiredReason
                ? getCodeReviewActionRequiredCopy(
                    actionRequiredReason,
                    actionRequiredProjectContext
                  )
                : null;
              const actionRequiredRecoveryHref = actionRequiredReason
                ? getCodeReviewActionRequiredRecoveryHref(
                    actionRequiredReason,
                    organizationId,
                    platform,
                    actionRequiredProjectContext
                  )
                : null;
              const terminalReasonCopy = getCodeReviewTerminalReasonCopy(review.terminal_reason, {
                platform: review.platform,
                organizationId,
              });
              const failureRecovery = actionRequiredReason
                ? null
                : (getCodeReviewFailureRecovery(review.error_message, organizationId) ??
                  terminalReasonCopy?.recovery ??
                  null);
              const repositoryUrl = toSafeHttpUrl(
                getCodeReviewRepositoryUrl(platform, review.pr_url)
              );
              const prUrl = toSafeHttpUrl(review.pr_url);

              return (
                <div key={review.id} className="space-y-2">
                  <div className="hover:bg-muted/50 flex items-start gap-3 rounded-lg border p-3 transition-colors">
                    {/* Status Icon */}
                    <div className="mt-1">
                      <StatusIcon
                        className={`h-5 w-5 ${review.status === 'running' ? 'animate-spin' : ''} ${
                          review.status === 'completed'
                            ? 'text-green-500'
                            : review.status === 'failed'
                              ? 'text-red-500'
                              : 'text-muted-foreground'
                        }`}
                      />
                    </div>

                    {/* PR Info */}
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0 flex-1">
                          <Link
                            href={getCodeReviewDetailHref(review.id, organizationId)}
                            className="text-foreground hover:text-primary text-sm font-medium transition-colors hover:underline"
                          >
                            {review.pr_title}
                          </Link>
                          <div className="text-muted-foreground mt-0.5 flex items-center gap-2 text-xs">
                            {repositoryUrl ? (
                              <a
                                href={repositoryUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="hover:text-primary transition-colors hover:underline"
                              >
                                {review.repo_full_name}
                              </a>
                            ) : (
                              <span>{review.repo_full_name}</span>
                            )}
                            <span>&middot;</span>
                            {prUrl ? (
                              <a
                                href={prUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="hover:text-primary inline-flex items-center gap-1 transition-colors hover:underline"
                              >
                                #{review.pr_number}
                                <ExternalLink className="h-3 w-3" />
                              </a>
                            ) : (
                              <span>#{review.pr_number}</span>
                            )}
                            <span>&middot;</span>
                            <span>by @{review.pr_author}</span>
                          </div>
                        </div>

                        {/* Status Badge */}
                        <Badge variant={statusInfo.variant} className="gap-1 whitespace-nowrap">
                          <StatusIcon
                            className={`h-3 w-3 ${review.status === 'running' ? 'animate-spin' : ''}`}
                          />
                          {statusLabel}
                        </Badge>
                      </div>

                      {/* Timestamps & Session Link */}
                      <div className="text-muted-foreground flex items-center gap-3 text-xs">
                        {review.started_at && (
                          <span>
                            Started{' '}
                            {formatDistanceToNow(new Date(review.started_at), { addSuffix: true })}
                          </span>
                        )}
                        {review.completed_at && (
                          <span>
                            Completed{' '}
                            {formatDistanceToNow(new Date(review.completed_at), {
                              addSuffix: true,
                            })}
                          </span>
                        )}
                        {!review.started_at && (
                          <span>
                            Created{' '}
                            {formatDistanceToNow(new Date(review.created_at), { addSuffix: true })}
                          </span>
                        )}
                      </div>

                      {/* Error Message. Reasons with customer-facing copy render
                          muted instead of destructive: the cause is stated
                          plainly and nothing is broken on our side. Cancelled
                          and interrupted rows get the same treatment. */}
                      {(() => {
                        if (terminalReasonCopy) {
                          return (
                            <div className="text-muted-foreground mt-1 text-xs">
                              {terminalReasonCopy.label}: {terminalReasonCopy.message}
                            </div>
                          );
                        }
                        const cancellationCopy = getCodeReviewCancellationCopy({
                          status: review.status,
                          terminalReason: review.terminal_reason,
                          errorMessage: review.error_message,
                          platform: review.platform,
                        });
                        if (cancellationCopy) {
                          return (
                            <div className="text-muted-foreground mt-1 text-xs">
                              {cancellationCopy.label}: {cancellationCopy.message}
                            </div>
                          );
                        }
                        return review.error_message ? (
                          <div className="text-destructive mt-1 text-xs">
                            Error: {review.error_message}
                          </div>
                        ) : null;
                      })()}

                      {/* View Progress Button */}
                      {canShowStream && (
                        <div className="mt-2">
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() => setExpandedReviewId(isExpanded ? null : review.id)}
                            className="gap-2"
                          >
                            {isExpanded ? (
                              <>
                                <ChevronUp className="h-3 w-3" />
                                Hide Progress
                              </>
                            ) : (
                              <>
                                <ChevronDown className="h-3 w-3" />
                                View Progress
                              </>
                            )}
                          </Button>
                        </div>
                      )}

                      {/* Action Buttons */}
                      <div className="mt-2 flex gap-2">
                        {/* Cancel Button for pending/queued/running reviews */}
                        {isCancellableReviewStatus(review.status) && (
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() => {
                              setActionInProgressId(review.id);
                              cancelMutation.mutate({ reviewId: review.id });
                            }}
                            disabled={actionInProgressId === review.id && cancelMutation.isPending}
                            className="gap-2"
                          >
                            <Ban
                              className={`h-3 w-3 ${actionInProgressId === review.id && cancelMutation.isPending ? 'animate-spin' : ''}`}
                            />
                            {actionInProgressId === review.id && cancelMutation.isPending
                              ? 'Cancelling...'
                              : 'Cancel'}
                          </Button>
                        )}

                        {/* Retry Button for failed/cancelled/interrupted reviews, except one a newer commit replaced */}
                        {canRetriggerReview(review) &&
                          actionRequiredCopy &&
                          actionRequiredRecoveryHref && (
                            <Button variant="outline" size="sm" asChild className="gap-2">
                              {actionRequiredRecoveryHref.startsWith('mailto:') ? (
                                <a href={actionRequiredRecoveryHref}>
                                  {actionRequiredCopy.recoveryLabel}
                                  <ExternalLink className="h-3 w-3" />
                                </a>
                              ) : /^https?:\/\//i.test(actionRequiredRecoveryHref) ? (
                                <a
                                  href={actionRequiredRecoveryHref}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                >
                                  {actionRequiredCopy.recoveryLabel}
                                  <ExternalLink className="h-3 w-3" />
                                </a>
                              ) : (
                                <Link href={actionRequiredRecoveryHref}>
                                  {actionRequiredCopy.recoveryLabel}
                                  <ExternalLink className="h-3 w-3" />
                                </Link>
                              )}
                            </Button>
                          )}
                        {canRetriggerReview(review) && !actionRequiredReason && (
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() => {
                              setActionInProgressId(review.id);
                              retriggerMutation.mutate({ reviewId: review.id });
                            }}
                            disabled={
                              actionInProgressId === review.id && retriggerMutation.isPending
                            }
                            className="gap-2"
                          >
                            <RotateCcw
                              className={`h-3 w-3 ${actionInProgressId === review.id && retriggerMutation.isPending ? 'animate-spin [animation-direction:reverse]' : ''}`}
                            />
                            {actionInProgressId === review.id && retriggerMutation.isPending
                              ? 'Retrying...'
                              : 'Retry'}
                          </Button>
                        )}
                        {canRetriggerReview(review) && failureRecovery && (
                          <Button variant="outline" size="sm" asChild className="gap-2">
                            <Link href={failureRecovery.href}>
                              {failureRecovery.label}
                              <ExternalLink className="h-3 w-3" />
                            </Link>
                          </Button>
                        )}
                      </div>
                    </div>
                  </div>

                  {/* Streaming View (Expanded) */}
                  {isExpanded && canShowStream && (
                    <CodeReviewStreamView
                      reviewId={review.id}
                      reviewStatusHint={review.status}
                      agentVersionHint={review.agent_version}
                      organizationIdHint={review.owned_by_organization_id ?? undefined}
                      isOrganizationReviewHint={Boolean(review.owned_by_organization_id)}
                      onComplete={handleStreamComplete}
                    />
                  )}
                </div>
              );
            })}
          </div>

          {/* Pagination Controls */}
          {total > PAGE_SIZE && (
            <div className="mt-4 flex items-center justify-between border-t pt-4">
              <div className="text-muted-foreground text-sm">
                Page {currentPage} of {totalPages}
              </div>
              <div className="flex items-center gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => setCurrentPage(p => Math.max(1, p - 1))}
                  disabled={!hasPrevious || isFetching}
                  className="flex items-center gap-1"
                >
                  <ChevronLeft className="h-4 w-4" />
                  Previous
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => setCurrentPage(p => p + 1)}
                  disabled={!hasNext || isFetching}
                  className="flex items-center gap-1"
                >
                  Next
                  <ChevronRight className="h-4 w-4" />
                </Button>
              </div>
            </div>
          )}
        </CardContent>
      </Card>
      {manualJobDialog}
    </>
  );
}
