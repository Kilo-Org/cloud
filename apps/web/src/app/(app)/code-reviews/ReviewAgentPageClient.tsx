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
import { SetPageTitle } from '@/components/SetPageTitle';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import {
  AlertCircle,
  Brain,
  ExternalLink,
  ListChecks,
  Loader2,
  RefreshCw,
  Rocket,
  Settings2,
} from 'lucide-react';
import { useTRPC } from '@/lib/trpc/utils';
import { useQuery } from '@tanstack/react-query';
import { useFeatureFlagEnabled } from 'posthog-js/react';
import { type PersonalReviewPlatform } from '@kilocode/app-shared/code-review';
import { CODE_REVIEW_MD_CONVERSION_FLAG } from '@kilocode/app-shared/feature-flags';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { PageContainer } from '@/components/layouts/PageContainer';
import { GitLabLogo } from '@/components/auth/GitLabLogo';
import { GitHubLogo } from '@/components/auth/GitHubLogo';

type Platform = PersonalReviewPlatform;

const NON_RETRYABLE_ERROR_CODES = new Set([
  'BAD_REQUEST',
  'FORBIDDEN',
  'METHOD_NOT_SUPPORTED',
  'NOT_FOUND',
  'UNAUTHORIZED',
]);

function isRetryableQueryError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return true;
  const candidate = error as {
    data?: { code?: unknown };
    shape?: { data?: { code?: unknown } };
  };
  const code = candidate.data?.code ?? candidate.shape?.data?.code;
  return typeof code !== 'string' || !NON_RETRYABLE_ERROR_CODES.has(code);
}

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

type ReviewAgentPageClientProps = {
  userId: string;
  userName: string;
  successMessage?: string;
  errorMessage?: string;
  initialPlatform?: Platform;
  localCodeReviewDevelopmentEnabled?: boolean;
};

export function ReviewAgentPageClient({
  successMessage,
  errorMessage,
  initialPlatform = 'github',
  localCodeReviewDevelopmentEnabled = false,
}: ReviewAgentPageClientProps) {
  const trpc = useTRPC();
  const router = useRouter();
  const selectedPlatform = initialPlatform;

  // Gates the Custom Instructions -> REVIEW.md conversion button/dialog (route enforces the same
  // flag server-side; this just hides the entry point).
  const conversionFlagEnabled = useFeatureFlagEnabled(CODE_REVIEW_MD_CONVERSION_FLAG);
  const conversionUiEnabled = localCodeReviewDevelopmentEnabled || !!conversionFlagEnabled;

  const handlePlatformChange = (platform: Platform) => {
    const params = new URLSearchParams();
    if (platform !== 'github') {
      params.set('platform', platform);
    }
    const queryString = params.toString();
    router.push(`/code-reviews${queryString ? `?${queryString}` : ''}`);
  };

  // Fetch GitHub App installation status
  const githubStatusQuery = useQuery(trpc.personalReviewAgent.getGitHubStatus.queryOptions());
  const gitlabStatusQuery = useQuery(trpc.personalReviewAgent.getGitLabStatus.queryOptions());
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
  // Only treat the integration as connected once status reports an active connection.
  // Anything else (loading, error, disconnected) keeps Save Configuration secondary so
  // the setup CTA remains the single filled primary action.
  const githubIntegrationConnected =
    localCodeReviewDevelopmentEnabled || githubStatusData?.connected === true;
  const gitlabIntegrationConnected =
    localCodeReviewDevelopmentEnabled || gitlabStatusData?.connected === true;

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
        <TabsList className="grid h-auto w-full max-w-md grid-cols-2">
          <TabsTrigger
            value="github"
            className="flex min-h-11 items-center gap-2 focus-visible:ring-[3px] focus-visible:ring-ring/50 sm:min-h-9"
          >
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
          <TabsTrigger
            value="gitlab"
            className="flex min-h-11 items-center gap-2 focus-visible:ring-[3px] focus-visible:ring-ring/50 sm:min-h-9"
          >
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
          {/* GitHub App Required Alert */}
          {!localCodeReviewDevelopmentEnabled &&
            (githubStatusQuery.isError && !githubStatusData ? (
              <QueryErrorAlert
                title="Could not check GitHub connection"
                error={githubStatusQuery.error}
                onRetry={() => githubStatusQuery.refetch()}
                isRetrying={githubStatusQuery.isFetching}
              />
            ) : !githubStatusData ? (
              <QueryLoadingAlert
                title="Checking GitHub connection"
                description="Loading your GitHub App installation status..."
              />
            ) : (
              !isGitHubAppInstalled && (
                <Alert>
                  <Rocket className="h-4 w-4" aria-hidden="true" />
                  <AlertTitle className="line-clamp-none">GitHub App Required</AlertTitle>
                  <AlertDescription className="space-y-3">
                    <p>
                      The Kilo GitHub App must be installed to use Code Reviewer. The app
                      automatically manages workflows and triggers reviews on your pull requests.
                    </p>
                    <Button
                      asChild
                      variant="default"
                      size="sm"
                      className="min-h-11 focus-visible:ring-[3px] focus-visible:ring-ring/50 sm:min-h-9"
                    >
                      <Link href="/integrations/github">
                        Install GitHub App
                        <ExternalLink className="ml-2 h-3 w-3" aria-hidden="true" />
                      </Link>
                    </Button>
                  </AlertDescription>
                </Alert>
              )
            ))}

          {selectedPlatform === 'github' && selectedActionRequired && (
            <CodeReviewActionRequiredAlert actionRequired={selectedActionRequired} />
          )}

          {/* GitHub Configuration Tabs */}
          <Tabs defaultValue="config" className="w-full">
            <TabsList className="grid h-auto w-full max-w-2xl grid-cols-3">
              <TabsTrigger
                value="config"
                className="flex min-h-11 items-center gap-2 focus-visible:ring-[3px] focus-visible:ring-ring/50 sm:min-h-9"
              >
                <Settings2 className="h-4 w-4" />
                Config
              </TabsTrigger>
              <TabsTrigger
                value="jobs"
                className="flex min-h-11 items-center gap-2 focus-visible:ring-[3px] focus-visible:ring-ring/50 sm:min-h-9"
                disabled={!canUseGitHubJobs}
              >
                <ListChecks className="h-4 w-4" />
                Jobs
              </TabsTrigger>
              <TabsTrigger
                value="memory"
                className="flex min-h-11 items-center gap-2 focus-visible:ring-[3px] focus-visible:ring-ring/50 sm:min-h-9"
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
                  integrationConnected={githubIntegrationConnected}
                  localCodeReviewDevelopmentEnabled={localCodeReviewDevelopmentEnabled}
                />
              )}
            </TabsContent>

            <TabsContent value="jobs" className="mt-6 space-y-4">
              {canUseGitHubJobs ? (
                <CodeReviewJobsCard
                  platform="github"
                  localCodeReviewDevelopmentEnabled={localCodeReviewDevelopmentEnabled}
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
        </TabsContent>

        {/* GitLab Tab Content */}
        <TabsContent value="gitlab" className="mt-6 space-y-6">
          {/* GitLab Connection Required Alert */}
          {!localCodeReviewDevelopmentEnabled &&
            (gitlabStatusQuery.isError && !gitlabStatusData ? (
              <QueryErrorAlert
                title="Could not check GitLab connection"
                error={gitlabStatusQuery.error}
                onRetry={() => gitlabStatusQuery.refetch()}
                isRetrying={gitlabStatusQuery.isFetching}
              />
            ) : !gitlabStatusData ? (
              <QueryLoadingAlert
                title="Checking GitLab connection"
                description="Loading your GitLab integration status..."
              />
            ) : (
              !isGitLabConnected && (
                <Alert>
                  <Rocket className="h-4 w-4" aria-hidden="true" />
                  <AlertTitle className="line-clamp-none">GitLab Connection Required</AlertTitle>
                  <AlertDescription className="space-y-3">
                    <p>
                      Connect your GitLab account to use Code Reviews for GitLab. You'll also need
                      to configure a webhook in your GitLab project settings.
                    </p>
                    <Button
                      asChild
                      variant="default"
                      size="sm"
                      className="min-h-11 focus-visible:ring-[3px] focus-visible:ring-ring/50 sm:min-h-9"
                    >
                      <Link href="/integrations/gitlab">
                        Connect GitLab
                        <ExternalLink className="ml-2 h-3 w-3" aria-hidden="true" />
                      </Link>
                    </Button>
                  </AlertDescription>
                </Alert>
              )
            ))}

          {selectedPlatform === 'gitlab' && selectedActionRequired && (
            <CodeReviewActionRequiredAlert actionRequired={selectedActionRequired} />
          )}

          {/* GitLab Configuration Tabs */}
          <Tabs defaultValue="config" className="w-full">
            <TabsList className="grid h-auto w-full max-w-2xl grid-cols-2">
              <TabsTrigger
                value="config"
                className="flex min-h-11 items-center gap-2 focus-visible:ring-[3px] focus-visible:ring-ring/50 sm:min-h-9"
              >
                <Settings2 className="h-4 w-4" />
                Config
              </TabsTrigger>
              <TabsTrigger
                value="jobs"
                className="flex min-h-11 items-center gap-2 focus-visible:ring-[3px] focus-visible:ring-ring/50 sm:min-h-9"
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
                  integrationConnected={gitlabIntegrationConnected}
                  localCodeReviewDevelopmentEnabled={localCodeReviewDevelopmentEnabled}
                />
              )}
            </TabsContent>

            <TabsContent value="jobs" className="mt-6 space-y-4">
              {canUseGitLabJobs ? (
                <CodeReviewJobsCard
                  platform="gitlab"
                  localCodeReviewDevelopmentEnabled={localCodeReviewDevelopmentEnabled}
                  defaultModelSlug={selectedConfigData?.modelSlug}
                  defaultThinkingEffort={selectedConfigData?.thinkingEffort}
                />
              ) : (
                <Alert>
                  <ListChecks className="h-4 w-4" aria-hidden="true" />
                  <AlertTitle className="line-clamp-none">No Jobs Yet</AlertTitle>
                  <AlertDescription>
                    Connect GitLab and configure your review settings to see code review jobs here.
                  </AlertDescription>
                </Alert>
              )}
            </TabsContent>
          </Tabs>
        </TabsContent>
      </Tabs>
    </PageContainer>
  );
}
