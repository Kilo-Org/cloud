import { router } from 'expo-router';
import { Alert } from 'react-native';

import { CURRENT_UGC_TERMS_VERSION, UGC_AGE_POSTURE } from '@kilocode/app-shared/moderation';

import { i18n } from '@/i18n';
import { classifyPrReviewMutationError } from '@/lib/pr-review/classify-pr-review-query-state';
import {
  captureUgcTermsAcceptanceFence,
  hasAcceptedUgcTermsCached,
  invalidateUgcTermsAcceptanceCacheForUser,
  markUgcTermsAcceptanceCached,
} from '@/lib/pr-review/ugc-terms-cache';
import { trpcClient } from '@/lib/trpc';

/**
 * Outcome of the UGC Terms gate. `accepted` means the current version is
 * already accepted or the user accepted now (the caller may post).
 * `dismissed` means the gate closed without acceptance: the user cancelled, or
 * they opened the terms to read them. `outdated` means the accept was rejected
 * because the version is stale — terminal, the caller must not post. `unknown`
 * means the Terms status could not be read, so acceptance is unconfirmed.
 */
export type TermsGateOutcome =
  | { kind: 'accepted' }
  | { kind: 'dismissed' }
  | { kind: 'outdated' }
  | { kind: 'unknown' };

/**
 * Best-effort UGC Terms gate. Returns `accepted` when the current version is
 * already accepted, or when the user accepts now. A transient accept failure
 * re-prompts with a Retry CTA; an outdated-version reject returns `outdated`
 * (terminal). A `getTermsStatus` failure returns `unknown`: the write may still
 * be attempted (the server enforces Terms), but a pending Terms error must stay
 * visible instead of being cleared as if acceptance was confirmed.
 */
export type EnsureTermsAcceptedOptions = {
  /** Known account id. Absent or empty disables cache reads and writes. */
  readonly userId?: string;
  /** Terms version to key the cache by. Defaults to the current app version. */
  readonly termsVersion?: string;
  /** Drops cached entries before querying, for server-rejected writes. */
  readonly forceRefresh?: boolean;
};

export async function ensureTermsAcceptedOutcome(
  options: EnsureTermsAcceptedOptions = {}
): Promise<TermsGateOutcome> {
  const termsVersion = options.termsVersion ?? CURRENT_UGC_TERMS_VERSION;
  const { userId } = options;
  if (options.forceRefresh) {
    invalidateUgcTermsAcceptanceCacheForUser(userId);
  }
  if (hasAcceptedUgcTermsCached(userId, termsVersion)) {
    return { kind: 'accepted' };
  }
  const fence = captureUgcTermsAcceptanceFence();
  try {
    const status = await trpcClient.moderation.getTermsStatus.query();
    if (status.accepted) {
      markUgcTermsAcceptanceCached({ userId, termsVersion, fence });
      return { kind: 'accepted' };
    }
    return await promptTermsAcceptance(status.currentVersion, { userId, termsVersion, fence });
  } catch {
    return { kind: 'unknown' };
  }
}

async function promptTermsAcceptance(
  version: string,
  context: {
    readonly userId: string | undefined;
    readonly termsVersion: string;
    readonly fence: ReturnType<typeof captureUgcTermsAcceptanceFence>;
  }
): Promise<TermsGateOutcome> {
  const { userId, termsVersion, fence } = context;
  const outcome = await new Promise<TermsGateOutcome>(resolve => {
    async function accept() {
      try {
        await trpcClient.moderation.acceptTerms.mutate({
          version,
          agePosture: UGC_AGE_POSTURE,
        });
        markUgcTermsAcceptanceCached({ userId, termsVersion, fence });
        resolve({ kind: 'accepted' });
      } catch (error) {
        // A BAD_REQUEST reject is the server's stale-version marker: terminal.
        // Anything else (network, 5xx) is transient and re-prompts with Retry.
        if (classifyPrReviewMutationError(error).kind === 'bad-request') {
          resolve({ kind: 'outdated' });
        } else {
          showRetry();
        }
      }
    }
    function showRetry() {
      Alert.alert(
        i18n.t('common.termsOfService'),
        i18n.t('prReview.discussion.termsAcceptRetry'),
        [
          {
            text: i18n.t('common.cancel'),
            style: 'cancel',
            onPress: () => {
              resolve({ kind: 'dismissed' });
            },
          },
          {
            text: i18n.t('common.retry'),
            onPress: () => void accept(),
          },
        ],
        { cancelable: false }
      );
    }
    const show = () => {
      Alert.alert(
        i18n.t('common.termsOfService'),
        i18n.t('prReview.discussion.termsCopy'),
        [
          {
            text: i18n.t('common.cancel'),
            style: 'cancel',
            onPress: () => {
              resolve({ kind: 'dismissed' });
            },
          },
          {
            text: i18n.t('prReview.discussion.viewTerms'),
            onPress: () => {
              // Tapping any button dismisses the alert, so this arm must settle
              // the gate itself: the submit that awaited it abandons its attempt
              // instead of staying pending behind a spinner. Acceptance is still
              // unconfirmed, so sending again re-enters this gate.
              resolve({ kind: 'dismissed' });
              // The terms render in their own native screen, not a browser.
              router.push({ pathname: '/(app)/legal/[document]', params: { document: 'terms' } });
            },
          },
          {
            text: i18n.t('prReview.discussion.acceptTerms'),
            onPress: () => {
              void accept();
            },
          },
        ],
        { cancelable: false }
      );
    };
    show();
  });
  return outcome;
}
