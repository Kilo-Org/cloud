/* eslint-disable max-lines -- one form surface: platform choice, URL field with its validation, instructions, model choice, and the pinned action share the scroll body */
import * as Haptics from 'expo-haptics';
import { notificationHaptic } from '@/lib/haptics';
import { type Href } from 'expo-router';
import { GitPullRequest } from '@/components/ui/icons';
import { useSinglePushRoute } from '@/lib/hooks/use-single-push-route';
import { useStackSafeReplace } from '@/lib/navigation/stack-safe-replace';
import { useHoistedOperationKey } from '@/lib/operation-key';
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ScrollView, type ScrollViewInstance, View } from 'react-native';

import {
  MANUAL_REVIEW_INSTRUCTIONS_MAX_LENGTH,
  matchesCodeReviewUrlSuffix,
} from '@kilocode/app-shared/code-review';
import { ModelSelector } from '@/components/agents/model-selector';
import { EmptyState, StateAction } from '@/components/empty-state';
import { GitHubIcon } from '@/components/icons/github-icon';
import { KeyboardAvoidingView } from 'react-native-keyboard-controller';
import { QueryError } from '@/components/query-error';
import { ReviewerHeader } from '@/components/code-reviewer/reviewer-header';
import { AccessibleStatus } from '@/components/ui/accessible-status';
import { Button } from '@/components/ui/button';
import { formFieldA11y } from '@/components/ui/form-field-a11y';
import { Input } from '@/components/ui/input';
import { RemainingCharactersCounter } from '@/components/ui/remaining-characters-counter';
import { Section } from '@/components/ui/section';
import { Text } from '@/components/ui/text';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { encodeRouteSegment } from '@/lib/route-params';
import { PLATFORM_CAPABILITIES } from '@/lib/code-reviewer-config';
import { canConnectProvider, classifyProviderErrorCode } from '@/lib/code-reviewer-status';
import {
  useGitHubStatus,
  useGitLabStatus,
  useReviewConfig,
  useReviewerPermission,
} from '@/lib/hooks/use-code-reviewer';
import { useCreateManualReview } from '@/lib/hooks/use-code-reviews';
import { useReviewerBillingRefusal } from '@/lib/hooks/reviewer-refusal';
import { useReviewerModels } from '@/lib/hooks/use-reviewer-models';
import { useReviewerScopeTitle } from '@/lib/hooks/use-reviewer-scope-title';
import { useSideInsetMarginStyle } from '@/lib/screen-insets';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { isTrialExpiredRefusal } from '@/lib/server-error-copy';
import { readTrpcErrorField } from '@/lib/trpc-error';
import { cn } from '@/lib/utils';

import { ManualReviewActionFooter } from './manual-review-action-footer';
import { MANUAL_REVIEW_PLATFORMS, type ManualReviewPlatform } from './manual-review-platform';
import { ManualReviewPlatformPicker } from './manual-review-platform-picker';
import { ManualReviewSkeleton } from './manual-review-skeleton';
import { connectNoticeKey } from './connect-notice-key';
import { manualReviewStartFailure } from './manual-review-start-error';
import { ManualReviewStartFeedback } from './manual-review-start-feedback';
import { MANUAL_REVIEW_START_DEADLINE_MS, useDeadlineWatchedStart } from './deadline-watched-start';

type ModelChoice = { modelSlug: string; thinkingEffort: string | null };

const URL_PLACEHOLDER = {
  github: 'https://github.com/owner/repo/pull/123',
  gitlab: 'https://gitlab.com/group/project/-/merge_requests/123',
} satisfies Record<ManualReviewPlatform, string>;

// The shared check (matchesCodeReviewUrlSuffix, ported from web's
// code-review-links.ts) reads the PR/MR shape from the URL path and accepts a
// link copied from a review sub-tab. It isn't anchored to a host or protocol,
// so on its own it would accept e.g. "ftp://evil.example/owner/repo/pull/123".
// Mobile keeps this host/protocol anchor locally and combines it with the
// shared check, rather than adopting the shared pattern unanchored (see
// isValidManualReviewUrl below). GitLab nests groups arbitrarily deep, so only
// the protocol is anchored there; the shared check requires the
// /-/merge_requests/<n> tail.
const URL_HOST_PATTERN = {
  github: /^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\//,
  gitlab: /^https:\/\//,
} satisfies Record<ManualReviewPlatform, RegExp>;

function isValidManualReviewUrl(platform: ManualReviewPlatform, url: string): boolean {
  return URL_HOST_PATTERN[platform].test(url) && matchesCodeReviewUrlSuffix(platform, url);
}

/**
 * True when the failure is the client control-plane deadline firing, matched
 * by error name down the cause chain: tRPC wraps the fetch rejection in a
 * `TRPCClientError` whose `cause` carries the deadline error, and the
 * deadline class's identity can be lost across module boundaries (its name
 * survives). Same bounded walk as `isStalledTransportError`, name-based.
 */
function isDeadlineStall(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current instanceof Error; depth += 1) {
    if (current.name === 'RequestDeadlineError') {
      return true;
    }
    current = (current as Error & { cause?: unknown }).cause;
  }
  return false;
}

// Breathing room kept above the URL section when the body scrolls back to it, so
// the field label is not flush against the header.
const FORM_EDGE_GAP = 16;

// How close to the instructions bound the remaining-character count appears:
// the same rule the chat composer uses, so an ordinary short note shows no
// count and a long draft counts down. At the bound the count would read zero,
// which the sentence stating the limit says instead.
const INSTRUCTIONS_COUNTER_VISIBLE_REMAINING = 1_000;

/**
 * The instructions box and its length feedback. Keeping the thresholded
 * remaining-character state here means ordinary typing and repeated edits at
 * the bound do not re-render the screen or re-run its data hooks.
 */
function ManualReviewInstructionsSection({
  instructionsRef,
  onEdit,
  placeholderTextColor,
}: Readonly<{
  instructionsRef: { current: string };
  onEdit: () => void;
  placeholderTextColor: string;
}>) {
  const { t } = useTranslation();
  const [counterRemaining, setCounterRemaining] = useState<number | null>(null);
  return (
    <>
      <Input
        // The route caps this at the same constant (its zod schema), and
        // the native input clips a longer value (a paste) at `maxLength`
        // before the change reaches JS, so the form cannot produce the
        // request the route would answer with its generic "can't be
        // reviewed" line.
        maxLength={MANUAL_REVIEW_INSTRUCTIONS_MAX_LENGTH}
        // The visible heading above is a separate `Text`, so without an
        // explicit label a screen reader names this multiline field with
        // the draft it contains. The name comes from the same catalog key
        // the heading renders, like the URL field's does.
        accessibilityLabel={formFieldA11y({
          label: t('codeReviewer.manualReview.instructions'),
        })}
        className="h-24 rounded-md border border-input bg-background p-3 text-sm text-foreground focus:border-ring"
        multiline
        textAlignVertical="top"
        placeholder={t('codeReviewer.manualReview.instructionsPlaceholder')}
        placeholderTextColor={placeholderTextColor}
        onChangeText={value => {
          instructionsRef.current = value;
          const remaining = MANUAL_REVIEW_INSTRUCTIONS_MAX_LENGTH - value.length;
          setCounterRemaining(
            remaining > INSTRUCTIONS_COUNTER_VISIBLE_REMAINING ? null : Math.max(0, remaining)
          );
          onEdit();
        }}
      />
      {/* One line at a time: the room left while the draft nears the
          bound, the bound itself once it is reached. */}
      {counterRemaining !== null && counterRemaining > 0 ? (
        <RemainingCharactersCounter remaining={counterRemaining} />
      ) : null}
      {counterRemaining === 0 ? (
        <AccessibleStatus
          message={t('codeReviewer.manualReview.instructionsAtLimit', {
            max: MANUAL_REVIEW_INSTRUCTIONS_MAX_LENGTH,
          })}
          tone="status"
          className="text-xs"
        />
      ) : null}
    </>
  );
}

export function ManualReviewScreen({ scope }: Readonly<{ scope: string }>) {
  const stackSafeRouter = useStackSafeReplace();
  const pushOnce = useSinglePushRoute();
  const { t } = useTranslation();
  const scopeTitle = useReviewerScopeTitle(scope);
  const colors = useThemeColors();
  // Landscape clears the notch/sensor housing with a side safe area, and this
  // screen's body is the scroller itself: its content container carries the
  // page gutter, so the inset goes on the scroller's own style as a margin
  // (a padding there does not narrow the scroll content). Portrait insets are
  // zero and the style collapses to `undefined`, so portrait is unchanged.
  const sideInsetMarginStyle = useSideInsetMarginStyle();
  const githubStatus = useGitHubStatus(scope);
  const gitlabStatus = useGitLabStatus(scope);
  const statusFor = { github: githubStatus, gitlab: gitlabStatus };
  const isConnected = (option: ManualReviewPlatform) => statusFor[option].data?.connected === true;
  const statusesLoading = githubStatus.isLoading || gitlabStatus.isLoading;
  const statusesError = githubStatus.isError || gitlabStatus.isError;
  const firstConnected = MANUAL_REVIEW_PLATFORMS.find(option => isConnected(option));
  const permission = useReviewerPermission(scope);
  // The organization trial gate refuses a start for the whole organization, so
  // the reader's role decides the refusal's copy and whether it offers the plan
  // step. The read resolves against this route's scope, never the device's
  // selected organization.
  const refusal = useReviewerBillingRefusal(scope);
  const [platformChoice, setPlatformChoice] = useState<ManualReviewPlatform | null>(null);
  const platform = platformChoice ?? firstConnected ?? 'github';
  // The field names the request the selected platform serves: GitHub calls it a
  // pull request and GitLab a merge request, and the placeholder and the start
  // error already follow that split. One label feeds both the visible heading
  // and the field's accessible name, so the two cannot disagree.
  const urlLabel = t(
    platform === 'gitlab'
      ? 'codeReviewer.manualReview.mergeRequestUrl'
      : 'codeReviewer.manualReview.pullRequestUrl'
  );
  const urlRef = useRef('');
  const instructionsRef = useRef('');
  const scrollRef = useRef<ScrollViewInstance | null>(null);
  const urlSectionY = useRef(0);
  const [urlError, setUrlError] = useState<string | null>(null);
  // A disabled config query can still expose cached placeholder data, so the
  // screen reads the config only while the query is enabled.
  const configEnabled = !statusesLoading && isConnected(platform);
  const config = useReviewConfig(scope, platform, { enabled: configEnabled });
  const configData = configEnabled ? config.data : undefined;
  // The screen renders the create's failure inline (stall or settled error),
  // so the hook's toast stays off for it. The watchdog fires at the
  // control-plane deadline while the request is still pending, releases the
  // busy button, and a late success still navigates.
  const createReview = useCreateManualReview(scope, { silent: true });
  // One operation key per draft intent: a retry of the draft this stall belongs
  // to replays the review the server already accepted, instead of creating a
  // second one for the same change.
  const { getKey, rotateKey } = useHoistedOperationKey();
  const start = useDeadlineWatchedStart(
    MANUAL_REVIEW_START_DEADLINE_MS,
    () => createReview.isPending,
    settle => {
      const url = urlRef.current.trim();
      if (!isValidManualReviewUrl(platform, url)) {
        setUrlError(
          t(
            platform === 'gitlab'
              ? 'codeReviewer.manualReview.invalidMergeRequestUrl'
              : 'codeReviewer.manualReview.invalidUrl'
          )
        );
        // The action is pinned outside the scroll body, so the URL section can
        // be above the fold when Start is pressed (a short viewport, a raised
        // keyboard). Bring that section back on screen with the message; the
        // offset is measured, so a viewport too short for the platform group
        // above it still reaches the field instead of stopping at the top.
        scrollRef.current?.scrollTo({
          y: Math.max(0, urlSectionY.current - FORM_EDGE_GAP),
          animated: true,
        });
        return false;
      }
      setUrlError(null);
      if (!configData) {
        return false;
      }
      const instructions = instructionsRef.current.trim() || undefined;
      createReview.mutate(
        {
          platform,
          url,
          modelSlug: effectiveModel.modelSlug,
          thinkingEffort: effectiveModel.thinkingEffort,
          instructions,
          operationKey: getKey(
            JSON.stringify([
              platform,
              url,
              effectiveModel.modelSlug,
              effectiveModel.thinkingEffort,
              instructions ?? null,
            ])
          ),
        },
        {
          onSuccess: ({ reviewId }) => {
            // A withdrawn attempt's late success stays silent: the draft it
            // reviewed is not the one on screen, and ending the current
            // intent's key would let its retry mint a duplicate.
            if (!settle(null)) {
              return;
            }
            // The intent is fulfilled; a later Start of the same draft is a new
            // review, not a replay of this one.
            rotateKey();
            notificationHaptic(Haptics.NotificationFeedbackType.Success);
            // The hand-off swaps this form for the review in one commit, which
            // crashes Android Fabric: push, then retire the form.
            stackSafeRouter.replace(
              `/(app)/code-reviewer/${encodeRouteSegment(scope)}/reviews/${encodeRouteSegment(reviewId)}` as Href
            );
          },
          onError: error => {
            // A client-deadline rejection is the stall, not a server reason:
            // render the localized wait copy instead of the raw timeout text.
            // Matched by error name, not instanceof: the deadline class can
            // cross a module boundary where its identity is lost. Anything
            // else settles with the copy for its tRPC error code — the
            // server's own message is English and must not reach this
            // localized screen.
            if (isDeadlineStall(error)) {
              // A wait that ran out its budget is retryable: the same draft
              // may still start, so the key stays for the retry to replay it.
              settle({ message: t('common.takingLonger'), retryable: true });
              return;
            }
            const failure = manualReviewStartFailure(error, platform, refusal.canManageBilling);
            // The step a lapsed plan offers rides with the refusal, from the
            // same role answer that chose the copy above: a member never sees
            // a step the server would refuse them.
            if (
              !settle({
                ...failure,
                action: isTrialExpiredRefusal(error) ? refusal.action : undefined,
              })
            ) {
              return;
            }
            if (!failure.retryable) {
              // Resending cannot fix this refusal, so the intent ends here and
              // the next Start mints its own key.
              rotateKey();
            }
          },
        }
      );
      return true;
    }
  );
  const reviewerModels = useReviewerModels(scope, {
    enabled: !statusesLoading && firstConnected !== undefined,
  });
  const [modelChoice, setModelChoice] = useState<ModelChoice | null>(null);
  const effectiveModel = modelChoice ?? {
    modelSlug: configData?.modelSlug ?? '',
    thinkingEffort: configData?.thinkingEffort ?? null,
  };

  const onSubmit = () => {
    start.begin();
  };
  const handleInstructionsEdit = start.reset;

  if (statusesLoading) {
    // Neither state can be rendered yet: the status decides between the
    // connect state and the form, so the body holds the shape the status is
    // about to fill instead of the form it may replace.
    return (
      <View className="flex-1 bg-background">
        <ReviewerHeader title={t('codeReviewer.manualReview.title')} subtitle={scopeTitle} />
        <ManualReviewSkeleton />
      </View>
    );
  }

  if (statusesError && !isConnected('github') && !isConnected('gitlab')) {
    // A permission/not-found error can't be fixed by retrying — show the
    // permanent variant with no retry instead of a misleading "try again".
    const statusErrorCode =
      readTrpcErrorField(githubStatus.error, 'code') ??
      readTrpcErrorField(gitlabStatus.error, 'code');
    const { permanent, variant } = classifyProviderErrorCode(statusErrorCode);
    return (
      <View className="flex-1 bg-background">
        <ReviewerHeader title={t('codeReviewer.manualReview.title')} subtitle={scopeTitle} />
        <QueryError
          variant={variant}
          title={permanent ? undefined : t('codeReviewer.manualReview.couldNotCheckProviderStatus')}
          message={permanent ? undefined : t('codeReviewer.manualReview.couldNotLoadProviders')}
          onRetry={
            permanent
              ? undefined
              : () => {
                  void githubStatus.refetch();
                  void gitlabStatus.refetch();
                }
          }
          isRetrying={githubStatus.isRefetching || gitlabStatus.isRefetching}
        />
      </View>
    );
  }

  if (!statusesError && !isConnected('github') && !isConnected('gitlab')) {
    // The only way out of this state is installing the provider's app for the
    // scope, which the shell page's install start restricts to an
    // organization-manage role (`beginGitHubAppInstall` takes
    // `ORGANIZATION_MANAGE_ROLES`). A narrower role gets the same read-only
    // notice the provider overview shows instead of a button whose destination
    // refuses them with no action of its own. An unresolved permission keeps the
    // button — `review-memory-screen` treats an unsettled permission the same
    // way, and the provider procedures stay server-authorized.
    const canConnect = permission.status !== 'ready' || canConnectProvider('github', permission);
    return (
      <View className="flex-1 bg-background">
        <ReviewerHeader title={t('codeReviewer.manualReview.title')} subtitle={scopeTitle} />
        <EmptyState
          icon={GitPullRequest}
          title={t('common.connectProvider')}
          description={
            // With the action in place the title and the button already say
            // what to do, and the old sentence repeated both; only the role
            // notice, which the button cannot express, stays.
            canConnect
              ? undefined
              : t(connectNoticeKey('github'), { platform: PLATFORM_CAPABILITIES.github.label })
          }
          action={
            canConnect ? (
              // The near-identical PR-review connect gate and the Code Reviewer
              // ProviderConnectState use the same `StateAction`, so the same
              // Connect GitHub action looks the same wherever it appears.
              <StateAction
                label={t('common.connectGithub')}
                icon={GitHubIcon}
                onPress={() => {
                  pushOnce(`/(app)/code-reviewer/${encodeRouteSegment(scope)}/github` as Href);
                }}
              />
            ) : undefined
          }
        />
      </View>
    );
  }

  return (
    <View className="flex-1 bg-background">
      <ReviewerHeader title={t('codeReviewer.manualReview.title')} subtitle={scopeTitle} />
      <KeyboardAvoidingView className="flex-1" behavior="padding">
        <ScrollView
          ref={scrollRef}
          className="flex-1"
          style={sideInsetMarginStyle}
          contentContainerClassName={SCREEN_BODY_CLASS}
          automaticallyAdjustKeyboardInsets
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="on-drag"
        >
          <Section label={t('common.platform')}>
            <ManualReviewPlatformPicker
              platform={platform}
              isConnected={isConnected}
              onSelect={option => {
                urlRef.current = '';
                setUrlError(null);
                start.reset();
                setPlatformChoice(option);
              }}
            />
          </Section>

          <View
            onLayout={event => {
              urlSectionY.current = event.nativeEvent.layout.y;
            }}
          >
            <Section label={urlLabel}>
              <Input
                key={platform}
                // The shared single-line box supplies the touch floor
                // (`min-h-[44px]`, never a fixed height); the field keeps its
                // own chrome, horizontal inset and line box. An invalid URL adds
                // the same destructive border the shared `FormField` gives its
                // own field, so the error reads on the box as well as below it.
                className={cn(
                  'rounded-md border border-input bg-background pl-3 pr-3 text-sm leading-[normal] text-foreground',
                  urlError && 'border-destructive'
                )}
                placeholder={URL_PLACEHOLDER[platform]}
                placeholderTextColor={colors.mutedForeground}
                autoCapitalize="none"
                autoCorrect={false}
                keyboardType="url"
                accessibilityLabel={formFieldA11y({
                  label: urlLabel,
                  error: urlError,
                })}
                onChangeText={value => {
                  urlRef.current = value;
                  if (urlError) {
                    setUrlError(null);
                  }
                  start.reset();
                }}
              />
              {/* The shared status renders the visible line and owns the
                  announcement: a polite live region on Android, one imperative
                  iOS announcement per new message. A bare `Text` showed the copy
                  but told a screen reader nothing. */}
              <AccessibleStatus message={urlError} className="text-xs" />
            </Section>
          </View>

          <Section label={t('codeReviewer.manualReview.instructions')}>
            <ManualReviewInstructionsSection
              instructionsRef={instructionsRef}
              onEdit={handleInstructionsEdit}
              placeholderTextColor={colors.mutedForeground}
            />
          </Section>

          <Section label={t('common.model')}>
            {/* flex-row so the pill hugs its content instead of stretching to column width */}
            <View className="flex-row">
              <ModelSelector
                options={reviewerModels.models}
                value={effectiveModel.modelSlug}
                variant={effectiveModel.thinkingEffort ?? ''}
                isLoading={reviewerModels.isLoading}
                onRetryModels={() => {
                  void reviewerModels.refetch();
                }}
                acceptsVariant
                onSelect={(modelId, variant) => {
                  setModelChoice({ modelSlug: modelId, thinkingEffort: variant || null });
                  start.reset();
                }}
              />
            </View>
          </Section>
        </ScrollView>

        {/* The primary action is a pinned footer when the form is taller than
            the viewport, so it is never clipped at the scroll fold. The open
            keyboard cannot cover it either: the footer is the padding view's
            second child, which reserves the keyboard's height on both platforms
            (Android is edge-to-edge and the window never resizes for the IME).
            This screen revealed the scroll body's end while the keyboard was up
            before that move; with the action out of the scroll body there is no
            trailing control left to reveal, and scrolling the body to its end
            would carry the focused URL field off screen. */}
        <ManualReviewActionFooter>
          <ManualReviewStartFeedback
            stalled={start.stalled}
            failure={start.failure}
            onRetry={onSubmit}
          />
          <Button
            loading={start.isPending}
            disabled={!configData || !isConnected(platform)}
            onPress={onSubmit}
          >
            <Text>
              {start.isPending
                ? t('codeReviewer.manualReview.starting')
                : t('codeReviewer.manualReview.start')}
            </Text>
          </Button>
        </ManualReviewActionFooter>
      </KeyboardAvoidingView>
    </View>
  );
}
