import { type KiloSessionId } from '@kilocode/cloud-agent-sdk';
import { useTranslation } from 'react-i18next';
import { Pressable, View } from 'react-native';

import { Card } from '@/components/ui/card';
import {
  AlertCircle,
  Bot,
  CheckCircle2,
  GitBranch,
  type LucideIcon,
  XCircle,
} from '@/components/ui/icons';
import { RowChevron } from '@/components/ui/row-chevron';
import { Text } from '@/components/ui/text';
import { ROW_TARGET_CLASS } from '@/lib/a11y/tap-target';
import { type ThemeColors, useThemeColors } from '@/lib/hooks/use-theme-colors';
import { contentTextDirection, LTR_TEXT_DIRECTION } from '@/lib/rtl-text';
import { cn } from '@/lib/utils';

import {
  type ChildSessionCallback,
  type ChildSessionCallbackStatus,
  firstNonWhitespaceText,
} from './child-session-callback';
import { type OpenChildSession } from './child-session-section';
import { TextPartRenderer } from './text-part-renderer';

type StatusPresentation = Readonly<{
  labelKey: string;
  Icon: LucideIcon;
  iconColor: keyof ThemeColors;
  tileClass: string;
  textClass: string;
}>;

const STATUS_PRESENTATION = {
  completed: {
    labelKey: 'common.completed',
    Icon: CheckCircle2,
    iconColor: 'good',
    tileClass: 'border-good-tile-border bg-good-tile-bg',
    textClass: 'text-good',
  },
  failed: {
    labelKey: 'common.failed',
    Icon: XCircle,
    iconColor: 'destructive',
    tileClass: 'border-danger-tile-border bg-danger-tile-bg',
    textClass: 'text-destructive',
  },
  interrupted: {
    labelKey: 'codeReviewer.reviewDetail.status.interrupted',
    Icon: AlertCircle,
    iconColor: 'warn',
    tileClass: 'border-warn-tile-border bg-warn-tile-bg',
    textClass: 'text-warn',
  },
} satisfies Record<ChildSessionCallbackStatus, StatusPresentation>;

type ChildSessionCallbackCardProps = {
  callback: ChildSessionCallback;
  onOpenChildSession?: OpenChildSession;
};

// A branch name is a technical identifier written left to right; its icon sits
// on the reading-leading side in every interface and is never mirrored.
const BRANCH_ROW_STYLE = { direction: 'ltr' } as const;

/**
 * Structured transcript card for a completed, failed, or interrupted subagent
 * run. A card links to the child session sheet only when both a Kilo session id
 * and the host's open handler exist; cloud-agent-only callbacks stay static.
 */
export function ChildSessionCallbackCard({
  callback,
  onOpenChildSession,
}: Readonly<ChildSessionCallbackCardProps>) {
  const { t } = useTranslation();
  const colors = useThemeColors();
  const presentation = STATUS_PRESENTATION[callback.status];
  const StatusIcon = presentation.Icon;
  const failureMessage = firstNonWhitespaceText(callback.errorMessage, callback.failure?.message);
  const resultText = firstNonWhitespaceText(callback.result);
  const hasResult = resultText !== undefined;
  const sessionId = callback.kiloSessionId ?? callback.cloudAgentSessionId;
  const kiloSessionId = callback.kiloSessionId;
  const openChildSession = onOpenChildSession;
  const openChild =
    kiloSessionId !== undefined && openChildSession !== undefined
      ? () => {
          openChildSession(kiloSessionId as KiloSessionId, t('agentChat.childSession.subagent'));
        }
      : undefined;
  const hasBody = failureMessage !== undefined || hasResult || callback.resultTruncated === true;
  // The result is a report of its own: an English result keeps its prose and
  // its list markers on the same left edge inside a right-to-left interface,
  // while right-to-left copy keeps the interface start edge.
  const resultDocumentDirection =
    resultText !== undefined && contentTextDirection(resultText)?.direction === 'ltr'
      ? ('ltr' as const)
      : undefined;

  const content = (
    <>
      <View className="flex-row items-center gap-2">
        <Bot size={16} color={colors.mutedForeground} />
        <Text className="min-w-0 flex-1 text-sm" numberOfLines={1}>
          {t('agentChat.childSession.subagent')}
        </Text>
        <View
          className={cn(
            'shrink-0 flex-row items-center gap-1 rounded-full border px-2 py-0.5',
            presentation.tileClass
          )}
        >
          <StatusIcon size={12} color={colors[presentation.iconColor]} />
          <Text className={cn('text-xs', presentation.textClass)}>{t(presentation.labelKey)}</Text>
        </View>
        {openChild ? <RowChevron /> : null}
      </View>
      <View className="flex-row items-center gap-2">
        <Text
          variant="mono"
          className="min-w-0 flex-1 text-xs text-muted-foreground"
          numberOfLines={1}
          ellipsizeMode="middle"
        >
          {sessionId}
        </Text>
        {callback.branch ? (
          <View className="min-w-0 flex-row items-center gap-1" style={BRANCH_ROW_STYLE}>
            <GitBranch size={12} color={colors.mutedForeground} />
            <Text
              variant="caption"
              className="min-w-0 shrink"
              numberOfLines={1}
              style={LTR_TEXT_DIRECTION}
            >
              {callback.branch}
            </Text>
          </View>
        ) : null}
      </View>
      {hasBody ? (
        <View className="gap-2 border-t-[0.5px] border-hair-soft pt-2">
          {failureMessage ? (
            <Text className="text-sm text-destructive" direction="auto" selectable={false}>
              {failureMessage}
            </Text>
          ) : null}
          {resultText !== undefined ? (
            <TextPartRenderer text={resultText} documentDirection={resultDocumentDirection} />
          ) : null}
          {callback.resultTruncated === true ? (
            <Text variant="caption">{t('agentChat.childSessionCallback.resultTruncated')}</Text>
          ) : null}
        </View>
      ) : null}
    </>
  );

  return (
    <Card padding="none" className="w-full">
      {openChild ? (
        <Pressable
          className={cn(ROW_TARGET_CLASS, 'gap-2 p-4 active:opacity-70')}
          onPress={openChild}
          accessibilityRole="button"
          accessibilityHint={t('agentChat.childSession.openHint')}
        >
          {content}
        </Pressable>
      ) : (
        <View className="gap-2 p-4">{content}</View>
      )}
    </Card>
  );
}
