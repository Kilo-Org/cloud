/* eslint-disable max-lines -- the submit sheet composes the event radio, summary, pending-comments list, and the stale/fresh partition in one cohesive surface. */
// Review-submit content: event radio, optional summary, pending-comments
// list (view/edit/delete), and one batched submitReview call. On success the
// fresh comments are removed and stale comments stay queued; on failure the
// whole queue is retained.
//
// Disable lifetime: bad-request clears on event/summary change; forbidden
// stays for the rest of the sheet session; reconnect clears when the reconnect
// notice's connection check confirms the provider can serve this request.
// Toasts paint behind formSheets on iOS, so the mutation hook toasts onError
// AND the sheet shows inline.

import * as Haptics from 'expo-haptics';
import { notificationHaptic, selectionHaptic } from '@/lib/haptics';
import { type Href, useRouter } from 'expo-router';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Keyboard,
  Platform,
  Pressable,
  ScrollView,
  type ScrollViewInstance,
  type TextInput,
  View,
} from 'react-native';

import { RadioGroup, radioItemA11y } from '@/components/ui/radio-group';
import { useFeedbackPromptRequest } from '@/components/use-feedback-prompt';
import { useLatestRef } from '@/components/agents/use-latest-ref';
import { COMPACT_H11_HIT_SLOP_DP } from '@/lib/a11y/tap-target';
import { cn } from '@/lib/utils';

import {
  PrFormSheetFooter,
  PrFormSheetHeader,
  useFormSheetKeyboardVisible,
} from '@/components/pr-review/pr-form-sheet-chrome';
import { ReviewEventChips } from '@/components/pr-review/review-event-chips';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { AccessibleStatus } from '@/components/ui/accessible-status';
import { ActivityIndicator } from '@/components/ui/activity-indicator';
import { Text } from '@/components/ui/text';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { useConfirmDialog } from '@/components/ui/dialog';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import {
  focusAfterPendingCommentRemoval,
  PendingQueueHint,
  PrReviewPendingCommentRow,
  ReviewSummaryField,
} from '@/components/pr-review/pr-review-pending-comment-row';
import {
  buildSubmitReviewInput,
  type ReviewEvent,
  reviewSubmitBlockReason,
} from '@/lib/pr-review/build-submit-review-input';
import { PrReviewReconnectNotice } from '@/components/pr-review/pr-review-reconnect-notice';
import { providerPrNounKey } from '@/components/pr-review/pr-review-provider-noun';
import { ensureTermsAcceptedOutcome } from '@/components/pr-review/discussion/reply-input';
import { i18n } from '@/i18n';
import { formatNumber } from '@/lib/format';
import { classifyPrReviewMutationError } from '@/lib/pr-review/classify-pr-review-query-state';
import {
  mutationErrorDisplay,
  type MutationErrorDisplayKind,
} from '@/lib/pr-review/mutation-error-display';
import { type ProviderReviewEvent } from '@kilocode/app-shared/provider-review';
import {
  buildProviderSubmitInput,
  useSubmitReviewMutation,
} from '@/lib/pr-review/use-pr-review-mutations';
import { type PendingReviewItem, usePendingReview } from '@/lib/pr-review/pending-review-provider';
import { partitionPendingItems } from '@/lib/pr-review/partition-pending-items';
import { providerPrSheetHref } from '@/components/pr-review/pr-review-provider-sheet-href';
import { type ProviderPrRef } from '@/lib/pr-review/provider-pr-ref';
import { useCurrentUserId } from '@/lib/hooks/use-current-user-id';
import { usePrReviewFooterPreference } from '@/lib/hooks/use-pr-review-footer-preference';
import { maybeAskAfterSuccessfulOutcome } from '@/lib/feedback';
import { buildReviewFooter } from '@/lib/pr-review/review-footer';
import {
  selectPartialSubmitMessage,
  selectSubmitCtaLabel,
} from '@/components/pr-review/pr-review-submit-view';

const COMMENT_COMPOSER_PATH = '/(app)/pr-review/[owner]/[repo]/[number]/comment-composer' as const;

/** The review event a provider `submitReview` input accepts, per chip event. */
const EVENT_TO_PROVIDER = {
  APPROVE: 'approve',
  REQUEST_CHANGES: 'request_changes',
  COMMENT: 'comment',
} satisfies Record<ReviewEvent, ProviderReviewEvent>;

/** The chip label for one capability review event. */
const PROVIDER_EVENT_LABEL_KEYS = {
  approve: 'common.approve',
  request_changes: 'prReview.eventChips.requestChanges',
  comment: 'prReview.eventChips.comment',
} satisfies Record<ProviderReviewEvent, string>;

/**
 * Event chips driven by the server capability list (s6). The shared
 * `ReviewEventChips` renders GitHub's three fixed options; on provider arms
 * the capability list decides what is offered — a GitLab MR never offers
 * request changes — so this renders only the events the provider accepts.
 */
function CapabilityReviewEventChips(props: {
  events: readonly ProviderReviewEvent[];
  value: ReviewEvent;
  disabled: boolean;
  onChange: (next: ReviewEvent) => void;
}) {
  const { t } = useTranslation();
  return (
    <View className="gap-1.5">
      <Text variant="eyebrow">{t('prReview.eventChips.label')}</Text>
      <RadioGroup label={t('prReview.eventChips.label')} className="flex-row flex-wrap gap-2">
        {props.events.map(providerEvent => {
          const event = (Object.keys(EVENT_TO_PROVIDER) as ReviewEvent[]).find(
            candidate => EVENT_TO_PROVIDER[candidate] === providerEvent
          );
          if (!event) {
            return null;
          }
          const active = props.value === event;
          return (
            <Pressable
              key={providerEvent}
              disabled={props.disabled}
              hitSlop={COMPACT_H11_HIT_SLOP_DP}
              onPress={() => {
                selectionHaptic();
                props.onChange(event);
              }}
              {...radioItemA11y({
                label: t(PROVIDER_EVENT_LABEL_KEYS[providerEvent]),
                checked: active,
                disabled: props.disabled,
              })}
              className={cn(
                'min-h-11 items-center justify-center rounded-full border px-4 py-2 active:opacity-70',
                active ? 'border-primary bg-primary' : 'bg-secondary',
                !active && (props.disabled ? 'border-hair-soft' : 'border-border')
              )}
            >
              <Text
                className={cn(
                  'text-sm font-medium',
                  active ? 'text-primary-foreground' : 'text-foreground',
                  !active && props.disabled && 'text-muted-foreground'
                )}
              >
                {t(PROVIDER_EVENT_LABEL_KEYS[providerEvent])}
              </Text>
            </Pressable>
          );
        })}
      </RadioGroup>
    </View>
  );
}

type PrReviewSubmitProps = Readonly<{
  owner: string;
  repo: string;
  number: number;
  headSha: string;
  title: string;
  /** The reference under the title; absent when the route names no request. */
  eyebrow?: string;
  /**
   * The provider ref (s6). Present on the GitLab/Bitbucket surface: the
   * submit posts one `providerReview.submitReview` event whose fresh pending
   * comments ride the real inline `comments` batch (c3), and the
   * pending-comment edit route is the ref's own. Absent on GitHub, which
   * keeps the exact pre-s6 path.
   */
  prRef?: ProviderPrRef;
  /**
   * The review events to offer: the server capability list on provider arms,
   * or comment only on the viewer's own GitHub pull request. Absent on any
   * other GitHub pull request, which keeps the fixed three-option chip row.
   */
  reviewEvents?: readonly ProviderReviewEvent[];
  onDismiss: () => void;
}>;

export function PrReviewSubmit(props: PrReviewSubmitProps) {
  const { owner, repo, number, headSha, title, eyebrow, prRef, reviewEvents, onDismiss } = props;
  const router = useRouter();
  const colors = useThemeColors();
  const pending = usePendingReview();
  const { t } = useTranslation();
  const { confirm, dialog } = useConfirmDialog();
  const submitReview = useSubmitReviewMutation(prRef ?? { owner, repo, number });
  const { userId } = useCurrentUserId();
  // The post-submit prompt's surface is platform-specific
  // (`feedback-prompt-platform.ts`): the claim below presents through it.
  // The request goes to the FeedbackPromptProvider host mounted by the
  // PR-review layout, not to a dialog hosted in this sheet's tree: the
  // deferred claim runs after `onDismiss()` has dismissed this sheet
  // (`router.back`), and a host inside the sheet would unmount before the
  // claim presents — the Android in-app dialog would never render. The
  // layout outlives the dismissal, so its host presents over the overview.
  const requestFeedbackPrompt = useFeedbackPromptRequest();
  const { prReviewFooter, hasLoaded: prReviewFooterLoaded } = usePrReviewFooterPreference();

  const [event, setEvent] = useState<ReviewEvent>('COMMENT');
  const [hasSummary, setHasSummary] = useState(false);
  const [inlineError, setInlineError] = useState<string | null>(null);
  // Same union the display helper returns, so a new display kind can never
  // silently drift from this surface's state.
  const [inlineErrorKind, setInlineErrorKind] = useState<MutationErrorDisplayKind | null>(null);
  // The connection check settles after the render that started it, so clearing
  // the latch reads the live kind through this ref rather than the closure the
  // notice captured when it was pressed.
  const inlineErrorKindRef = useLatestRef(inlineErrorKind);
  const [partialResult, setPartialResult] = useState<string | null>(null);

  const bodyRef = useRef<string>('');
  const bodyInputRef = useRef<TextInput | null>(null);
  const scrollRef = useRef<ScrollViewInstance | null>(null);

  // Seed the summary refs from the default-on footer preference once it
  // resolves, in the render that first sees the loaded preference and before
  // the summary field mounts: the body below paints only after that, so its
  // first frame already carries the prefilled footer and the settled hint.
  const footerSeededRef = useRef(false);
  const initialFooter =
    prReviewFooterLoaded && prReviewFooter ? buildReviewFooter(Platform.OS) : '';
  if (prReviewFooterLoaded && !footerSeededRef.current) {
    footerSeededRef.current = true;
    bodyRef.current = initialFooter;
    setHasSummary(initialFooter.trim().length > 0);
  }

  const isSubmitting = submitReview.isPending;
  const queuedCount = pending.items.length;
  // The provider platform as a stable primitive: the error effect words a
  // rejected submit after the connected provider (s6f) without depending on
  // the `prRef` object identity.
  const providerPlatform = prRef?.platform;
  const { fresh, stale } = partitionPendingItems(pending.items, headSha);
  const staleIds = new Set(stale.map(item => item.id));
  const blockReason = reviewSubmitBlockReason({
    event,
    hasSummary,
    commentCount: fresh.length,
  });
  const submitLabel = selectSubmitCtaLabel({
    freshCount: fresh.length,
    totalCount: pending.items.length,
  });

  useEffect(() => {
    if (submitReview.error) {
      const classification = classifyPrReviewMutationError(submitReview.error);
      if (classification.kind === 'terms-required') {
        void (async () => {
          const outcome = await ensureTermsAcceptedOutcome({ userId, forceRefresh: true });
          if (outcome.kind === 'accepted') {
            setInlineError(null);
            setInlineErrorKind(null);
          } else if (outcome.kind === 'outdated') {
            setInlineError(i18n.t('prReview.discussion.termsOutdatedCopy'));
            setInlineErrorKind('bad-request');
          } else if (outcome.kind === 'unknown') {
            setInlineError(i18n.t('prReview.discussion.termsCheckRetryCopy'));
            setInlineErrorKind('retryable');
          } else {
            setInlineError(i18n.t('prReview.discussion.termsAcceptRequired'));
            setInlineErrorKind(null);
          }
        })();
        return;
      }
      // The provider arm words the rejected submit after the connected
      // provider (merge request vs pull request); GitHub rides no term and
      // keeps the exact pre-s6 copy.
      const display = mutationErrorDisplay('submit', classification, {
        rawError: submitReview.error,
        term: providerPlatform ? i18n.t(providerPrNounKey(providerPlatform)) : undefined,
        platform: providerPlatform,
      });
      setInlineError(display.message);
      setInlineErrorKind(display.kind);
    }
  }, [submitReview.error, providerPlatform, userId]);

  useEffect(() => {
    const sub = Keyboard.addListener('keyboardDidShow', () => {
      requestAnimationFrame(() => {
        scrollRef.current?.scrollTo({ y: 0, animated: false });
      });
    });
    return () => {
      sub.remove();
    };
  }, []);

  function clearRecoverableError() {
    // bad-request / retryable clear on edit; forbidden stays for the session.
    if (inlineErrorKind === 'bad-request' || inlineErrorKind === 'retryable') {
      setInlineError(null);
      setInlineErrorKind(null);
    }
  }

  function clearReconnectError() {
    // Only a connection check clears this latch, and only while it is still
    // what the sheet is showing: a check that settles after a newer attempt
    // failed for another reason must not wipe that newer failure.
    if (inlineErrorKindRef.current !== 'reconnect') {
      return;
    }
    setInlineError(null);
    setInlineErrorKind(null);
  }

  async function handleSubmit() {
    setInlineError(null);
    setInlineErrorKind(null);
    setPartialResult(null);
    const outcome = await ensureTermsAcceptedOutcome({ userId });
    if (outcome.kind === 'outdated') {
      setInlineError(i18n.t('prReview.discussion.termsOutdatedCopy'));
      setInlineErrorKind('bad-request');
      return;
    }
    if (outcome.kind === 'dismissed') {
      return;
    }
    try {
      const body = bodyRef.current.trim();
      // Provider arms post one event with a real inline batch (c3): every
      // fresh pending comment rides `comments` anchored at its tapped diff
      // position, and the summary stays the review body. An item without an
      // anchor keeps the text-anchored body fallback.
      const provider = buildProviderSubmitInput(body, fresh);
      await submitReview.mutateAsync(
        prRef
          ? {
              event: EVENT_TO_PROVIDER[event],
              ...(provider.body.length > 0 ? { body: provider.body } : {}),
              ...(provider.comments.length > 0 ? { comments: provider.comments } : {}),
            }
          : buildSubmitReviewInput({
              owner,
              repo,
              number,
              event,
              ...(body.length > 0 ? { body } : {}),
              commitSha: headSha,
              items: fresh,
            })
      );
      pending.removeComments(fresh.map(item => item.id));
      notificationHaptic(Haptics.NotificationFeedbackType.Success);
      if (stale.length > 0) {
        // Stale items stay queued: keep the sheet open and report the partial
        // result instead of dismissing, so the user can edit or delete them.
        setPartialResult(
          selectPartialSubmitMessage({ freshCount: fresh.length, staleCount: stale.length })
        );
      } else {
        onDismiss();
        requestIdleCallback(() => {
          void maybeAskAfterSuccessfulOutcome(userId, requestFeedbackPrompt);
        });
      }
    } catch {
      // Classified into inlineError by the effect above.
    }
  }

  function openEditComposer(item: PendingReviewItem) {
    if (prRef) {
      // The pending comment edits through the ref's own composer route, so
      // the composer stays inside the scope its queries run under.
      router.push(
        providerPrSheetHref(prRef, 'comment-composer', {
          path: item.path,
          side: item.side,
          line: String(item.line),
          ...(item.startLine !== undefined ? { startLine: String(item.startLine) } : {}),
          pendingId: item.id,
        })
      );
      return;
    }
    const href: Href = {
      pathname: COMMENT_COMPOSER_PATH,
      params: {
        owner,
        repo,
        number: String(number),
        path: item.path,
        side: item.side,
        line: String(item.line),
        ...(item.startLine !== undefined ? { startLine: String(item.startLine) } : {}),
        pendingId: item.id,
      },
    };
    router.push(href);
  }

  function confirmDelete(item: PendingReviewItem) {
    confirm({
      title: t('prReview.submit.deletePendingTitle'),
      message: t('prReview.submit.deletePendingMessage'),
      confirmLabel: t('common.delete'),
      onConfirm: () => {
        // Announce/focus only when the remove is confirmed synchronous:
        // the provider's removeComment filters by id and returns nothing,
        // so the item must still be queued at delete-confirm time.
        const removed = pending.items.some(queued => queued.id === item.id);
        pending.removeComment(item.id);
        focusAfterPendingCommentRemoval(bodyInputRef, removed);
      },
    });
  }

  const submitDisabled =
    isSubmitting ||
    blockReason !== null ||
    inlineErrorKind === 'bad-request' ||
    inlineErrorKind === 'forbidden' ||
    inlineErrorKind === 'reconnect';

  const keyboardVisible = useFormSheetKeyboardVisible();

  // The body paints only once both device reads it is built from have settled:
  // the stored footer preference seeds the summary (and with it the summary
  // field's height and whether the queue card shows the block reason or the
  // hint) and the stored pending queue decides the card's rows. A provisional
  // body painted first moved the queue card 8.4 dp and the submit CTA 5.7 dp
  // under the reader when the preference arrived. The header stays, so the
  // sheet keeps its frame while the reads resolve.
  if (!pending.hydrated || !prReviewFooterLoaded) {
    return (
      <>
        <PrFormSheetHeader title={title} eyebrow={eyebrow} onBack={onDismiss} />
        <View className="flex-1 items-center justify-center">
          <ActivityIndicator size="small" color={colors.mutedForeground} />
        </View>
      </>
    );
  }

  // Hint only when empty/stale — skips the long happy-path line that
  // pushed footer CTAs below half-detent. blockReason replaces
  // PendingQueueHint so empty-queue + COMMENT is not contradictory.
  // blockReason is a local persistent validation error (no mutation toast
  // owns it), so AccessibleStatus announces it through the status contract.
  let queueHint: ReactNode = null;
  if (blockReason !== null) {
    queueHint = <AccessibleStatus message={blockReason} tone="status" className="text-xs" />;
  } else if (!keyboardVisible && (queuedCount === 0 || stale.length > 0)) {
    queueHint = <PendingQueueHint queuedCount={queuedCount} staleCount={stale.length} />;
  }

  // PickerSheet invariant: [header, ScrollView]; footer is trailing content.
  return (
    <>
      <PrFormSheetHeader title={title} eyebrow={eyebrow} onBack={onDismiss} />
      <ScrollView
        ref={scrollRef}
        className="flex-1 bg-background"
        contentContainerClassName="pb-2"
        keyboardShouldPersistTaps="handled"
        automaticallyAdjustKeyboardInsets
        keyboardDismissMode="interactive"
      >
        <View className={SCREEN_BODY_CLASS}>
          {reviewEvents ? (
            <CapabilityReviewEventChips
              events={reviewEvents}
              value={event}
              disabled={isSubmitting}
              onChange={next => {
                setEvent(next);
                clearRecoverableError();
              }}
            />
          ) : (
            <ReviewEventChips
              value={event}
              disabled={isSubmitting}
              onChange={next => {
                setEvent(next);
                clearRecoverableError();
              }}
            />
          )}
          <View className="gap-1.5">
            <Text className="text-sm font-medium text-foreground">
              {t('prReview.submit.summaryOptional')}
            </Text>
            <ReviewSummaryField
              bodyRef={bodyRef}
              inputRef={bodyInputRef}
              isDisabled={isSubmitting}
              defaultValue={initialFooter}
              onChange={() => {
                setHasSummary(bodyRef.current.trim().length > 0);
                clearRecoverableError();
              }}
            />
          </View>

          <Card className="gap-1">
            <Text className="text-sm font-medium text-foreground">
              {formatNumber(queuedCount, i18n.language)}{' '}
              {t('prReview.submit.pendingComment', { count: queuedCount })}
            </Text>
            {queueHint}
            {/* Keyboard-open viewport is tight; keep the count, hide per-item
                rows so Submit stays above the keyboard at offset 0. */}
            {!keyboardVisible
              ? pending.items.map(item => (
                  <PrReviewPendingCommentRow
                    key={item.id}
                    item={item}
                    stale={staleIds.has(item.id)}
                    disabled={isSubmitting}
                    onPress={() => {
                      openEditComposer(item);
                    }}
                    onDelete={() => {
                      confirmDelete(item);
                    }}
                  />
                ))
              : null}
          </Card>

          {partialResult ? (
            <AccessibleStatus message={partialResult} tone="status" className="text-xs" />
          ) : null}

          {inlineError && inlineErrorKind !== 'reconnect' ? (
            <View className="rounded-md border border-destructive bg-red-50 dark:bg-red-950 px-2.5 py-2">
              {/* Mutation-classified errors are toast-owned (announcingToast);
                  the inline text stays visual-only so it never double-announces. */}
              <Text className="text-xs text-destructive">{inlineError}</Text>
            </View>
          ) : null}
          {inlineErrorKind === 'reconnect' ? (
            <>
              {/* The persistent reconnect message is a local status, not the
                  toast-owned mutation copy, so AccessibleStatus owns its
                  announcement on both platforms. The notice below keeps the
                  Check connection retry CTA. */}
              <AccessibleStatus message={inlineError} tone="status" className="text-xs" />
              <PrReviewReconnectNotice onConnectionRestored={clearReconnectError} />
            </>
          ) : null}
        </View>

        <PrFormSheetFooter>
          <Button
            onPress={() => {
              void handleSubmit();
            }}
            loading={isSubmitting}
            disabled={submitDisabled}
            accessibilityLabel={submitLabel}
          >
            <Text>{submitLabel}</Text>
          </Button>
        </PrFormSheetFooter>
      </ScrollView>
      {dialog}
    </>
  );
}
