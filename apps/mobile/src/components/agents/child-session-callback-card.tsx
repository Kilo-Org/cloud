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
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { hasRtlScript, ltrValueTextStyle } from '@/lib/rtl-text';
import { cn } from '@/lib/utils';

import { ChatMarkdownText } from './chat-markdown-text';
import {
  type ChildSessionCallbackPayload,
  getChildSessionCallbackFailureMessage,
} from './child-session-callback';
import { type OpenChildSession } from './child-session-section';

type StatusPresentation = {
  labelKey: string;
  Icon: LucideIcon;
  badgeClassName: string;
  textClassName: string;
  colorKey: 'good' | 'destructive' | 'warn';
};

const STATUS_PRESENTATION = {
  completed: {
    labelKey: 'common.completed',
    Icon: CheckCircle2,
    badgeClassName: 'border-good-tile-border bg-good-tile-bg',
    textClassName: 'text-good',
    colorKey: 'good',
  },
  failed: {
    labelKey: 'common.failed',
    Icon: XCircle,
    badgeClassName: 'border-danger-tile-border bg-danger-tile-bg',
    textClassName: 'text-destructive',
    colorKey: 'destructive',
  },
  interrupted: {
    labelKey: 'codeReviewer.status.interrupted',
    Icon: AlertCircle,
    badgeClassName: 'border-warn-tile-border bg-warn-tile-bg',
    textClassName: 'text-warn',
    colorKey: 'warn',
  },
} satisfies Record<ChildSessionCallbackPayload['status'], StatusPresentation>;

type ChildSessionCallbackCardProps = {
  callback: ChildSessionCallbackPayload;
  onOpenChildSession?: OpenChildSession;
};

/**
 * A completed, failed, or interrupted child Cloud Agent callback shown as a
 * native card instead of the raw machine-generated prompt and JSON.
 */
export function ChildSessionCallbackCard({
  callback,
  onOpenChildSession,
}: Readonly<ChildSessionCallbackCardProps>) {
  const { t } = useTranslation();
  const colors = useThemeColors();
  const title = t('agentChat.childSession.subagent');
  const presentation = STATUS_PRESENTATION[callback.status];
  const StatusIcon = presentation.Icon;
  const sessionId = callback.kiloSessionId ?? callback.cloudAgentSessionId;
  const linkSessionId = callback.kiloSessionId;
  const openChildSession =
    linkSessionId !== undefined && onOpenChildSession !== undefined
      ? () => {
          onOpenChildSession(linkSessionId as KiloSessionId, title);
        }
      : undefined;
  const canOpen = openChildSession !== undefined;
  const failureMessage = getChildSessionCallbackFailureMessage(callback);

  const header = (
    <View className="min-w-0 flex-row items-center gap-2">
      <Bot size={16} color={colors.mutedForeground} />
      <Text className="min-w-0 flex-1 text-sm font-medium">{title}</Text>
      <View
        className={cn(
          'shrink-0 flex-row items-center gap-1 rounded-full border px-2 py-0.5',
          presentation.badgeClassName
        )}
      >
        <StatusIcon size={12} color={colors[presentation.colorKey]} />
        <Text variant="caption" className={presentation.textClassName}>
          {t(presentation.labelKey)}
        </Text>
      </View>
    </View>
  );

  const sessionRow = (
    <View className="min-w-0 flex-row flex-wrap items-center gap-x-2 gap-y-1">
      <Text
        variant="mono"
        className="min-w-0 shrink text-foreground"
        direction="auto"
        numberOfLines={1}
        ellipsizeMode="middle"
      >
        {sessionId}
      </Text>
      {callback.branch ? (
        <View className="min-w-0 shrink flex-row items-center gap-1">
          <GitBranch size={12} color={colors.mutedForeground} />
          <Text
            variant="caption"
            className="min-w-0 shrink"
            direction="auto"
            numberOfLines={1}
            ellipsizeMode="middle"
          >
            {callback.branch}
          </Text>
        </View>
      ) : null}
      {canOpen ? <RowChevron /> : null}
    </View>
  );

  const topRows = (
    <>
      {header}
      {sessionRow}
    </>
  );

  return (
    <Card className="w-full">
      {canOpen ? (
        <Pressable
          className={cn(ROW_TARGET_CLASS, 'justify-center gap-2 active:opacity-70')}
          onPress={openChildSession}
          accessibilityRole="button"
          accessibilityLabel={sessionId}
          accessibilityHint={t('agentChat.childSession.openHint')}
          accessibilityState={{ disabled: false }}
        >
          {topRows}
        </Pressable>
      ) : (
        <View className={cn(ROW_TARGET_CLASS, 'justify-center gap-2')}>{topRows}</View>
      )}

      {failureMessage ? (
        <Text
          className="text-sm text-destructive"
          style={hasRtlScript(failureMessage) ? undefined : ltrValueTextStyle()}
        >
          {failureMessage}
        </Text>
      ) : null}

      {callback.result ? (
        <ChatMarkdownText value={callback.result} alignment="interface" selectable={false} />
      ) : null}

      {callback.resultTruncated ? <Text variant="caption">{t('common.truncated')}</Text> : null}
    </Card>
  );
}
