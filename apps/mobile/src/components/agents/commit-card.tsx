import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Pressable, ScrollView, View } from 'react-native';
import { type SessionCommit } from '@kilocode/cloud-agent-sdk';

import { SheetHeader } from '@/components/sheet-header';
import { Card } from '@/components/ui/card';
import { Copy, GitCommit } from '@/components/ui/icons';
import { RowChevron } from '@/components/ui/row-chevron';
import { Sheet } from '@/components/ui/sheet';
import { Text } from '@/components/ui/text';
import { ROW_TARGET_CLASS } from '@/lib/a11y/tap-target';
import { isolateLtrBidiText } from '@/lib/bidi';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { dateTimeFormat } from '@/lib/intl-cache';
import { hasRtlScript, ltrValueTextStyle } from '@/lib/rtl-text';
import { cn, parseTimestamp } from '@/lib/utils';

import { performCopy } from './use-message-copy';

function splitCommitMessage(message: string) {
  const [subject = '', ...bodyLines] = message.replaceAll('\r\n', '\n').split('\n');
  const paragraphs = bodyLines
    .join('\n')
    .replace(/^\n+/, '')
    .split(/\n{2,}/)
    .map(paragraph => paragraph.split('\n').filter(Boolean).join(' '))
    .filter(Boolean);
  return { subject, paragraphs };
}

function pushStatusKey(commit: SessionCommit): string {
  if (commit.pushStatus === 'failed' || commit.pushStatus === 'not_attempted') {
    return 'agentChat.commitCard.notPushed';
  }
  if (commit.pushStatus === 'pushed') {
    return 'agentChat.commitCard.pushed';
  }
  return 'agentChat.commitCard.pushUnknown';
}

export function CommitCard({ commit }: Readonly<{ commit: SessionCommit }>) {
  const { t, i18n } = useTranslation();
  const colors = useThemeColors();
  const [open, setOpen] = useState(false);
  const shortHash = commit.commitHash.slice(0, 7);
  const { subject, paragraphs } = splitCommitMessage(commit.commitMessage);
  const subjectText = subject || t('agentChat.commitCard.emptySubject');
  const detailSubjectText = subject || t('agentChat.commitCard.emptyMessage');
  const committedAt = parseTimestamp(commit.committedAt);
  const timeLabel = Number.isFinite(committedAt.getTime())
    ? dateTimeFormat(i18n.language, {
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
      }).format(committedAt)
    : undefined;
  const close = () => {
    setOpen(false);
  };
  return (
    <>
      <Card padding="none" className="w-full">
        <Pressable
          className={cn(ROW_TARGET_CLASS, 'gap-1 p-4 active:opacity-70')}
          onPress={() => {
            setOpen(true);
          }}
          accessibilityRole="button"
          accessibilityLabel={t('agentChat.commitCard.openAccessibility', { hash: shortHash })}
        >
          <View className="flex-row items-center gap-2">
            <GitCommit size={16} color={colors.mutedForeground} />
            {commit.repository ? (
              <Text
                variant="caption"
                className="min-w-0 flex-1"
                numberOfLines={1}
                style={ltrValueTextStyle()}
                selectable={false}
              >
                {isolateLtrBidiText(commit.repository)}
              </Text>
            ) : (
              <View className="min-w-0 flex-1" />
            )}
            <RowChevron />
          </View>
          <Text
            className="text-sm"
            numberOfLines={2}
            style={hasRtlScript(subjectText) ? undefined : ltrValueTextStyle()}
          >
            {subjectText}
          </Text>
          <View className="flex-row flex-wrap items-center gap-2">
            <Text
              variant="mono"
              className="text-xs text-muted-foreground"
              style={ltrValueTextStyle()}
              selectable={false}
            >
              {isolateLtrBidiText(shortHash)}
            </Text>
            {timeLabel ? <Text variant="caption">{timeLabel}</Text> : null}
          </View>
        </Pressable>
      </Card>
      <Sheet visible={open} onClose={close}>
        <SheetHeader
          variant="close"
          title={t('agentChat.commitCard.detailsTitle', { hash: shortHash })}
          onDone={close}
          topInset="never"
          underHandle
          surfaceClassName="bg-card"
        />
        <View className="px-4 pb-6 pt-3">
          <ScrollView className="max-h-96">
            <View className="gap-2">
              {commit.repository ? (
                <Text variant="caption" style={ltrValueTextStyle()} selectable={false}>
                  {isolateLtrBidiText(commit.repository)}
                </Text>
              ) : null}
              <Text
                className="text-sm font-medium"
                style={hasRtlScript(detailSubjectText) ? undefined : ltrValueTextStyle()}
              >
                {detailSubjectText}
              </Text>
              {paragraphs.map((paragraph, index) => (
                <Text
                  key={index}
                  variant="muted"
                  className="text-sm"
                  style={hasRtlScript(paragraph) ? undefined : ltrValueTextStyle()}
                >
                  {paragraph}
                </Text>
              ))}
              {commit.commitMessageTruncated ? (
                <Text variant="caption">{t('agentChat.commitCard.messageTruncated')}</Text>
              ) : null}
              <View className="gap-1">
                <Text
                  variant="mono"
                  className="text-xs"
                  style={ltrValueTextStyle()}
                  selectable={false}
                >
                  {isolateLtrBidiText(commit.commitHash)}
                </Text>
                <View className="flex-row flex-wrap items-center gap-2">
                  {timeLabel ? <Text variant="caption">{timeLabel}</Text> : null}
                  <Text variant="caption">{t(pushStatusKey(commit))}</Text>
                </View>
              </View>
              <View className="flex-row flex-wrap gap-2">
                <Pressable
                  className="min-h-13 flex-row items-center gap-1.5 rounded-md border border-border px-3 active:opacity-70"
                  onPress={() => {
                    void performCopy(commit.commitHash);
                  }}
                  accessibilityRole="button"
                  accessibilityLabel={t('agentChat.commitCard.copyHash')}
                >
                  <Copy size={14} color={colors.mutedForeground} />
                  <Text className="text-sm">{t('agentChat.commitCard.copyHash')}</Text>
                </Pressable>
                <Pressable
                  className="min-h-13 flex-row items-center gap-1.5 rounded-md border border-border px-3 active:opacity-70"
                  onPress={() => {
                    void performCopy(commit.commitMessage);
                  }}
                  accessibilityRole="button"
                  accessibilityLabel={t('agentChat.messageDetails.copyMessage')}
                >
                  <Copy size={14} color={colors.mutedForeground} />
                  <Text className="text-sm">{t('agentChat.messageDetails.copyMessage')}</Text>
                </Pressable>
              </View>
            </View>
          </ScrollView>
        </View>
      </Sheet>
    </>
  );
}
