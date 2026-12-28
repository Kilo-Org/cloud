import { type SessionCommit } from '@kilocode/cloud-agent-sdk';
import { Pressable, ScrollView, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { SheetHeader } from '@/components/sheet-header';
import { KvRow } from '@/components/ui/kv-row';
import { RowGroup } from '@/components/ui/row-group';
import { Text } from '@/components/ui/text';
import { useSheetHost } from '@/components/ui/use-sheet-host';
import { formatDate, formatDeviceClock } from '@/lib/format';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { cn, parseTimestamp } from '@/lib/utils';

import { useMessageDetailsCopyFeedback } from './message-details-copy';
import { SessionPageSheet } from './session-page-sheet';
import { isCommitNotPushed, parseCommitMessage } from './session-commits';

type CommitDetailsSheetProps = {
  visible: boolean;
  commit: SessionCommit | null;
  onClose: () => void;
};

export function CommitDetailsSheet(props: Readonly<CommitDetailsSheetProps>) {
  const { mounted, onDismiss } = useSheetHost(props.visible);
  if (!mounted) {
    return null;
  }
  return <CommitDetailsSheetBody {...props} onDismiss={onDismiss} />;
}

function CopyHashAction({ commitHash }: Readonly<{ commitHash: string }>) {
  const { t } = useTranslation();
  const copy = useMessageDetailsCopyFeedback();

  return (
    <View className="gap-2">
      <Pressable
        onPress={() => {
          copy.handleCopy(commitHash);
        }}
        accessibilityRole="button"
        accessibilityLabel={t('agentChat.commitDetails.copyHash')}
        className="rounded-md border border-border px-4 py-3 active:opacity-70"
        testID="commit-details-copy-hash"
      >
        <Text className="text-center text-base font-medium text-foreground">
          {t('agentChat.commitDetails.copyHash')}
        </Text>
      </Pressable>
      {copy.status !== null ? (
        <Text
          className={cn(
            'text-center text-sm',
            copy.feedback.status === 'failed' ? 'text-destructive' : 'text-foreground'
          )}
          testID="commit-details-copy-feedback"
        >
          {copy.status}
        </Text>
      ) : null}
    </View>
  );
}

function CommitDetailsSheetBody({
  visible,
  commit,
  onClose,
  onDismiss,
}: Readonly<CommitDetailsSheetProps & { onDismiss: () => void }>) {
  const insets = useSafeAreaInsets();
  const { t } = useTranslation();

  return (
    <SessionPageSheet dismissible visible={visible} onDismiss={onDismiss} onClose={onClose}>
      <SheetHeader
        title={t('agentChat.commitDetails.title')}
        onDone={onClose}
        doneLabel={t('common.done')}
        topInset="ios-page-sheet"
      />

      {commit !== null ? (
        <ScrollView className="flex-1" contentContainerClassName={cn(SCREEN_BODY_CLASS, 'pb-6')}>
          <CommitDetailsContent commit={commit} />
        </ScrollView>
      ) : null}

      <View style={{ height: insets.bottom }} className="bg-background" />
    </SessionPageSheet>
  );
}

function CommitDetailsContent({ commit }: Readonly<{ commit: SessionCommit }>) {
  const { t, i18n } = useTranslation();
  const locale = i18n.language;
  const { subject, body } = parseCommitMessage(commit.commitMessage);
  const paragraphs = body.length > 0 ? body.split('\n\n') : [];
  const notPushed = isCommitNotPushed(commit);
  const date = parseTimestamp(commit.committedAt);
  const dateTimeLabel = Number.isFinite(date.getTime())
    ? `${formatDate(date, locale, { month: 'short', day: 'numeric' })}, ${formatDeviceClock(date, locale, { hour: 'numeric', minute: '2-digit' })}`
    : null;

  return (
    <>
      <View className="gap-2">
        <Text className="text-base font-medium text-foreground" testID="commit-details-subject">
          {subject.length > 0 ? subject : t('agentChat.commitDetails.emptyMessage')}
        </Text>
        {paragraphs.map(paragraph => (
          <Text
            key={paragraph}
            className="text-sm text-muted-foreground"
            testID="commit-details-body"
          >
            {paragraph}
          </Text>
        ))}
        {commit.commitMessageTruncated === true ? (
          <Text variant="caption" testID="commit-details-truncated">
            {t('agentChat.commitDetails.messageTruncated')}
          </Text>
        ) : null}
      </View>

      <RowGroup>
        {commit.repository !== undefined && commit.repository.length > 0 ? (
          <KvRow label={t('common.repository')} value={commit.repository} valueFace="text" />
        ) : null}
        <KvRow
          label={t('agentChat.commitDetails.commitHash')}
          value={commit.commitHash}
          valueFace="mono"
          selectable
        />
        {dateTimeLabel !== null ? (
          <KvRow label={t('agentChat.session.committed')} value={dateTimeLabel} valueFace="text" />
        ) : null}
        {notPushed ? (
          <KvRow
            label={t('agentChat.commitDetails.pushStatus')}
            value={t('agentChat.commitDetails.notPushed')}
            valueFace="text"
            valueTone="warn"
          />
        ) : null}
      </RowGroup>

      <CopyHashAction commitHash={commit.commitHash} />
    </>
  );
}
