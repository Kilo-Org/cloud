import * as Haptics from 'expo-haptics';
import { notificationHaptic } from '@/lib/haptics';
import { type TFunction } from 'i18next';
import { type ProviderPrPlatform } from '@kilocode/app-shared/provider-review';
import { type RefObject, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useConfirmDialog } from '@/components/ui/dialog';
import { useLatestRef } from '@/components/agents/use-latest-ref';
import { providerPrMergeTitles } from '@/components/pr-review/merge/pr-merge-titles';
import { providerPrNounKey } from '@/components/pr-review/pr-review-provider-noun';
import { classifyPrReviewMutationError } from '@/lib/pr-review/classify-pr-review-query-state';
import { type AllowedMergeMethod } from '@/lib/pr-review/merge/merge-blocked-reasons';
import { normalizeHeadSha } from '@/lib/pr-review/merge/head-sha';
import { applyMergeSuccessEffects } from '@/lib/pr-review/merge/merge-success-effects';
import {
  isPrOperationNotAdmitted,
  isPrOperationPersistenceFailed,
  PR_OPERATION_NOT_RECORDED_COPY_KEY,
  prMutationRetryableCopyKey,
  staleHeadRejectionMessage,
} from '@/lib/pr-review/merge/pr-operation-ledger';
import {
  type EnableAutoMergeVars,
  type MergeVars,
  useEnableAutoMergeMutation,
  useMergePullRequestMutation,
} from '@/lib/pr-review/merge/use-pr-merge-mutations';
import { reconnectExpiredMessage } from '@/lib/pr-review/mutation-error-display';
import { githubPrRef, type ProviderPrRef } from '@/lib/pr-review/provider-pr-ref';

function mergeForbiddenCopy(platform: ProviderPrPlatform | undefined, t: TFunction): string {
  return platform
    ? t('prReview.merge.providerBlocked.permission', { term: t(providerPrNounKey(platform)) })
    : t('prReview.merge.forbidden');
}

export function usePrMergeSubmit({
  owner,
  repoName,
  number,
  headSha,
  liveHeadSha,
  prNodeId,
  mode,
  prRef,
  method,
  noMethodsAllowed,
  showDeleteBranchToggle,
  deleteBranch,
  titleRef,
  messageRef,
  clearMergeDraft,
  onDismiss,
}: Readonly<{
  owner: string;
  repoName: string;
  number: number;
  headSha: string;
  liveHeadSha: string;
  prNodeId: string;
  mode: 'merge' | 'enable-auto-merge';
  prRef?: ProviderPrRef;
  method: AllowedMergeMethod;
  noMethodsAllowed: boolean;
  showDeleteBranchToggle: boolean;
  deleteBranch: boolean;
  titleRef: RefObject<string>;
  messageRef: RefObject<string>;
  clearMergeDraft: () => void;
  onDismiss: () => void;
}>) {
  const { t } = useTranslation();
  const { confirm, dialog } = useConfirmDialog();
  const [inlineError, setInlineError] = useState<string | null>(null);
  const [inlineErrorKind, setInlineErrorKind] = useState<
    'retryable' | 'non-retryable' | 'reconnect' | null
  >(null);
  // The connection check settles after the render that started it, so clearing
  // the latch reads the live kind through this ref rather than the closure the
  // notice captured when it was pressed.
  const inlineErrorKindRef = useLatestRef(inlineErrorKind);
  const headChanged = normalizeHeadSha(headSha) !== normalizeHeadSha(liveHeadSha);
  const headChangedRef = useLatestRef(headChanged);
  const ref = useMemo(() => ({ owner, repo: repoName, number }), [owner, repoName, number]);
  const mergeMutation = useMergePullRequestMutation(prRef ?? ref);
  const enableAutoMergeMutation = useEnableAutoMergeMutation(prRef ?? ref);
  const isMutating =
    (mode === 'merge' && mergeMutation.isPending) ||
    (mode === 'enable-auto-merge' && enableAutoMergeMutation.isPending);
  const lastError = mode === 'merge' ? mergeMutation.error : enableAutoMergeMutation.error;
  const providerPlatform = prRef?.platform;

  useEffect(() => {
    if (lastError) {
      // Persistence failure and a moved head cannot safely retry the same intent.
      if (isPrOperationPersistenceFailed(lastError)) {
        setInlineError(t(PR_OPERATION_NOT_RECORDED_COPY_KEY));
        setInlineErrorKind('non-retryable');
        return;
      }
      const staleHead = staleHeadRejectionMessage(lastError);
      if (staleHead !== null) {
        setInlineError(staleHead);
        setInlineErrorKind('non-retryable');
        return;
      }
      // The intent store refused the merge before anything was sent, and only a
      // resolved intent frees a slot: a Retry here could never succeed.
      if (isPrOperationNotAdmitted(lastError)) {
        setInlineError(lastError.message);
        setInlineErrorKind('non-retryable');
        return;
      }
      const classification = classifyPrReviewMutationError(lastError);
      if (classification.kind === 'bad-request' || classification.kind === 'forbidden') {
        setInlineError(
          classification.kind === 'forbidden'
            ? mergeForbiddenCopy(providerPlatform, t)
            : t('prReview.merge.cannotMerge')
        );
        setInlineErrorKind('non-retryable');
      } else if (classification.kind === 'reconnect') {
        setInlineError(reconnectExpiredMessage(providerPlatform));
        setInlineErrorKind('reconnect');
      } else {
        setInlineError(
          lastError instanceof Error ? lastError.message : t(prMutationRetryableCopyKey('merge'))
        );
        setInlineErrorKind('retryable');
      }
    }
  }, [lastError, t, providerPlatform]);

  function buildMergeInput(): MergeVars {
    if (prRef) {
      const commitMessage = messageRef.current.trim();
      return {
        expectedHeadSha: normalizeHeadSha(headSha),
        ...(prRef.platform === 'gitlab'
          ? {
              squash: method === 'squash',
              ...(titleRef.current.trim().length > 0
                ? { commitTitle: titleRef.current.trim() }
                : {}),
            }
          : {}),
        deleteBranch: showDeleteBranchToggle ? deleteBranch : false,
        ...(commitMessage.length > 0 ? { commitMessage } : {}),
      };
    }
    return {
      owner,
      repo: repoName,
      number,
      method,
      commitTitle: titleRef.current.trim().length > 0 ? titleRef.current.trim() : undefined,
      commitMessage: messageRef.current.trim().length > 0 ? messageRef.current.trim() : undefined,
      deleteBranch: showDeleteBranchToggle ? deleteBranch : false,
      expectedHeadSha: normalizeHeadSha(headSha),
    };
  }

  function buildAutoMergeInput(): EnableAutoMergeVars {
    if (prRef) {
      return { expectedHeadSha: normalizeHeadSha(headSha) };
    }
    const autoMethod: 'MERGE' | 'SQUASH' | 'REBASE' = (() => {
      if (method === 'merge') {
        return 'MERGE';
      }
      if (method === 'squash') {
        return 'SQUASH';
      }
      return 'REBASE';
    })();
    return {
      prNodeId,
      method: autoMethod,
      commitTitle: titleRef.current.trim().length > 0 ? titleRef.current.trim() : undefined,
      commitMessage: messageRef.current.trim().length > 0 ? messageRef.current.trim() : undefined,
      expectedHeadOid: normalizeHeadSha(headSha),
    };
  }

  async function performSubmit() {
    if (headChangedRef.current) {
      return;
    }
    setInlineError(null);
    setInlineErrorKind(null);
    try {
      let celebrate = false;
      // eslint-disable-next-line typescript-eslint/prefer-ternary -- awaits inside branches can't be a ternary expression
      if (mode === 'merge') {
        const result = await mergeMutation.mutateAsync(buildMergeInput());
        ({ celebrate } = applyMergeSuccessEffects(
          result,
          prRef ?? githubPrRef(owner, repoName, number)
        ));
      } else {
        await enableAutoMergeMutation.mutateAsync(buildAutoMergeInput());
        celebrate = true;
      }
      if (celebrate) {
        notificationHaptic(Haptics.NotificationFeedbackType.Success);
        clearMergeDraft();
        onDismiss();
      }
    } catch {
      // The mutation error effect renders failures without dismissing the sheet.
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

  function handleConfirmPress() {
    if (isMutating || noMethodsAllowed || headChanged) {
      return;
    }
    setInlineError(null);
    setInlineErrorKind(null);
    const submit = () => {
      void performSubmit();
    };
    if (mode === 'merge') {
      const confirmTitle = providerPrMergeTitles(t, prRef ? prRef.platform : 'github').confirm;
      confirm({
        title: confirmTitle,
        message: t('prReview.merge.confirmMessage'),
        confirmLabel: t('prReview.merge.merge'),
        onConfirm: submit,
      });
      return;
    }
    confirm({
      title: t('prReview.merge.enableAutoMergeConfirmTitle'),
      message: prRef
        ? t('prReview.merge.enableAutoMergeConfirmMessageTerm', {
            term: t(providerPrNounKey(prRef.platform)),
          })
        : t('prReview.merge.enableAutoMergeConfirmMessage'),
      confirmLabel: t('prReview.merge.enableAutoMerge'),
      onConfirm: submit,
    });
  }

  return {
    isMutating,
    inlineError,
    inlineErrorKind,
    clearReconnectError,
    handleConfirmPress,
    headChanged,
    dialog,
  };
}
