import { type SessionCommit } from '@kilocode/cloud-agent-sdk';
import { useTranslation } from 'react-i18next';
import { useState } from 'react';
import { Pressable, ScrollView, View } from 'react-native';

import { SheetHeader } from '@/components/sheet-header';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { GitCommit } from '@/components/ui/icons';
import { RowChevron } from '@/components/ui/row-chevron';
import { Sheet } from '@/components/ui/sheet';
import { Text } from '@/components/ui/text';
import { ROW_TARGET_CLASS } from '@/lib/a11y/tap-target';
import { formatDate } from '@/lib/format';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { cn, parseTimestamp } from '@/lib/utils';

import { parseCommitMessage } from './session-commits';
import { Row } from './session-detail-rows';
import { performCopy } from './use-message-copy';

const PUSH_STATUS_KEYS = {
  pushed: 'agentChat.transcriptCards.commitPushed',
  failed: 'agentChat.transcriptCards.commitPushFailed',
  not_attempted: 'agentChat.transcriptCards.commitNotPushed',
  unknown: 'agentChat.transcriptCards.commitPushUnknown',
} satisfies Record<SessionCommit['pushStatus'], string>;

const PUSH_STATUS_TEXT_CLASSES = {
  pushed: 'text-good',
  failed: 'text-destructive',
  not_attempted: 'text-muted-foreground',
  unknown: 'text-muted-foreground',
} satisfies Record<SessionCommit['pushStatus'], string>;

/**
 * Compact transcript card for a Cloud Agent auto-commit outcome, with a detail
 * sheet that exposes the full message, hash, timestamp, push state and copy
 * actions.
 */
export function CommitCard({ commit }: Readonly<{ commit: SessionCommit }>) {
  const { t, i18n } = useTranslation();
  const colors = useThemeColors();
  const [open, setOpen] = useState(false);
  const shortHash = commit.commitHash.slice(0, 7);
  const { subject, body } = parseCommitMessage(commit.commitMessage);
  const subjectLabel = subject || t('agentChat.transcriptCards.commitEmptySubject');
  const messageLabel = subject || t('agentChat.transcriptCards.commitEmptyMessage');
  const committedAt = parseTimestamp(commit.committedAt);
  const hasValidTime = !Number.isNaN(committedAt.getTime());
  const timestampLabel = hasValidTime
    ? formatDate(committedAt, i18n.language, {
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
      })
    : null;

  return (
    <>
      <Card padding="none" className="w-full">
        <Pressable
          onPress={() => {
            setOpen(true);
          }}
          accessibilityRole="button"
          accessibilityLabel={t('agentChat.transcriptCards.commitCardAccessibility', { shortHash })}
          className={cn(
            ROW_TARGET_CLASS,
            'flex-row items-center gap-2 px-4 py-3 active:opacity-70'
          )}
        >
          <GitCommit size={16} color={colors.mutedForeground} />
          <View className="min-w-0 flex-1 flex-row items-center gap-1.5">
            {commit.repository ? (
              <Text
                variant="muted"
                className="min-w-0 shrink text-xs"
                numberOfLines={1}
                ellipsizeMode="tail"
              >
                {commit.repository}
              </Text>
            ) : null}
            <Text variant="mono" className="shrink-0 text-xs text-foreground">
              {shortHash}
            </Text>
            <Text
              className="min-w-0 flex-1 text-sm text-foreground"
              numberOfLines={1}
              ellipsizeMode="tail"
            >
              {subjectLabel}
            </Text>
          </View>
          <RowChevron />
        </Pressable>
      </Card>
      <Sheet
        visible={open}
        onClose={() => {
          setOpen(false);
        }}
      >
        <SheetHeader
          title={t('agentChat.transcriptCards.commitDetailsTitle')}
          onDone={() => {
            setOpen(false);
          }}
          variant="close"
          topInset="never"
          underHandle
          surfaceClassName="bg-card"
        />
        <View className="px-4 pb-6 pt-3">
          <ScrollView className="max-h-96">
            <View className="gap-4">
              <Card>
                {commit.repository ? (
                  <Row label={t('common.repository')}>
                    <Text className="text-base text-foreground">{commit.repository}</Text>
                  </Row>
                ) : null}
                <Row label={t('agentChat.transcriptCards.commitHash')}>
                  <Text variant="mono" className="text-sm text-foreground">
                    {commit.commitHash}
                  </Text>
                </Row>
                <Row label={t('common.message')}>
                  <Text className="text-base font-medium text-foreground">{messageLabel}</Text>
                  {body ? (
                    <Text variant="muted" className="text-sm">
                      {body}
                    </Text>
                  ) : null}
                  {commit.commitMessageTruncated ? (
                    <Text variant="caption">
                      {t('agentChat.transcriptCards.commitMessageTruncated')}
                    </Text>
                  ) : null}
                </Row>
                {timestampLabel ? (
                  <Row label={t('agentChat.transcriptCards.commitCommittedAt')}>
                    <Text className="text-base text-foreground tabular-nums">{timestampLabel}</Text>
                  </Row>
                ) : null}
                <Row label={t('agentChat.transcriptCards.commitPushStatus')}>
                  <Text
                    className={cn(
                      'text-base font-medium',
                      PUSH_STATUS_TEXT_CLASSES[commit.pushStatus]
                    )}
                  >
                    {t(PUSH_STATUS_KEYS[commit.pushStatus])}
                  </Text>
                </Row>
              </Card>
              <View className="flex-row gap-2">
                <Button
                  variant="outline"
                  className="flex-1"
                  onPress={() => {
                    void performCopy(commit.commitHash);
                  }}
                >
                  <Text>{t('agentChat.transcriptCards.copyCommitHash')}</Text>
                </Button>
                <Button
                  variant="outline"
                  className="flex-1"
                  onPress={() => {
                    void performCopy(commit.commitMessage);
                  }}
                >
                  <Text>{t('agentChat.messageDetails.copyMessage')}</Text>
                </Button>
              </View>
            </View>
          </ScrollView>
        </View>
      </Sheet>
    </>
  );
}
