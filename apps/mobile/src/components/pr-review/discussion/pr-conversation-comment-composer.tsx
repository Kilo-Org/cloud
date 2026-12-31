// Composer for a regular PR conversation (issue) comment, opened from the
// Discussion tab's bottom CTA bar. Body-only sibling of
// pr-review-comment-composer.tsx: an issue comment needs no path/side/line
// anchor and no commit sha, so there is no getPullRequest fetch, no
// Add-to-review, and no suggestion insert.
//
// The durable draft (per account and PR) survives dismissal and failed
// submissions; it is cleared only on a successful post or a confirmed
// discard. Failures mirror ReplyInput's inline classification and preserve
// the draft so the user can retry without retyping.

import * as Haptics from 'expo-haptics';
import { notificationHaptic } from '@/lib/haptics';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  BackHandler,
  Keyboard,
  ScrollView,
  type ScrollViewInstance,
  type TextInput,
  View,
} from 'react-native';

import { providerPrScopedKey } from '@kilocode/app-shared/provider-review';

import { ComposerInlineError } from '@/components/pr-review/composer-inline-error';
import {
  PrFormSheetFooter,
  PrFormSheetHeader,
  useFormSheetKeyboardVisible,
} from '@/components/pr-review/pr-form-sheet-chrome';
import { CommentBodyField } from '@/components/pr-review/pr-review-comment-composer-parts';
import { ensureTermsAcceptedOutcome } from '@/components/pr-review/discussion/reply-input';
import { Button } from '@/components/ui/button';
import { useConfirmDialog } from '@/components/ui/dialog';
import { Text } from '@/components/ui/text';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { useCurrentUserId } from '@/lib/hooks/use-current-user-id';
import { connectionRefusesWrites } from '@/lib/hooks/use-offline-banner-state';
import { useSurfaceFeedback } from '@/lib/hooks/use-surface-feedback';
import { type SurfaceAttempt } from '@/lib/surface-feedback';
import { cn } from '@/lib/utils';
import { clearDraft, prConversationCommentDraftKey, saveDraft } from '@/lib/persist/drafts';
import { useDraftFlushOnBackground } from '@/lib/persist/use-draft-flush';
import { useFencedDraftLoad } from '@/lib/persist/use-draft-load';
import { classifyPrInlineFailure, type PrInlineFailure } from '@/lib/pr-review/inline-failure';
import { prMutationRetryableCopyKey } from '@/lib/pr-review/merge/pr-operation-ledger';
import { type ProviderPrRef, providerPrRefLabel } from '@/lib/pr-review/provider-pr-ref';
import { useAddPrCommentMutation } from '@/lib/pr-review/discussion/use-review-discussion-mutations';

type PrConversationCommentComposerProps = Readonly<{
  owner: string;
  repo: string;
  number: number;
  /**
   * The provider ref when this composer is opened from a GitLab/Bitbucket
   * surface; absent on the GitHub route. It routes the post through
   * `providerReview.addComment`, keys the durable draft per ref so a
   * same-named GitHub PR and GitLab MR never share one, and supplies the
   * provider-native header label when no explicit `eyebrow` is given.
   */
  prRef?: ProviderPrRef;
  /**
   * The header destination label. Provider routes pass the provider-native
   * form (`group/sub/repo!12` on GitLab, never `#`); the GitHub route and the
   * default keep `owner/repo#number`.
   */
  eyebrow?: string;
  onDismiss: () => void;
}>;

/** Failure kinds whose recovery lives outside the Comment button. */
const SUBMIT_BLOCKING = new Set<PrInlineFailure['kind']>([
  'body-empty',
  'not-recorded',
  'forbidden',
  'reconnect',
]);

export function PrConversationCommentComposer({
  owner,
  repo,
  number,
  prRef,
  eyebrow,
  onDismiss,
}: PrConversationCommentComposerProps) {
  const { t } = useTranslation();
  const keyboardVisible = useFormSheetKeyboardVisible();
  const { confirm, dialog } = useConfirmDialog();
  const addComment = useAddPrCommentMutation(prRef);

  // Durable comment draft, keyed by account and PR. Nothing is saved or
  // restored while the user id is unknown.
  const { userId, isLoading: isIdentityLoading } = useCurrentUserId();
  const baseDraftKey = prConversationCommentDraftKey(owner, repo, number);
  const commentDraftKey = providerPrScopedKey(prRef, baseDraftKey);
  const draft = useFencedDraftLoad({ userId, isIdentityLoading, entityKey: commentDraftKey });
  useDraftFlushOnBackground(userId, commentDraftKey, true);

  // iOS uncontrolled: ref + defaultValue; no value+state.
  const bodyRef = useRef<string>('');
  const bodyInputRef = useRef<TextInput | null>(null);
  const scrollRef = useRef<ScrollViewInstance | null>(null);

  // Seed the refs from the settled draft once per identity/destination, during
  // render, before the body field mounts. Re-seeding on a key change (and
  // resetting to empty when there is no draft) keeps a reused instance from
  // showing or saving the previous account's or PR's text.
  const draftSeedKeyRef = useRef<string | null>(null);
  const draftSeedKey = `${userId ?? 'anonymous'}\u0000${commentDraftKey}`;
  if (draft.settled && draftSeedKeyRef.current !== draftSeedKey) {
    draftSeedKeyRef.current = draftSeedKey;
    bodyRef.current = draft.value ?? '';
  }

  const { feedback, failure, begin, clearWhere } = useSurfaceFeedback<PrInlineFailure>();

  const isSubmitting = feedback.status === 'pending';
  // Close must stay live while only the pre-submit Terms gate is in flight.
  const [awaitingGate, setAwaitingGate] = useState(false);
  const dismissalLocked = isSubmitting && !awaitingGate;
  // The attempt admitted for a submit whose Terms gate is still running.
  const gateAttemptRef = useRef<SurfaceAttempt<PrInlineFailure> | null>(null);

  // automaticallyAdjustKeyboardInsets can scroll the focused field under the
  // pinned header. Compact kb layout fits at offset 0 — snap back so body +
  // footer CTAs stay in the inset viewport together.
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

  function handleBodyChange(value: string) {
    bodyRef.current = value;
    // An edit retires the recoverable rejections — including the ledger
    // persistence marker, whose edit changes the intent fingerprint anyway;
    // forbidden/reconnect stay until the next submit.
    clearWhere(
      f => f.kind === 'bad-request' || f.kind === 'not-recorded' || f.kind === 'body-empty'
    );
    if (userId) {
      saveDraft(userId, commentDraftKey, value);
    }
  }

  async function handleSubmit() {
    const attempt = begin();
    if (attempt === null) {
      // One post in flight, admitted before any await.
      return;
    }
    const body = bodyRef.current;
    if (body.trim().length === 0) {
      attempt.fail({
        kind: 'body-empty',
        message: t('prReview.composer.bodyEmpty'),
        announce: 'here',
      });
      return;
    }
    // Confirmed offline: fail the submit at once with the retryable copy
    // instead of starting a request that hangs on the UI deadline behind a
    // spinner with a locked Close (uxs3 spot check, e6-offline-hang). The
    // draft stays intact, nothing is pending, and the same tap retries once
    // the banner clears. This is a local rejection with no toast owner, so it
    // announces through AccessibleStatus.
    if (connectionRefusesWrites()) {
      attempt.fail({
        kind: 'retryable',
        message: t(prMutationRetryableCopyKey('pr-comment')),
        announce: 'here',
      });
      return;
    }
    setAwaitingGate(true);
    gateAttemptRef.current = attempt;
    const outcome = await ensureTermsAcceptedOutcome({ userId });
    // A newer attempt may own the slot by now (the user cancelled this one and
    // started another while this gate was pending): only the owner clears it.
    if (gateAttemptRef.current === attempt) {
      gateAttemptRef.current = null;
      setAwaitingGate(false);
    }
    if (!attempt.owns()) {
      // Dismissed (or unmounted) while the gate ran: nothing may be written.
      return;
    }
    if (outcome.kind === 'dismissed') {
      attempt.abandon();
      return;
    }
    if (outcome.kind === 'outdated') {
      attempt.fail({
        kind: 'bad-request',
        message: t('prReview.discussion.termsOutdatedCopy'),
        announce: 'toast',
      });
      return;
    }
    try {
      await addComment.mutateAsync({ owner, repo, number, body });
      attempt.succeed();
      if (userId) {
        void clearDraft(userId, commentDraftKey);
      }
      notificationHaptic(Haptics.NotificationFeedbackType.Success);
      // The mutation hook announces success for a11y; its settle invalidation
      // renders the posted comment in the discussion behind the sheet.
      onDismiss();
    } catch (error) {
      // A server bad-request keeps Comment live: the ledger dedupes the retry.
      const classified = await classifyPrInlineFailure(error, {
        surface: 'conversation',
        ...(prRef ? { platform: prRef.platform } : {}),
        userId,
        announce: 'toast',
      });
      if (classified.kind === 'failure') {
        attempt.fail(classified.failure);
      } else {
        attempt.abandon();
      }
    }
  }

  function handleCancel() {
    if (dismissalLocked) {
      return;
    }
    // A pending gate is not a write: leaving abandons the admitted attempt.
    gateAttemptRef.current?.abandon();
    gateAttemptRef.current = null;
    if (bodyRef.current.trim().length > 0) {
      confirm({
        title: t('prReview.composer.discardTitle'),
        message: t('prReview.composer.discardMessage'),
        confirmLabel: t('common.discard'),
        cancelLabel: t('common.keepEditing'),
        onConfirm: () => {
          void (async () => {
            // The clear must SETTLE before the dismiss: the next open's
            // draft load races an in-flight removeItem otherwise, and the
            // discarded text reappears for one open. When the clear FAILS,
            // stay on the composer with the text intact (the drafts.ts
            // contract for the returned boolean): dismissing anyway would
            // resurface the draft on the next open as if the discard never
            // happened. The Close/back gate is the retry CTA, so the
            // inline error is retryable.
            if (userId) {
              const cleared = await clearDraft(userId, commentDraftKey);
              if (!cleared) {
                const attempt = begin();
                if (attempt !== null) {
                  attempt.fail({
                    kind: 'retryable',
                    message: t('agentChat.newSession.discardFailed'),
                    announce: 'here',
                  });
                }
                return;
              }
            }
            onDismiss();
          })();
        },
      });
      return;
    }
    onDismiss();
  }

  // Latest-handler ref (the pr-diff-file-navigator.tsx pattern): the
  // hardware-back listener is armed once per mount and must run the CURRENT
  // render's gate. The first render can predate identity — a first-render
  // closure would keep a null userId and silently skip the draft clear on a
  // confirmed discard, and a stale isPending would let back pop the sheet
  // mid-submit.
  const handleCancelRef = useRef(handleCancel);
  handleCancelRef.current = handleCancel;

  // The hardware back press runs the same gate as the header close: text
  // present asks before discarding. Without the
  // interception the back press pops the sheet directly and the discard
  // dialog never appears. `true` consumes the event — handleCancel owns the
  // pop (onDismiss → router.back), so the router must not pop it a second
  // time under the dialog. One implementation for both platforms: BackHandler
  // is RN's cross-platform back API (Android fires it for the hardware/gesture
  // back; on iOS RN ships it as a never-firing no-op, where the formSheet
  // swipe-down is the back affordance and the durable draft covers it).
  useEffect(() => {
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      handleCancelRef.current();
      return true;
    });
    return () => {
      sub.remove();
    };
  }, []);

  // A failed post never dead-ends the composer: only the LOCAL empty-body
  // validation and the ledger persistence marker keep Comment down (both clear
  // on the next edit or submit). forbidden/reconnect stay down because their
  // recovery lives outside the submit button (the reconnect notice CTA /
  // leaving the sheet); a server bad-request stays retryable so the user can
  // re-post without retyping — the ledger dedupes the retry.
  const submitDisabled = isSubmitting || (failure !== null && SUBMIT_BLOCKING.has(failure.kind));

  // PickerSheet invariant: [header, ScrollView] as direct children (no
  // wrapper View, no sticky-footer sibling). Footer is trailing scroll
  // content so keyboard insets keep CTAs tappable without overpainting the
  // pinned header. The header close runs the discard gate: text present
  // asks before discarding (Android hardware
  // back is intercepted into the same gate). Only a confirmed discard (or a
  // successful post) clears the draft; a dismissal that keeps the text —
  // keep editing, drag-down — relies on the durable draft, so the unmount
  // flush must stay enabled.
  return (
    <>
      <PrFormSheetHeader
        title={t('prReview.composer.addTitle')}
        eyebrow={eyebrow ?? (prRef ? providerPrRefLabel(prRef) : `${owner}/${repo}#${number}`)}
        onBack={handleCancel}
      />
      <ScrollView
        ref={scrollRef}
        className="flex-1 bg-background"
        contentContainerClassName="pb-1"
        keyboardShouldPersistTaps="handled"
        automaticallyAdjustKeyboardInsets
        keyboardDismissMode="interactive"
      >
        <View className={SCREEN_BODY_CLASS}>
          {draft.settled ? (
            <CommentBodyField
              inputRef={bodyInputRef}
              isDisabled={isSubmitting}
              defaultValue={bodyRef.current}
              onChangeText={handleBodyChange}
            />
          ) : (
            // Keep the field's own box while the durable draft loads: the
            // sheet then opens on the same geometry it keeps, the footer does
            // not jump when the field mounts, and the first ink of the scroll
            // body stays at its top (a body with no first block would leave
            // the footer label as the first thing the screen shows).
            <View
              className={cn(
                'rounded-md border border-transparent',
                keyboardVisible ? 'min-h-12' : 'min-h-14'
              )}
            />
          )}
          <ComposerInlineError feedback={feedback} />
        </View>

        <PrFormSheetFooter>
          <Button
            onPress={() => {
              void handleSubmit();
            }}
            loading={isSubmitting}
            disabled={submitDisabled}
            accessibilityLabel={t('prReview.composer.comment')}
          >
            <Text>{t('prReview.composer.comment')}</Text>
          </Button>
        </PrFormSheetFooter>
      </ScrollView>
      {dialog}
    </>
  );
}
