import {
  Keyboard,
  ScrollView,
  type ScrollViewInstance,
  type TextInput,
  useWindowDimensions,
} from 'react-native';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import {
  type ProviderPrMergeState,
  providerPrScopedKey,
  type ProviderReviewCapability,
} from '@kilocode/app-shared/provider-review';

import { PrFormSheetHeader } from '@/components/pr-review/pr-form-sheet-chrome';
import {
  type AllowedMergeMethod,
  type PrMergeMethod,
  type PrOverviewRepoSettings,
} from '@/lib/pr-review/merge/merge-blocked-reasons';
import {
  defaultMergeMethodOptionFor,
  mergeMethodOptionsFor,
} from '@/components/pr-review/merge/pr-merge-icons';
import {
  MergeSheetFormBody,
  MergeSheetFormSkeleton,
} from '@/components/pr-review/merge/pr-merge-sheet-parts';
import {
  type PrMergeGate,
  PrMergeProviderBody,
} from '@/components/pr-review/merge/pr-merge-provider-body';
import { usePrMergeDraft } from '@/components/pr-review/merge/use-pr-merge-draft';
import { usePrMergeSubmit } from '@/components/pr-review/merge/use-pr-merge-submit';
import { providerPrNounKey } from '@/components/pr-review/pr-review-provider-noun';
import { defaultCommitTitle } from '@/lib/pr-review/merge/merge-commit-defaults';
import { normalizeHeadSha } from '@/lib/pr-review/merge/head-sha';
import { providerPrMergeRepoSettings, type ProviderPrRef } from '@/lib/pr-review/provider-pr-ref';

// flexGrow makes the ScrollView's content container at least the viewport
// tall, so a short arm's spacer can push its footer to the sheet's bottom.
const SHEET_SCROLL_CONTENT_STYLE = { flexGrow: 1, paddingBottom: 4 };

function isHalfDetentFor(viewportHeight: number, windowHeight: number): boolean {
  return viewportHeight > 0 && viewportHeight < windowHeight * 0.65;
}

function mergeGateFor({
  prRef,
  mergeState,
  mode,
  autoMergeCapability,
}: Readonly<{
  prRef: ProviderPrRef | undefined;
  mergeState: ProviderPrMergeState | null | undefined;
  mode: 'merge' | 'enable-auto-merge';
  autoMergeCapability: ProviderReviewCapability | undefined;
}>): PrMergeGate {
  if (!prRef) {
    return { kind: 'github' };
  }
  if (!mergeState) {
    return { kind: 'unknown' };
  }
  return mode === 'enable-auto-merge'
    ? { kind: 'auto-merge', mergeState, capability: autoMergeCapability }
    : { kind: 'merge', mergeState };
}

type PrMergeSheetProps = Readonly<{
  owner: string;
  repoName: string;
  number: number;
  headSha: string;
  /** The head SHA the user actually reviewed, forwarded through the merge route. */
  reviewedHeadSha?: string;
  isCrossRepo: boolean;
  prNodeId: string;
  title: string;
  bodyMarkdown: string | null;
  repo: PrOverviewRepoSettings;
  initialMethod: PrMergeMethod;
  mode: 'merge' | 'enable-auto-merge';
  sheetTitle: string;
  /** The reference under the title; absent when the route names no request. */
  eyebrow?: string;
  prRef?: ProviderPrRef;
  /**
   * A provider arm normally carries the merge-state read; a missing value
   * renders the body's unknown terminal, never a confirm control.
   */
  mergeState?: ProviderPrMergeState | null;
  autoMergeCapability?: ProviderReviewCapability;
  /**
   * The caller's merge-state read: `retry` re-reads the state an `unknown`
   * gate could not produce, `isRetrying` is that read's fetching flag. The
   * sheet has no fallback of its own — the overview refetch cannot clear a
   * gate derived from the merge state.
   */
  mergeStateRetry: Readonly<{ retry: () => void; isRetrying: boolean }>;
  onDismiss: () => void;
}>;

export function PrMergeSheet(props: PrMergeSheetProps) {
  const {
    owner,
    repoName,
    number,
    headSha,
    reviewedHeadSha,
    isCrossRepo,
    prNodeId,
    title,
    bodyMarkdown,
    repo: repoSettings,
    initialMethod,
    mode,
    sheetTitle,
    eyebrow,
    prRef,
    mergeState,
    autoMergeCapability,
    mergeStateRetry,
    onDismiss,
  } = props;
  const { t } = useTranslation();
  // Labels resolve through module i18n; rebuild so an open sheet follows language changes.
  const effectiveRepoSettings: PrOverviewRepoSettings = prRef
    ? { ...repoSettings, ...providerPrMergeRepoSettings(prRef.platform) }
    : repoSettings;
  const methodOptions = mergeMethodOptionsFor(effectiveRepoSettings);
  const gate = mergeGateFor({ prRef, mergeState, mode, autoMergeCapability });
  const fallbackMethod: AllowedMergeMethod =
    methodOptions.find(o => o.value === initialMethod)?.value ??
    defaultMergeMethodOptionFor(effectiveRepoSettings);
  const showDeleteBranchToggle = prRef ? true : !isCrossRepo;
  const [deleteBranch, setDeleteBranch] = useState<boolean>(repoSettings.deleteBranchOnMerge);
  const titleInputRef = useRef<TextInput>(null);
  const messageInputRef = useRef<TextInput>(null);
  const scrollRef = useRef<ScrollViewInstance | null>(null);
  const { height: windowHeight } = useWindowDimensions();
  // Pin the reviewed head per PR identity: an overview refetch that brings a
  // new head must not silently replace the fence the reviewed sheet submits.
  const liveHeadSha = normalizeHeadSha(headSha);
  const reviewedHead = normalizeHeadSha(reviewedHeadSha ?? headSha);
  const headIdentityKey = providerPrScopedKey(prRef, `${owner}/${repoName}#${number}`);
  const [pinnedHead, setPinnedHead] = useState(() => ({
    identityKey: headIdentityKey,
    sha: reviewedHead,
  }));
  useEffect(() => {
    if (pinnedHead.identityKey === headIdentityKey) {
      return;
    }
    setPinnedHead({ identityKey: headIdentityKey, sha: reviewedHead });
  }, [pinnedHead.identityKey, headIdentityKey, reviewedHead]);
  const pinnedHeadSha = pinnedHead.identityKey === headIdentityKey ? pinnedHead.sha : reviewedHead;
  const {
    settled,
    titleRef,
    messageRef,
    titleSaveRef,
    messageSaveRef,
    method,
    selectMethod,
    clearMergeDraft,
  } = usePrMergeDraft({
    owner,
    repoName,
    number,
    title,
    bodyMarkdown,
    prRef,
    allowedMethods: methodOptions.map(o => o.value),
    fallbackMethod,
  });

  // Half detent (~0.5) vs full: hide delete-branch + tighten message so
  // Merge/Cancel stay above the closed-sheet limit without scrolling.
  // The raw viewport height changes on every drag frame, so keep it in a ref
  // and commit only the boolean classification the form actually consumes.
  const scrollViewportHeightRef = useRef(0);
  const committedHalfDetentRef = useRef(false);
  const [isHalfDetent, setIsHalfDetent] = useState(false);
  function syncHalfDetent(viewportHeight: number, height: number) {
    const next = isHalfDetentFor(viewportHeight, height);
    if (next === committedHalfDetentRef.current) {
      return;
    }
    committedHalfDetentRef.current = next;
    setIsHalfDetent(next);
  }
  useEffect(() => {
    const next = isHalfDetentFor(scrollViewportHeightRef.current, windowHeight);
    if (next === committedHalfDetentRef.current) {
      return;
    }
    committedHalfDetentRef.current = next;
    setIsHalfDetent(next);
  }, [windowHeight]);
  const noMethodsAllowed = methodOptions.length === 0;
  const {
    isMutating,
    inlineError,
    inlineErrorKind,
    clearReconnectError,
    handleConfirmPress,
    headChanged,
    dialog,
  } = usePrMergeSubmit({
    owner,
    repoName,
    number,
    headSha: pinnedHeadSha,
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
  });
  const headChangedNotice = headChanged
    ? `${t('prReview.mutationError.conflict')} (${pinnedHeadSha.slice(0, 7)} → ${liveHeadSha.slice(0, 7)})`
    : null;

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

  // Footer Discard clears the draft; header back passively dismisses and retains it.
  function handleCancel() {
    clearMergeDraft();
    onDismiss();
  }

  return (
    <>
      <PrFormSheetHeader title={sheetTitle} eyebrow={eyebrow} onBack={onDismiss} />
      <ScrollView
        ref={scrollRef}
        className="flex-1 bg-background"
        contentContainerStyle={SHEET_SCROLL_CONTENT_STYLE}
        keyboardShouldPersistTaps="handled"
        automaticallyAdjustKeyboardInsets
        keyboardDismissMode="interactive"
        onLayout={event => {
          const viewportHeight = event.nativeEvent.layout.height;
          scrollViewportHeightRef.current = viewportHeight;
          syncHalfDetent(viewportHeight, windowHeight);
        }}
      >
        {settled ? (
          <PrMergeProviderBody
            gate={gate}
            term={prRef ? t(providerPrNounKey(prRef.platform)) : ''}
            isMutating={isMutating}
            headChangedNotice={headChangedNotice}
            onConfirm={handleConfirmPress}
            onCancel={handleCancel}
            mergeStateRetry={mergeStateRetry}
          >
            <MergeSheetFormBody
              noMethodsAllowed={noMethodsAllowed}
              methodOptions={methodOptions}
              method={method}
              isMutating={isMutating}
              onMethodChange={selectMethod}
              titleRef={titleSaveRef}
              titleInputRef={titleInputRef}
              titlePlaceholder={defaultCommitTitle(title, number)}
              showTitle={prRef?.platform !== 'bitbucket'}
              messageRef={messageSaveRef}
              messageInputRef={messageInputRef}
              isHalfDetent={isHalfDetent}
              showDeleteBranchToggle={showDeleteBranchToggle}
              deleteBranch={deleteBranch}
              onDeleteBranchChange={setDeleteBranch}
              inlineError={inlineError}
              inlineErrorKind={inlineErrorKind}
              headChangedNotice={headChangedNotice}
              onConnectionRestored={clearReconnectError}
              submitLabel={
                mode === 'merge' ? t('prReview.merge.merge') : t('prReview.merge.enableAutoMerge')
              }
              onConfirm={handleConfirmPress}
              onDismiss={handleCancel}
            />
          </PrMergeProviderBody>
        ) : (
          <MergeSheetFormSkeleton
            methodOptions={methodOptions}
            showTitle={prRef?.platform !== 'bitbucket'}
            showDeleteBranchToggle={showDeleteBranchToggle}
          />
        )}
      </ScrollView>
      {dialog}
    </>
  );
}
