/* eslint-disable max-lines -- the sheet draws the whole-body load, permission, paused and terminal failure states beside the form from one draft */
import { ShieldOff } from '@/components/ui/icons';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { DismissSheetFrame } from '@/components/security-agent/dismiss-sheet-frame';
import {
  DISMISS_REASONS,
  type DismissReason,
  getDismissFindingDefaults,
  isDismissReason,
  MAX_DISMISS_COMMENT_LENGTH,
} from '@/components/security-agent/dismissal-reasons';
import { EmptyState } from '@/components/empty-state';
import { QueryError } from '@/components/query-error';
import { RefusalStatus } from '@/components/refusal-status';
import { SheetHeader } from '@/components/sheet-header';
import { SheetScrollView } from '@/components/tab-screen';
import { PillGroup } from '@/components/security-agent/settings-pill-group';
import { DismissFindingSkeleton } from '@/components/security-agent/dismiss-finding-skeleton';
import { SettingsRecoveryStatus } from '@/components/security-agent/settings-recovery-status';
import { Card } from '@/components/ui/card';
import { FormField } from '@/components/ui/form-field';
import { Text } from '@/components/ui/text';
import {
  type DismissFailure,
  isDismissFailureRetryable,
  resolveDismissFailure,
} from '@/components/security-agent/dismiss-finding-failure';
import { useSecurityAgentCapability } from '@/lib/hooks/use-security-agent';
import { usePopOnce } from '@/lib/navigation/pop-once';
import { useFormSheetHeaderTopInset } from '@/lib/navigation/sheet-header-top-inset';
import {
  isSecurityTrialRefusal,
  isSecurityTrialRefusalCopyKey,
  securityMutationCopyKey,
} from '@/lib/security-agent-ledger';
import { useSecurityDismissDraft } from '@/lib/hooks/use-security-dismiss-draft';
import { useCurrentUserId } from '@/lib/hooks/use-current-user-id';
import { currentAuthEpoch, isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import { isSignOutActive } from '@/lib/auth/sign-out-state';
import {
  useDismissSecurityFinding,
  useRetrySecurityFinding,
  useSecurityFinding,
} from '@/lib/hooks/use-security-findings';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { useCommittedConnectivityStatus } from '@/lib/hooks/use-offline-banner-state';
import {
  classifyReadFailureKind,
  classifyReadFailureVariant,
  isReadPausedBeforeData,
  readFailureKindVariant,
} from '@/lib/query/read-failure-variant';
import { useBillingAction, useCanManageBilling } from '@/lib/trial-refusal';
import { cn } from '@/lib/utils';

type DismissFindingScreenProps = {
  scope: string;
  findingId: string;
};

export function DismissFindingScreen({ scope, findingId }: Readonly<DismissFindingScreenProps>) {
  const { userId } = useCurrentUserId();
  return (
    <DismissFindingScreenContent
      key={`${userId ?? ''}\u0000${scope}\u0000${findingId}`}
      scope={scope}
      findingId={findingId}
    />
  );
}

function DismissFindingScreenContent({ scope, findingId }: Readonly<DismissFindingScreenProps>) {
  const popOnce = usePopOnce();
  const { t } = useTranslation();
  // The route is a formSheet pushed over the scope dashboard, so the sheet
  // settles a status-bar inset below the window top and the header reserves no
  // clearance of its own (`useFormSheetHeaderTopInset`).
  const headerTopInset = useFormSheetHeaderTopInset();
  const capability = useSecurityAgentCapability(scope);
  const findingQuery = useSecurityFinding(scope, findingId);
  const findingRetry = useRetrySecurityFinding(scope, findingId);
  const [reason, setReason] = useState<DismissReason | null>(null);
  const commentRef = useRef('');
  const dismissFinding = useDismissSecurityFinding(scope);
  const dismissDraft = useSecurityDismissDraft(scope, findingId);
  // The reader's role, read once: the mapping that built `dismissFinding.error`
  // took the same role read, and the draft records which refusal it was rather
  // than which reader saw it, so the stored sentence is re-translated for this
  // reader while `useBillingAction` offers the step from the same predicate.
  const canManageBilling = useCanManageBilling(scope);
  const billingAction = useBillingAction(scope);
  const connectivity = useCommittedConnectivityStatus();

  // Restore the reason and comment from the stored draft once, so a retry
  // reopens the form with the user's last intent. Without a draft, derive the
  // suggested defaults from the finding's analysis once the finding, capability
  // and draft hydration have all settled. Later refetches never overwrite the
  // user's edits.
  const prefillAppliedRef = useRef(false);
  const userEditedReasonRef = useRef(false);
  const userEditedCommentRef = useRef(false);
  const initialCommentRef = useRef<string | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  useEffect(() => {
    if (
      prefillAppliedRef.current ||
      !dismissDraft.hydrated ||
      !findingQuery.data ||
      capability.status !== 'allowed' ||
      findingQuery.data.status !== 'open'
    ) {
      return;
    }
    prefillAppliedRef.current = true;
    const draft = dismissDraft.draft;
    if (draft) {
      if (!userEditedReasonRef.current && isDismissReason(draft.reason)) {
        setReason(draft.reason);
      }
      if (!userEditedCommentRef.current) {
        commentRef.current = draft.comment.slice(0, MAX_DISMISS_COMMENT_LENGTH);
      }
      return;
    }
    const defaults = getDismissFindingDefaults(findingQuery.data.analysis);
    if (!defaults) {
      return;
    }
    if (!userEditedReasonRef.current) {
      setReason(defaults.reason);
    }
    if (!userEditedCommentRef.current) {
      commentRef.current = defaults.comment;
    }
  }, [dismissDraft.hydrated, dismissDraft.draft, findingQuery.data, capability.status]);

  const onSubmit = () => {
    if (!reason) {
      return;
    }
    const authEpoch = currentAuthEpoch();
    const comment = commentRef.current.slice(0, MAX_DISMISS_COMMENT_LENGTH).trim();
    // Record the intent before the request so a pre-accept failure (no
    // command id) leaves a durable draft the retry card can restore.
    dismissDraft.persist({ reason, comment, lastError: null, retryable: null, lastErrorKey: null });
    dismissFinding.mutate(
      { findingId, reason, comment: comment || undefined },
      {
        // Pop only once the command is accepted — the scope command observer
        // reports the terminal (success/failure) toast once it resolves.
        onSuccess: () => {
          if (!isCurrentAuthEpoch(authEpoch) || isSignOutActive()) {
            return;
          }
          // Authoritative accept: the intent is recorded server-side, so the
          // durable draft is no longer needed.
          dismissDraft.clear();
          if (mountedRef.current) {
            popOnce();
          }
        },
        onError: error => {
          if (!isCurrentAuthEpoch(authEpoch) || isSignOutActive()) {
            return;
          }
          dismissDraft.persist({
            reason,
            comment,
            lastError: error.message,
            lastErrorKey: securityMutationCopyKey(error, canManageBilling),
            retryable: isDismissFailureRetryable(error),
          });
        },
      }
    );
  };

  // Persist the reason and comment as the user types (debounced by the drafts
  // module), so a typed draft survives leave and reopen without a submit. The
  // existing `lastError`/`lastErrorKey`/`retryable` are preserved: editing an
  // unresolved failure must not clear the retry card until the user re-submits.
  const persistOnType = (nextReason: DismissReason | null, nextComment: string) => {
    const existing = dismissDraft.draft;
    dismissDraft.save({
      reason: nextReason ?? '',
      comment: nextComment.slice(0, MAX_DISMISS_COMMENT_LENGTH),
      lastError: existing?.lastError ?? null,
      lastErrorKey: existing?.lastErrorKey ?? null,
      retryable: existing?.retryable ?? null,
    });
  };

  // Load the finding (and the manage capability it depends on) before the
  // form ever mounts — an invalid/fixed/dismissed finding, or a viewer
  // without manage rights, must never see an editable form that only fails
  // once submitted to the backend.
  const errorCode = findingQuery.error?.data?.code;
  const notFound = findingQuery.isError && (errorCode === 'NOT_FOUND' || errorCode === 'FORBIDDEN');

  if (notFound) {
    return (
      <DismissSheetFrame>
        <QueryError
          variant="not-found"
          title={t('securityAgent.dismiss.notFoundTitle')}
          message={t('securityAgent.dismiss.notFoundDescription')}
        />
      </DismissSheetFrame>
    );
  }

  if (findingQuery.isError && !findingQuery.data) {
    // The title names what failed; the variant supplies the cause and next step.
    return (
      <DismissSheetFrame>
        <QueryError
          variant={classifyReadFailureVariant({
            errors: [findingQuery.error],
            isPaused: findingQuery.fetchStatus === 'paused',
            connectivity,
          })}
          title={t('securityAgent.dismiss.couldNotLoad')}
          onRetry={() => void findingQuery.refetch()}
        />
      </DismissSheetFrame>
    );
  }

  // A paused first read never reaches the loading gate: name the connection
  // and offer Retry. A deliberate retry retires the paused promise a plain
  // `refetch` would only join. The capability read comes through the hook that
  // owns the shared organizations options, so it never pauses: it settles into
  // the failure branch below instead.
  const findingPaused = isReadPausedBeforeData({ ...findingQuery, connectivity });
  if (findingPaused) {
    return (
      <DismissSheetFrame>
        <QueryError
          variant="offline"
          message={t('securityAgent.dismiss.couldNotLoad')}
          onRetry={() => {
            void findingRetry.retry();
          }}
          isRetrying={findingRetry.isRetrying}
        />
      </DismissSheetFrame>
    );
  }

  if (capability.status === 'error') {
    // The capability read settles instead of pausing, so its own error names
    // the cause: a failure that never reached the server is the connection's,
    // and the deadline keeps its own wording.
    const kind = classifyReadFailureKind({
      errors: capability.error ? [capability.error] : [],
      isPaused: false,
      connectivity,
    });
    return (
      <DismissSheetFrame>
        <QueryError
          variant={readFailureKindVariant(kind)}
          message={t('securityAgent.dismiss.couldNotCheckPermissions')}
          onRetry={() => void capability.refetch()}
        />
      </DismissSheetFrame>
    );
  }
  // `capability.isLoading` is `isPending && isFetching`, so the gate reads
  // `status` instead: the hook reports 'loading' for every capability read
  // without data, whether it is still in flight or has not started.
  if (
    findingQuery.isLoading ||
    !findingQuery.data ||
    capability.status === 'loading' ||
    !dismissDraft.hydrated
  ) {
    return <DismissFindingSkeleton />;
  }

  const finding = findingQuery.data;

  if (!capability.canManage) {
    return (
      <DismissSheetFrame>
        <EmptyState
          icon={ShieldOff}
          title={t('securityAgent.dismiss.cannotDismissTitle')}
          description={t('securityAgent.dismiss.cannotDismissDescription')}
        />
      </DismissSheetFrame>
    );
  }

  if (finding.status !== 'open') {
    return (
      <DismissSheetFrame>
        <EmptyState
          icon={ShieldOff}
          title={t('securityAgent.dismiss.cannotDismissTitle')}
          description={t('securityAgent.dismiss.alreadyResolvedDescription')}
        />
      </DismissSheetFrame>
    );
  }

  const dismissFailure: DismissFailure | null = resolveDismissFailure(
    dismissFinding.isError ? dismissFinding.error : null,
    dismissDraft.draft,
    canManageBilling
  );
  // A terminal rejection ended the intent, so disable the CTA and let the
  // inline copy explain the outcome. The lapsed-trial refusal is the one where
  // the reader can end the state from here, so a reader who can change the plan
  // is offered that step under the sentence.
  const dismissBlocked = dismissFailure?.kind === 'terminal';
  // The sentence can come from the live rejection or from the draft that
  // survives the sheet, so the ledger is asked about whichever one holds it:
  // the raw error, or the key that names the copy the draft replays.
  const dismissIsTrialRefusal = dismissFinding.isError
    ? isSecurityTrialRefusal(dismissFinding.error)
    : isSecurityTrialRefusalCopyKey(dismissDraft.draft?.lastErrorKey);
  const dismissRefusalAction = dismissIsTrialRefusal ? billingAction : undefined;

  initialCommentRef.current ??= dismissDraft.draft
    ? dismissDraft.draft.comment.slice(0, MAX_DISMISS_COMMENT_LENGTH)
    : (getDismissFindingDefaults(finding.analysis)?.comment ?? '');
  const initialComment = initialCommentRef.current;
  if (!userEditedCommentRef.current) {
    commentRef.current = initialComment;
  }

  return (
    <View className="flex-1 bg-background">
      <SheetHeader
        title={t('securityAgent.dismiss.title')}
        topInset={headerTopInset}
        onCancel={popOnce}
        onDone={onSubmit}
        // The commit waits for the reason the backend requires, and for a
        // terminal rejection it stays down: the inline copy explains why.
        doneDisabled={!reason || dismissBlocked}
        doneBusy={dismissFinding.isPending}
      />
      {/* SheetScrollView keeps the iOS native keyboard inset and, on Android
          where that inset does nothing, ends the frame at the keyboard's top
          so the focused comment field scrolls clear of it. It also applies
          the side insets. */}
      <SheetScrollView
        className="flex-1"
        contentContainerClassName={cn(SCREEN_BODY_CLASS, 'pb-8')}
        automaticallyAdjustKeyboardInsets
        keyboardShouldPersistTaps="handled"
      >
        {/* The dismissal is irreversible on GitHub, so the form names its
            target the way finding-details-panel.tsx does: the title, then the
            repository, then the package. Every line wraps instead of
            truncating — a long title must stay readable to confirm the
            finding. */}
        <Card>
          <Text className="text-base font-medium" direction="auto">
            {finding.title}
          </Text>
          <Text variant="muted" className="text-xs" direction="auto">
            {finding.repo_full_name}
          </Text>
          <Text variant="muted" className="text-xs" direction="auto">
            {finding.package_name} ({finding.package_ecosystem})
          </Text>
        </Card>
        {findingQuery.isError ? (
          <SettingsRecoveryStatus
            message={t('securityAgent.dismiss.couldNotLoad')}
            isRetrying={findingQuery.isFetching}
            onRetry={() => void findingQuery.refetch()}
          />
        ) : null}
        {capability.isError ? (
          <SettingsRecoveryStatus
            message={t('securityAgent.dismiss.couldNotCheckPermissions')}
            isRetrying={capability.isFetching}
            onRetry={() => void capability.refetch()}
          />
        ) : null}
        <PillGroup
          label={t('securityAgent.dismiss.reason')}
          options={DISMISS_REASONS.map(option => ({
            value: option.value,
            label: t(option.labelKey),
          }))}
          value={reason}
          disabled={false}
          onChange={value => {
            userEditedReasonRef.current = true;
            setReason(value);
            persistOnType(value, commentRef.current);
          }}
        />

        <FormField
          label={t('securityAgent.dismiss.commentLabel')}
          multiline
          textAlignVertical="top"
          placeholder={t('securityAgent.dismiss.commentPlaceholder')}
          defaultValue={initialComment}
          maxLength={MAX_DISMISS_COMMENT_LENGTH}
          className="h-24 leading-[1.25rem]"
          onChangeText={value => {
            userEditedCommentRef.current = true;
            const nextComment = value.slice(0, MAX_DISMISS_COMMENT_LENGTH);
            commentRef.current = nextComment;
            persistOnType(reason, nextComment);
          }}
        />

        {dismissFailure !== null &&
          (dismissRefusalAction === undefined ? (
            <Text className="text-sm text-destructive">{dismissFailure.message}</Text>
          ) : (
            <RefusalStatus
              message={dismissFailure.message}
              action={dismissRefusalAction}
              className="text-sm"
            />
          ))}
      </SheetScrollView>
    </View>
  );
}
