'use client';

import { useEffect } from 'react';
import { toast } from 'sonner';
import { ReviewConfigForm } from '@/components/code-reviews/ReviewConfigForm';
import { CodeReviewActionRequiredAlert } from '@/components/code-reviews/CodeReviewActionRequiredAlert';
import { CodeReviewJobsCard } from '@/components/code-reviews/CodeReviewJobsCard';
import { ReviewMemoryPanel } from '@/components/code-reviews/ReviewMemoryPanel';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { SetPageTitle } from '@/components/SetPageTitle';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import {
  AlertCircle,
  Brain,
  ChevronDown,
  ExternalLink,
  ListChecks,
  Loader2,
  RefreshCw,
  Settings2,
} from 'lucide-react';
import { useTRPC } from '@/lib/trpc/utils';
import { isRetryableQueryError } from '@/lib/trpc/query-error';
import { useQuery } from '@tanstack/react-query';
import { useFeatureFlagEnabled } from 'posthog-js/react';
import { type PersonalReviewPlatform } from '@kilocode/app-shared/code-review';
import { CODE_REVIEW_MD_CONVERSION_FLAG } from '@kilocode/app-shared/feature-flags';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { PageContainer } from '@/components/layouts/PageContainer';
import { GitLabLogo } from '@/components/auth/GitLabLogo';
import { GitHubLogo } from '@/components/auth/GitHubLogo';

type Platform = PersonalReviewPlatform;

const PROVIDER_TABS_LIST_CLASS =
  'grid h-auto w-full max-w-md grid-cols-2 gap-1 rounded-lg border border-border bg-surface-raised p-1 sm:inline-grid sm:w-auto sm:max-w-none';
const PROVIDER_TAB_TRIGGER_CLASS =
  'flex min-h-11 items-center justify-center gap-2 rounded-md border border-transparent px-3 focus-visible:ring-[3px] focus-visible:ring-ring/50 motion-reduce:transition-none hover:bg-surface-hover data-[state=active]:border-[color:var(--border-strong)] data-[state=active]:bg-surface-selected data-[state=active]:text-foreground data-[state=active]:shadow-none sm:min-h-9';
const DASHBOARD_TABS_LIST_CLASS =
  'flex h-auto w-full justify-start gap-6 rounded-none border-b border-border bg-transparent p-0';
const DASHBOARD_TAB_TRIGGER_CLASS =
  'flex min-h-11 items-center justify-center gap-2 rounded-none border-0 border-b-2 border-transparent bg-transparent px-3 shadow-none focus-visible:ring-[3px] focus-visible:ring-ring/50 motion-reduce:transition-none hover:text-foreground data-[state=active]:border-0 data-[state=active]:border-b-2 data-[state=active]:border-foreground data-[state=active]:bg-transparent data-[state=active]:text-foreground data-[state=active]:shadow-none sm:min-h-9';

function QueryLoadingAlert({ title, description }: { title: string; description: string }) {
  return (
    <Alert role="status" aria-live="polite">
      <Loader2 className="h-4 w-4 animate-spin motion-reduce:animate-none" aria-hidden="true" />
      <AlertTitle className="line-clamp-none">{title}</AlertTitle>
      <AlertDescription>{description}</AlertDescription>
    </Alert>
  );
}

function QueryErrorAlert({
  title,
  error,
  onRetry,
  isRetrying = false,
}: {
  title: string;
  error: unknown;
  onRetry: () => Promise<unknown> | void;
  isRetrying?: boolean;
}) {
  const retryable = isRetryableQueryError(error);
  return (
    <Alert variant="destructive">
      <AlertCircle className="h-4 w-4" aria-hidden="true" />
      <AlertTitle className="line-clamp-none">{title}</AlertTitle>
      <AlertDescription className="space-y-3">
        <p>
          {retryable
            ? 'The request did not finish. Check your connection and try again.'
            : 'You do not have access to this information. Check your permissions or contact an administrator.'}
        </p>
        {error instanceof Error && error.message ? (
          <p className="text-muted-foreground text-sm">{error.message}</p>
        ) : null}
        {retryable ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="min-h-11 focus-visible:ring-[3px] focus-visible:ring-ring/50 sm:min-h-9"
            onClick={() => void onRetry()}
            disabled={isRetrying}
            aria-busy={isRetrying || undefined}
          >
            <RefreshCw
              className={isRetrying ? 'h-4 w-4 animate-spin motion-reduce:animate-none' : 'h-4 w-4'}
              aria-hidden="true"
            />
            {isRetrying ? 'Retrying...' : 'Try again'}
          </Button>
        ) : null}
      </AlertDescription>
    </Alert>
  );
}

type SetupStep = { title: string; description: string };

function SetupCard({
  eyebrow,
  title,
  description,
  steps,
  ctaHref,
  ctaLabel,
}: {
  eyebrow: string;
  title: string;
  description: string;
  steps: SetupStep[];
  ctaHref: string;
  ctaLabel: string;
}) {
  return (
    <Card className="bg-card border-border overflow-hidden">
      <CardHeader className="gap-2">
        <p className="type-eyebrow text-muted-foreground">{eyebrow}</p>
        <CardTitle className="type-heading text-balance">{title}</CardTitle>
        <CardDescription className="max-w-2xl text-pretty">{description}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-6">
        <ol className="grid sm:grid-cols-3">
          {steps.map((step, index) => (
            <li
              key={step.title}
              className={
                index > 0
                  ? 'border-border mt-4 flex flex-col gap-1.5 border-t pt-4 sm:mt-0 sm:border-t-0 sm:border-l sm:pt-0 sm:pl-5'
                  : 'flex flex-col gap-1.5 sm:pr-5'
              }
            >
              <span className="type-eyebrow text-muted-foreground font-mono tabular-nums">
                {String(index + 1).padStart(2, '0')}
              </span>
              <span className="type-body font-medium text-foreground">{step.title}</span>
              <span className="type-body text-muted-foreground">{step.description}</span>
            </li>
          ))}
        </ol>
        <Button
          asChild
          variant="default"
          size="sm"
          className="min-h-11 focus-visible:ring-[3px] focus-visible:ring-ring/50 sm:min-h-9"
        >
          <Link href={ctaHref}>
            {ctaLabel}
            <ExternalLink className="ml-2 h-3 w-3" aria-hidden="true" />
          </Link>
        </Button>
      </CardContent>
    </Card>
  );
}

function PreInstallSettings({
  platform,
  conversionUiEnabled,
  localCodeReviewDevelopmentEnabled,
  hasConfigError,
  configError,
  configIsFetching,
  onRetryConfig,
}: {
  platform: Platform;
  conversionUiEnabled: boolean;
  localCodeReviewDevelopmentEnabled: boolean;
  hasConfigError: boolean;
  configError: unknown;
  configIsFetching: boolean;
  onRetryConfig: () => Promise<unknown> | void;
}) {
  return (
    <Collapsible defaultOpen className="group border-border bg-card rounded-xl border">
      <CollapsibleTrigger className="focus-visible:ring-ring/50 hover:bg-surface-overlay/60 flex min-h-11 w-full items-start justify-between gap-4 rounded-xl px-4 py-3 text-left transition-colors focus-visible:ring-[3px] focus-visible:outline-none motion-reduce:transition-none sm:min-h-9">
        <span className="flex flex-col gap-1">
          <span className="type-label text-foreground">Pre-install review settings</span>
          <span className="type-body text-muted-foreground">
            Review current coverage, then optionally choose your model, focus areas, and rules
            before connecting. You can change these later.
          </span>
        </span>
        <ChevronDown
          className="mt-0.5 h-4 w-4 shrink-0 transition-transform group-data-[state=open]:rotate-180 motion-reduce:transition-none"
          aria-hidden="true"
        />
      </CollapsibleTrigger>
      <CollapsibleContent className="border-border border-t px-4 py-4">
        {hasConfigError ? (
          <QueryErrorAlert
            title="Could not load review settings"
            error={configError}
            onRetry={onRetryConfig}
            isRetrying={configIsFetching}
          />
        ) : (
          <ReviewConfigForm
            platform={platform}
            conversionUiEnabled={conversionUiEnabled}
            integrationConnected={false}
            localCodeReviewDevelopmentEnabled={localCodeReviewDevelopmentEnabled}
          />
        )}
      </CollapsibleContent>
    </Collapsible>
  );
}

type ReviewAgentPageClientProps = {
  userId: string;
  userName: string;
  successMessage?: string;
  errorMessage?: string;
  localCodeReviewDevelopmentEnabled?: boolean;
};

const SETUP_COPY: Record<
  Platform,
  {
    eyebrow: string;
    title: string;
    description: string;
    steps: SetupStep[];
    ctaHref: string;
    ctaLabel: string;
  }
> = {
  github: {
    eyebrow: 'Get started',
    title: 'Connect GitHub to start reviewing pull requests',
    description:
      'Install the Kilo GitHub App to let Code Reviewer read pull requests, run reviews, and post findings directly on GitHub.',
    steps: [
      {
        title: 'Install the GitHub App',
        description: 'Authorize Kilo for your GitHub account or organization.',
      },
      {
        title: 'Set your review preferences',
        description: 'Adjust review scope, focus areas, and rules whenever you are ready.',
      },
      {
        title: 'Open a pull request',
        description: 'Kilo reviews new pull requests automatically and comments on findings.',
      },
    ],
    ctaHref: '/integrations/github',
    ctaLabel: 'Install GitHub App',
  },
  gitlab: {
    eyebrow: 'Get started',
    title: 'Connect GitLab to start reviewing merge requests',
    description:
      'Connect your GitLab account and add a project webhook to let Code Reviewer review merge requests and post findings directly in GitLab.',
    steps: [
      {
        title: 'Connect your GitLab account',
        description: 'Link your GitLab account so Kilo can access your projects.',
      },
      {
        title: 'Configure a project webhook',
        description:
          'Add a webhook in GitLab project settings so Kilo is notified of merge requests.',
      },
      {
        title: 'Open a merge request',
        description: 'Kilo reviews new merge requests automatically and comments on findings.',
      },
    ],
    ctaHref: '/integrations/gitlab',
    ctaLabel: 'Connect GitLab',
  },
};

export function ReviewAgentPageClient({
  successMessage,
  errorMessage,
  localCodeReviewDevelopmentEnabled = false,
}: ReviewAgentPageClientProps) {
  const trpc = useTRPC();
  const router = useRouter();
  const searchParams = useSearchParams();
  const selectedPlatform: Platform =
    searchParams?.get('platform') === 'gitlab' ? 'gitlab' : 'github';

  // Gates the Custom Instructions -> REVIEW.md conversion button/dialog (route enforces the same
  // flag server-side; this just hides the entry point).
  const conversionFlagEnabled = useFeatureFlagEnabled(CODE_REVIEW_MD_CONVERSION_FLAG);
  const conversionUiEnabled = localCodeReviewDevelopmentEnabled || !!conversionFlagEnabled;

  const handlePlatformChange = (platform: Platform) => {
    const params = new URLSearchParams(searchParams?.toString() ?? '');
    if (platform === 'gitlab') {
      params.set('platform', 'gitlab');
    } else {
      params.delete('platform');
    }
    const queryString = params.toString();
    router.replace(`/code-reviews${queryString ? `?${queryString}` : ''}`, { scroll: false });
  };

  // Fetch the active provider's connection status only; the inactive tab's
  // status query enables when selected and stays cached across tab switches.
  const githubStatusQuery = useQuery(
    trpc.personalReviewAgent.getGitHubStatus.queryOptions(undefined, {
      enabled: selectedPlatform === 'github',
    })
  );
  const gitlabStatusQuery = useQuery(
    trpc.personalReviewAgent.getGitLabStatus.queryOptions(undefined, {
      enabled: selectedPlatform === 'gitlab',
    })
  );
  const configQuery = useQuery(
    trpc.personalReviewAgent.getReviewConfig.queryOptions({ platform: selectedPlatform })
  );

  const githubStatusData = githubStatusQuery.data;
  const gitlabStatusData = gitlabStatusQuery.data;
  const selectedConfigData = configQuery.data;
  const selectedActionRequired = selectedConfigData?.actionRequired ?? null;
  const hasConfigError = !selectedConfigData && (configQuery.isError || Boolean(configQuery.error));

  const isGitHubAppInstalled = githubStatusData?.connected ?? false;
  const isGitLabConnected = gitlabStatusData?.connected ?? false;
  const canUseGitHubJobs = isGitHubAppInstalled || localCodeReviewDevelopmentEnabled;
  const canUseGitLabJobs = isGitLabConnected || localCodeReviewDevelopmentEnabled;

  const selectedStatusQuery = selectedPlatform === 'github' ? githubStatusQuery : gitlabStatusQuery;
  const selectedStatusData = selectedPlatform === 'github' ? githubStatusData : gitlabStatusData;
  const selectedIntegrationConnected =
    localCodeReviewDevelopmentEnabled || selectedStatusData?.connected === true;
  const showStatusLoading =
    !localCodeReviewDevelopmentEnabled && !selectedStatusData && !selectedStatusQuery.isError;
  const showStatusError =
    !localCodeReviewDevelopmentEnabled && !selectedStatusData && selectedStatusQuery.isError;
  // Treat a cached status as authoritative even if a background refetch fails so the
  // connected/operational view never regresses to an error or setup screen.
  const showOperationalView =
    localCodeReviewDevelopmentEnabled ||
    (!showStatusLoading && !showStatusError && selectedIntegrationConnected);
  const showSetupView =
    !localCodeReviewDevelopmentEnabled &&
    !showStatusLoading &&
    !showStatusError &&
    !selectedIntegrationConnected;

  // Show toast messages from URL params
  useEffect(() => {
    if (successMessage === 'github_connected') {
      toast.success('GitHub account connected successfully');
    }
    if (successMessage === 'gitlab_connected') {
      toast.success('GitLab account connected successfully');
    }
    if (errorMessage) {
      toast.error('An error occurred', {
        description: errorMessage.replace(/_/g, ' '),
      });
    }
  }, [successMessage, errorMessage]);

  const setupCopy = SETUP_COPY[selectedPlatform];

  return (
    <PageContainer>
      <SetPageTitle title="Code Reviewer">
        <Badge variant="new">new</Badge>
      </SetPageTitle>
      {/* Header */}
      <div className="space-y-2">
        <p className="text-muted-foreground">
          Automate code reviews with AI-powered analysis for your personal repositories
        </p>
        <a
          href="https://kilo.ai/docs/advanced-usage/code-reviews"
          target="_blank"
          rel="noopener noreferrer"
          className="text-link hover:text-link-hover mt-2 inline-flex min-h-11 items-center gap-1 rounded-sm text-sm transition-colors focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none motion-reduce:transition-none sm:min-h-9"
        >
          Learn how to use it
          <ExternalLink className="size-4" aria-hidden="true" />
        </a>
      </div>

      {/* Platform Selection Tabs */}
      <Tabs
        value={selectedPlatform}
        onValueChange={v => handlePlatformChange(v as Platform)}
        className="w-full"
      >
        <TabsList aria-label="Repository provider" className={PROVIDER_TABS_LIST_CLASS}>
          <TabsTrigger value="github" className={PROVIDER_TAB_TRIGGER_CLASS}>
            <GitHubLogo className="h-4 w-4" />
            GitHub
            {isGitHubAppInstalled && (
              <Badge
                variant="outline"
                className="border-status-success-border bg-status-success-surface text-status-success ml-1 text-xs"
              >
                Connected
              </Badge>
            )}
          </TabsTrigger>
          <TabsTrigger value="gitlab" className={PROVIDER_TAB_TRIGGER_CLASS}>
            <GitLabLogo className="h-4 w-4" />
            GitLab
            {isGitLabConnected && (
              <Badge
                variant="outline"
                className="border-status-success-border bg-status-success-surface text-status-success ml-1 text-xs"
              >
                Connected
              </Badge>
            )}
          </TabsTrigger>
        </TabsList>

        {/* GitHub Tab Content */}
        <TabsContent value="github" className="mt-6 space-y-6">
          {selectedPlatform === 'github' && selectedActionRequired && (
            <CodeReviewActionRequiredAlert actionRequired={selectedActionRequired} />
          )}

          {showStatusLoading ? (
            <QueryLoadingAlert
              title="Checking GitHub connection"
              description="Loading your GitHub App installation status..."
            />
          ) : showStatusError ? (
            <QueryErrorAlert
              title="Could not check GitHub connection"
              error={githubStatusQuery.error}
              onRetry={() => githubStatusQuery.refetch()}
              isRetrying={githubStatusQuery.isFetching}
            />
          ) : showSetupView ? (
            <>
              <SetupCard {...setupCopy} />
              <PreInstallSettings
                platform="github"
                conversionUiEnabled={conversionUiEnabled}
                localCodeReviewDevelopmentEnabled={localCodeReviewDevelopmentEnabled}
                hasConfigError={hasConfigError}
                configError={configQuery.error}
                configIsFetching={configQuery.isFetching}
                onRetryConfig={() => configQuery.refetch()}
              />
            </>
          ) : showOperationalView ? (
            <Tabs defaultValue="config" className="w-full">
              <TabsList aria-label="Code Reviewer sections" className={DASHBOARD_TABS_LIST_CLASS}>
                <TabsTrigger value="config" className={DASHBOARD_TAB_TRIGGER_CLASS}>
                  <Settings2 className="h-4 w-4" />
                  Config
                </TabsTrigger>
                <TabsTrigger
                  value="jobs"
                  className={DASHBOARD_TAB_TRIGGER_CLASS}
                  disabled={!canUseGitHubJobs}
                >
                  <ListChecks className="h-4 w-4" />
                  Jobs
                </TabsTrigger>
                <TabsTrigger
                  value="memory"
                  className={DASHBOARD_TAB_TRIGGER_CLASS}
                  disabled={!isGitHubAppInstalled}
                >
                  <Brain className="h-4 w-4" />
                  Memory
                </TabsTrigger>
              </TabsList>

              <TabsContent value="config" className="mt-6 space-y-4">
                {hasConfigError ? (
                  <QueryErrorAlert
                    title="Could not load review settings"
                    error={configQuery.error}
                    onRetry={() => configQuery.refetch()}
                    isRetrying={configQuery.isFetching}
                  />
                ) : (
                  <ReviewConfigForm
                    platform="github"
                    conversionUiEnabled={conversionUiEnabled}
                    integrationConnected={true}
                    localCodeReviewDevelopmentEnabled={localCodeReviewDevelopmentEnabled}
                  />
                )}
              </TabsContent>

              <TabsContent value="jobs" className="mt-6 space-y-4">
                {canUseGitHubJobs ? (
                  <CodeReviewJobsCard
                    platform="github"
                    localCodeReviewDevelopmentEnabled={localCodeReviewDevelopmentEnabled}
                    councilUiEnabled={localCodeReviewDevelopmentEnabled}
                    defaultModelSlug={selectedConfigData?.modelSlug}
                    defaultThinkingEffort={selectedConfigData?.thinkingEffort}
                  />
                ) : (
                  <Alert>
                    <ListChecks className="h-4 w-4" aria-hidden="true" />
                    <AlertTitle className="line-clamp-none">No Jobs Yet</AlertTitle>
                    <AlertDescription>
                      Install the GitHub App and configure your review settings to see code review
                      jobs here.
                    </AlertDescription>
                  </Alert>
                )}
              </TabsContent>

              <TabsContent value="memory" className="mt-6 space-y-4">
                {isGitHubAppInstalled ? (
                  <ReviewMemoryPanel platform="github" />
                ) : (
                  <Alert>
                    <Brain className="h-4 w-4" aria-hidden="true" />
                    <AlertTitle className="line-clamp-none">No memory yet</AlertTitle>
                    <AlertDescription>
                      Install the GitHub App before enabling review memory.
                    </AlertDescription>
                  </Alert>
                )}
              </TabsContent>
            </Tabs>
          ) : null}
        </TabsContent>

        {/* GitLab Tab Content */}
        <TabsContent value="gitlab" className="mt-6 space-y-6">
          {selectedPlatform === 'gitlab' && selectedActionRequired && (
            <CodeReviewActionRequiredAlert actionRequired={selectedActionRequired} />
          )}

          {showStatusLoading ? (
            <QueryLoadingAlert
              title="Checking GitLab connection"
              description="Loading your GitLab integration status..."
            />
          ) : showStatusError ? (
            <QueryErrorAlert
              title="Could not check GitLab connection"
              error={gitlabStatusQuery.error}
              onRetry={() => gitlabStatusQuery.refetch()}
              isRetrying={gitlabStatusQuery.isFetching}
            />
          ) : showSetupView ? (
            <>
              <SetupCard {...setupCopy} />
              <PreInstallSettings
                platform="gitlab"
                conversionUiEnabled={conversionUiEnabled}
                localCodeReviewDevelopmentEnabled={localCodeReviewDevelopmentEnabled}
                hasConfigError={hasConfigError}
                configError={configQuery.error}
                configIsFetching={configQuery.isFetching}
                onRetryConfig={() => configQuery.refetch()}
              />
            </>
          ) : showOperationalView ? (
            <Tabs defaultValue="config" className="w-full">
              <TabsList aria-label="Code Reviewer sections" className={DASHBOARD_TABS_LIST_CLASS}>
                <TabsTrigger value="config" className={DASHBOARD_TAB_TRIGGER_CLASS}>
                  <Settings2 className="h-4 w-4" />
                  Config
                </TabsTrigger>
                <TabsTrigger
                  value="jobs"
                  className={DASHBOARD_TAB_TRIGGER_CLASS}
                  disabled={!canUseGitLabJobs}
                >
                  <ListChecks className="h-4 w-4" />
                  Jobs
                </TabsTrigger>
              </TabsList>

              <TabsContent value="config" className="mt-6 space-y-4">
                {hasConfigError ? (
                  <QueryErrorAlert
                    title="Could not load review settings"
                    error={configQuery.error}
                    onRetry={() => configQuery.refetch()}
                    isRetrying={configQuery.isFetching}
                  />
                ) : (
                  <ReviewConfigForm
                    platform="gitlab"
                    conversionUiEnabled={conversionUiEnabled}
                    integrationConnected={true}
                    localCodeReviewDevelopmentEnabled={localCodeReviewDevelopmentEnabled}
                  />
                )}
              </TabsContent>

              <TabsContent value="jobs" className="mt-6 space-y-4">
                {canUseGitLabJobs ? (
                  <CodeReviewJobsCard
                    platform="gitlab"
                    localCodeReviewDevelopmentEnabled={localCodeReviewDevelopmentEnabled}
                    councilUiEnabled={localCodeReviewDevelopmentEnabled}
                    defaultModelSlug={selectedConfigData?.modelSlug}
                    defaultThinkingEffort={selectedConfigData?.thinkingEffort}
                  />
                ) : (
                  <Alert>
                    <ListChecks className="h-4 w-4" aria-hidden="true" />
                    <AlertTitle className="line-clamp-none">No Jobs Yet</AlertTitle>
                    <AlertDescription>
                      Connect GitLab and configure your review settings to see code review jobs
                      here.
                    </AlertDescription>
                  </Alert>
                )}
              </TabsContent>
            </Tabs>
          ) : null}
        </TabsContent>
      </Tabs>
    </PageContainer>
  );
}
