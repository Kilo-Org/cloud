import { type SessionCommit } from '@kilocode/cloud-agent-sdk';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Pressable, ScrollView, useColorScheme, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { SheetHeader } from '@/components/sheet-header';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { GitCommit } from '@/components/ui/icons';
import { RowChevron } from '@/components/ui/row-chevron';
import { Text } from '@/components/ui/text';
import { useSheetHost } from '@/components/ui/use-sheet-host';
import { ROW_TARGET_CLASS } from '@/lib/a11y/tap-target';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { cn } from '@/lib/utils';

import { SessionPageSheet } from './session-page-sheet';
import { performCopy } from './use-message-copy';

const PUSH_STATUS_KEYS = {
  pushed: 'agentChat.transcriptCards.commit.pushPushed',
  failed: 'agentChat.transcriptCards.commit.pushNotPushed',
  not_attempted: 'agentChat.transcriptCards.commit.pushNotPushed',
  unknown: 'agentChat.transcriptCards.commit.pushUnknown',
} satisfies Record<SessionCommit['pushStatus'], string>;

const PUSH_STATUS_CLASSES = {
  pushed: 'text-good',
  failed: 'text-destructive',
  not_attempted: 'text-muted-foreground',
  unknown: 'text-muted-foreground',
} satisfies Record<SessionCommit['pushStatus'], string>;

function splitCommitMessage(commitMessage: string) {
  const [subject = '', ...bodyLines] = commitMessage.replaceAll('\r\n', '\n').split('\n');
  const body = bodyLines
    .join('\n')
    .replace(/^\n+/, '')
    .split(/\n{2,}/)
    .map(paragraph => paragraph.split('\n').filter(Boolean).join(' '))
    .filter(Boolean)
    .join('\n\n');
  return { subject, body };
}

function shortCommitHash(commit: SessionCommit): string {
  return commit.commitHash.slice(0, 7);
}

/**
 * Compact transcript row for a Cloud Agent auto-commit outcome. The row opens
 * a read-only sheet with the repository, full hash, subject, body, truncation
 * notice, push status, and copy actions.
 */
export function CommitCard({ commit }: Readonly<{ commit: SessionCommit }>) {
  const { t } = useTranslation();
  const colors = useThemeColors();
  const chevronColor = useColorScheme() === 'dark' ? colors.ink2 : colors.mutedForeground;
  const [open, setOpen] = useState(false);
  const { mounted, onDismiss } = useSheetHost(open);
  const shortHash = shortCommitHash(commit);
  const { subject } = splitCommitMessage(commit.commitMessage);
  const subjectLabel = subject || t('agentChat.transcriptCards.commit.emptySubject');

  return (
    <>
      <Card padding="none" className="w-full">
        <Pressable
          className={cn(ROW_TARGET_CLASS, 'gap-2 p-4 active:opacity-70')}
          onPress={() => {
            setOpen(true);
          }}
          accessibilityRole="button"
          accessibilityLabel={t('agentChat.transcriptCards.commit.cardAccessibility', {
            hash: shortHash,
          })}
        >
          <View className="flex-row items-center gap-2">
            <View className="min-w-0 flex-1 flex-row items-center gap-2">
              <GitCommit size={16} color={colors.mutedForeground} />
              {commit.repository ? (
                <Text
                  variant="caption"
                  direction="auto"
                  className="min-w-0 shrink"
                  numberOfLines={1}
                  ellipsizeMode="middle"
                >
                  {commit.repository}
                </Text>
              ) : null}
            </View>
            <RowChevron color={chevronColor} />
          </View>
          <View className="flex-row items-center gap-2">
            <Text
              variant="mono"
              direction="auto"
              className="shrink-0 text-xs text-muted-foreground"
            >
              {shortHash}
            </Text>
            <Text className="min-w-0 flex-1 text-sm font-medium" numberOfLines={2}>
              {subjectLabel}
            </Text>
          </View>
        </Pressable>
      </Card>
      {mounted ? (
        <CommitDetailsSheet
          visible={open}
          commit={commit}
          onClose={() => {
            setOpen(false);
          }}
          onDismiss={onDismiss}
        />
      ) : null}
    </>
  );
}

function CommitDetailsSheet({
  visible,
  commit,
  onClose,
  onDismiss,
}: Readonly<{
  visible: boolean;
  commit: SessionCommit;
  onClose: () => void;
  onDismiss: () => void;
}>) {
  const insets = useSafeAreaInsets();
  const { t } = useTranslation();
  const { subject, body } = splitCommitMessage(commit.commitMessage);
  const subjectLabel = subject || t('agentChat.transcriptCards.commit.emptyMessage');
  const pushLabel = t(PUSH_STATUS_KEYS[commit.pushStatus]);
  const pushClass = PUSH_STATUS_CLASSES[commit.pushStatus];
  const hasMessage = commit.commitMessage.length > 0;

  return (
    <SessionPageSheet visible={visible} onClose={onClose} onDismiss={onDismiss} dismissible>
      <SheetHeader
        title={t('agentChat.transcriptCards.commit.sheetTitle', {
          hash: shortCommitHash(commit),
        })}
        onDone={onClose}
        doneLabel={t('common.done')}
        topInset="ios-page-sheet"
      />
      <ScrollView className="flex-1" contentContainerClassName={cn(SCREEN_BODY_CLASS, 'pb-6')}>
        <Card>
          {commit.repository ? (
            <View className="gap-1">
              <Text variant="caption">{t('common.repository')}</Text>
              <Text direction="auto" className="text-sm font-medium">
                {commit.repository}
              </Text>
            </View>
          ) : null}
          <View className="gap-1">
            <Text variant="caption">{t('agentChat.transcriptCards.commit.hashLabel')}</Text>
            <Text variant="mono" direction="auto" className="text-xs text-muted-foreground">
              {commit.commitHash}
            </Text>
          </View>
          <View className="gap-1">
            <Text variant="caption">{t('agentChat.transcriptCards.commit.subjectLabel')}</Text>
            <Text direction="auto" className="text-sm font-medium">
              {subjectLabel}
            </Text>
          </View>
          {body ? (
            <View className="gap-1">
              <Text variant="caption">{t('common.message')}</Text>
              <Text direction="auto" className="text-sm">
                {body}
              </Text>
            </View>
          ) : null}
          {commit.commitMessageTruncated ? (
            <Text variant="caption">{t('agentChat.transcriptCards.commit.messageTruncated')}</Text>
          ) : null}
          <View className="gap-1">
            <Text variant="caption">{t('agentChat.transcriptCards.commit.pushStatusLabel')}</Text>
            <Text className={cn('text-sm font-medium', pushClass)}>{pushLabel}</Text>
          </View>
        </Card>
        <View className="gap-3">
          <Button
            variant="outline"
            size="action"
            onPress={() => {
              void performCopy(commit.commitHash);
            }}
            accessibilityLabel={t('agentChat.transcriptCards.commit.copyHash')}
          >
            <Text>{t('agentChat.transcriptCards.commit.copyHash')}</Text>
          </Button>
          <Button
            variant="outline"
            size="action"
            disabled={!hasMessage}
            onPress={() => {
              if (hasMessage) {
                void performCopy(commit.commitMessage);
              }
            }}
            accessibilityLabel={t('agentChat.messageDetails.copyMessage')}
          >
            <Text>{t('agentChat.messageDetails.copyMessage')}</Text>
          </Button>
        </View>
      </ScrollView>
      <View style={{ height: insets.bottom }} className="bg-background" />
    </SessionPageSheet>
  );
}
