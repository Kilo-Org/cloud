import { type SessionCommit } from '@kilocode/cloud-agent-sdk';
import { useTranslation } from 'react-i18next';
import { I18nManager, Pressable, ScrollView, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { SheetHeader } from '@/components/sheet-header';
import { Card } from '@/components/ui/card';
import { Copy } from '@/components/ui/icons';
import { RowGroup } from '@/components/ui/row-group';
import { Section } from '@/components/ui/section';
import { SelectableText } from '@/components/ui/selectable-text';
import { Text } from '@/components/ui/text';
import { useSheetHost } from '@/components/ui/use-sheet-host';
import { ROW_TARGET_CLASS } from '@/lib/a11y/tap-target';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { contentTextDirection, ltrValueTextStyle } from '@/lib/rtl-text';
import { cn } from '@/lib/utils';

import { useMessageDetailsCopyFeedback } from './message-details-copy';
import {
  commitBody,
  commitKey,
  commitPushStatusKey,
  commitSubject,
  formatCommitTimestamp,
} from './session-commit-format';
import { SessionPageSheet } from './session-page-sheet';

type SessionCommitDetailsSheetProps = {
  visible: boolean;
  commit: SessionCommit | null;
  onClose: () => void;
};

/** Native details sheet for one anchored session commit. */
export function SessionCommitDetailsSheet(props: Readonly<SessionCommitDetailsSheetProps>) {
  const { mounted, onDismiss } = useSheetHost(props.visible);
  if (!mounted) {
    return null;
  }
  return <SessionCommitDetailsSheetBody {...props} onDismiss={onDismiss} />;
}

function CopyHashAction({ commitHash }: Readonly<{ commitHash: string }>) {
  const { t } = useTranslation();
  const colors = useThemeColors();
  const copy = useMessageDetailsCopyFeedback();

  return (
    <View className="gap-3">
      <SelectableText
        className="w-full font-mono text-xs text-foreground"
        style={ltrValueTextStyle()}
      >
        {commitHash}
      </SelectableText>
      <View className="flex-row items-center gap-2">
        <Pressable
          onPress={() => {
            copy.handleCopy(commitHash);
          }}
          accessibilityRole="button"
          accessibilityLabel={t('agentChat.commit.copyHash')}
          className={cn(
            ROW_TARGET_CLASS,
            'shrink-0 flex-row items-center justify-center gap-1.5 rounded-md border border-border px-3 active:opacity-70'
          )}
          testID="commit-details-copy-hash"
        >
          <Copy size={16} color={colors.foreground} />
          <Text className="text-sm font-medium text-foreground">
            {t('agentChat.commit.copyHash')}
          </Text>
        </Pressable>
        <View className="min-w-0 flex-1" testID="commit-details-copy-feedback-slot">
          {copy.status === null ? null : (
            <Text
              className={cn(
                'text-sm',
                copy.feedback.status === 'failed' ? 'text-destructive' : 'text-foreground'
              )}
              testID="commit-details-copy-feedback"
            >
              {copy.status}
            </Text>
          )}
        </View>
      </View>
    </View>
  );
}

function CommitMetaRow({
  label,
  value,
  tone = 'default',
}: Readonly<{ label: string; value: string; tone?: 'default' | 'danger' }>) {
  return (
    <View className="gap-1 px-4 py-3">
      <Text className="text-sm text-muted-foreground">{label}</Text>
      <Text className={cn('text-sm', tone === 'danger' ? 'text-destructive' : 'text-foreground')}>
        {value}
      </Text>
    </View>
  );
}

function commitBodyTextStyle(body: string) {
  const direction = contentTextDirection(body);
  if (!I18nManager.isRTL || direction === undefined) {
    return direction;
  }
  return { ...direction, textAlign: 'right' as const };
}

function SessionCommitDetailsSheetBody({
  visible,
  commit,
  onClose,
  onDismiss,
}: Readonly<SessionCommitDetailsSheetProps & { onDismiss: () => void }>) {
  const insets = useSafeAreaInsets();
  const { t, i18n } = useTranslation();
  const subject = commit === null ? '' : commitSubject(commit.commitMessage);
  const body = commit === null ? '' : commitBody(commit.commitMessage);
  const timestamp = commit === null ? '' : formatCommitTimestamp(commit, i18n.language);

  return (
    <SessionPageSheet dismissible visible={visible} onClose={onClose} onDismiss={onDismiss}>
      <SheetHeader
        title={t('agentChat.commit.detailsHeading')}
        onDone={onClose}
        doneLabel={t('common.done')}
        topInset="ios-page-sheet"
      />
      {commit === null ? null : (
        <ScrollView className="flex-1" contentContainerClassName={cn(SCREEN_BODY_CLASS, 'pb-6')}>
          <Card>
            {commit.repository === undefined ? null : (
              <Text variant="caption" numberOfLines={1} ellipsizeMode="middle">
                {commit.repository}
              </Text>
            )}
            <Text className="text-base font-semibold text-foreground">
              {subject || t('agentChat.commit.emptyCommitMessage')}
            </Text>
            {body.length === 0 ? null : (
              <SelectableText
                className="text-sm leading-[1.25rem] text-foreground"
                style={commitBodyTextStyle(body)}
              >
                {body}
              </SelectableText>
            )}
            {commit.commitMessageTruncated === true ? (
              <Text variant="caption">{t('agentChat.commit.messageTruncated')}</Text>
            ) : null}
          </Card>

          <Section label={t('agentChat.commit.commitHashLabel')}>
            <Card>
              <CopyHashAction
                key={`${commitKey(commit)}:${visible ? 'shown' : 'hidden'}`}
                commitHash={commit.commitHash}
              />
            </Card>
          </Section>

          <RowGroup>
            <CommitMetaRow
              label={t('agentChat.commit.commitTimeLabel')}
              value={timestamp || t('common.unknown')}
            />
            <CommitMetaRow
              label={t('agentChat.commit.remotePushLabel')}
              value={t(commitPushStatusKey(commit.pushStatus))}
              tone={commit.pushStatus === 'failed' ? 'danger' : 'default'}
            />
          </RowGroup>
        </ScrollView>
      )}
      <View style={{ height: insets.bottom }} className="bg-background" />
    </SessionPageSheet>
  );
}
