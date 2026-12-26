import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ScrollView, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { SessionPageSheet } from '@/components/agents/session-page-sheet';
import { RefusalStatus } from '@/components/refusal-status';
import { SheetHeader } from '@/components/sheet-header';
import { Button } from '@/components/ui/button';
import { useConfirmDialog } from '@/components/ui/dialog';
import { FormField } from '@/components/ui/form-field';
import { Text } from '@/components/ui/text';
import { openExternalUrl } from '@/lib/external-link';
import {
  type ProposalEditorInput,
  useReviewMemoryProposalEditor,
} from '@/lib/hooks/use-review-memory-proposal-editor';
import { REVIEW_MEMORY_PROPOSAL_LIMITS } from '@kilocode/app-shared/code-review';
import { proposalStatusLabel } from '@/lib/review-memory-proposals';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

export function ReviewMemoryProposalSheet(props: ProposalEditorInput) {
  const { permission } = props;
  const { t } = useTranslation();
  const insets = useSafeAreaInsets();
  const dismissal = useConfirmDialog();
  // The screen presents this sheet in place and unmounts it once the close
  // completes, so the dismissal animation needs a `visible` of its own here: the
  // close sets it false, the native sheet slides out, and the parent's close runs
  // from the dismissal report. A step that leaves the sheet hands its navigation
  // through the same handoff, so the billing route is pushed onto a stack with no
  // sheet above it instead of under a sheet that is still presented.
  const [visible, setVisible] = useState(true);
  const afterDismissRef = useRef<(() => void) | null>(null);
  const close = (after?: () => void) => {
    afterDismissRef.current = after ?? null;
    setVisible(false);
  };
  const dismissed = () => {
    const after = afterDismissRef.current;
    afterDismissRef.current = null;
    props.onClose();
    after?.();
  };
  const {
    record,
    draft,
    revision,
    dirty,
    valid,
    failure,
    failureMessage,
    failureAction,
    pending,
    canEdit,
    busy,
    changeField,
    perform,
    requestClose,
    requestCloseThen,
    requestDismiss,
    dialog,
  } = useReviewMemoryProposalEditor({ ...props, onClose: close });
  const refusalAction =
    failureAction === undefined
      ? undefined
      : {
          label: failureAction.label,
          onPress: () => {
            requestCloseThen(failureAction.onPress);
          },
        };

  return (
    <SessionPageSheet
      visible={visible}
      onClose={requestClose}
      onRequestDismiss={requestDismiss}
      onDismiss={dismissed}
    >
      <SheetHeader
        title={t('codeReviewer.reviewMemory.proposalDetails')}
        onDone={requestClose}
        doneLabel={t('common.close')}
        disabled={busy}
        topInset="ios-page-sheet"
      />
      <ScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        automaticallyAdjustKeyboardInsets
        keyboardShouldPersistTaps="handled"
      >
        <Text className="text-base font-semibold">{record.title}</Text>
        <Text variant="muted" selectable>
          {record.repo_full_name}
        </Text>
        <Text>{proposalStatusLabel(record.status, t)}</Text>
        {permission.status === 'error' ? (
          <View className="gap-2">
            <Text variant="muted">{t('common.somethingWentWrong')}</Text>
            <Button
              variant="outline"
              onPress={() => {
                permission.refetch();
              }}
              disabled={busy || permission.isRetrying}
            >
              <Text>{t('common.retry')}</Text>
            </Button>
          </View>
        ) : null}
        {permission.status === 'loading' ? (
          <Text variant="muted">{t('common.loading')}</Text>
        ) : null}
        {permission.status === 'ready' && !permission.canEdit ? (
          <Text variant="muted">{t('codeReviewer.reviewMemory.readOnlyDescription')}</Text>
        ) : null}
        {canEdit ? (
          <View key={revision} className="gap-4">
            <FormField
              label={t('codeReviewer.reviewMemory.proposalTitle')}
              defaultValue={draft.current.title}
              maxLength={REVIEW_MEMORY_PROPOSAL_LIMITS.titleChars}
              required
              disabled={busy}
              onChangeText={value => {
                changeField('title', value);
              }}
            />
            <FormField
              label={t('codeReviewer.reviewMemory.rationale')}
              defaultValue={draft.current.rationale}
              maxLength={REVIEW_MEMORY_PROPOSAL_LIMITS.rationaleChars}
              required
              multiline
              textAlignVertical="top"
              className="min-h-24"
              disabled={busy}
              onChangeText={value => {
                changeField('rationale', value);
              }}
            />
            <FormField
              label={t('codeReviewer.overview.proposedReviewMdGuidance')}
              defaultValue={draft.current.proposedMarkdown}
              maxLength={REVIEW_MEMORY_PROPOSAL_LIMITS.proposedMarkdownChars}
              required
              multiline
              textAlignVertical="top"
              className="min-h-32 font-mono"
              autoCapitalize="none"
              autoCorrect={false}
              disabled={busy}
              onChangeText={value => {
                changeField('proposedMarkdown', value);
              }}
            />
          </View>
        ) : (
          <View className="gap-4">
            <View className="gap-1.5">
              <Text className="font-medium">{t('codeReviewer.reviewMemory.rationale')}</Text>
              <Text selectable>{record.rationale}</Text>
            </View>
            <View className="gap-1.5">
              <Text className="font-medium">
                {t('codeReviewer.overview.proposedReviewMdGuidance')}
              </Text>
              <Text selectable className="font-mono text-sm">
                {record.proposed_markdown}
              </Text>
            </View>
          </View>
        )}
        {record.change_request_url ? (
          <Button
            variant="outline"
            disabled={busy}
            onPress={() => {
              if (record.change_request_url) {
                void openExternalUrl(record.change_request_url, { label: t('common.pullRequest') });
              }
            }}
          >
            <Text>{t('common.openPullRequest')}</Text>
          </Button>
        ) : null}
        <RefusalStatus message={failureMessage} action={refusalAction} />
        {failure && canEdit ? (
          <Button
            variant="outline"
            disabled={
              busy ||
              (failure.action === 'approve' && dirty) ||
              (failure.action === 'save' && (!dirty || !valid))
            }
            onPress={() => void perform(failure.action)}
          >
            <Text>{t('common.retry')}</Text>
          </Button>
        ) : null}
        {canEdit ? (
          <View className="gap-3">
            <Button
              disabled={busy || !dirty || !valid}
              loading={pending === 'save'}
              onPress={() => void perform('save')}
            >
              <Text>{t('common.save')}</Text>
            </Button>
            {dirty ? <Text variant="muted">{t('codeReviewer.reviewMemory.saveFirst')}</Text> : null}
            <Button
              disabled={busy || dirty}
              loading={pending === 'approve'}
              onPress={() => void perform('approve')}
            >
              <Text>{t('common.openPullRequest')}</Text>
            </Button>
            <Button
              variant="destructive"
              disabled={busy}
              loading={pending === 'reject'}
              onPress={() => {
                dismissal.confirm({
                  title: t('codeReviewer.reviewMemory.dismissProposalTitle'),
                  message: t('codeReviewer.reviewMemory.dismissProposalMessage'),
                  confirmLabel: t('securityAgent.analysis.action.dismiss'),
                  onConfirm: () => {
                    void perform('reject');
                  },
                });
              }}
            >
              <Text>{t('securityAgent.analysis.action.dismiss')}</Text>
            </Button>
          </View>
        ) : null}
      </ScrollView>
      <View style={{ height: insets.bottom }} className="bg-background" />
      {dialog}
      {dismissal.dialog}
    </SessionPageSheet>
  );
}
