/* eslint-disable max-lines -- the indicator, its sheet states, and its rows share one background-activity contract. */
import { useAtomValue } from 'jotai';
import { type ReactNode, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Pressable, ScrollView, View } from 'react-native';
import Animated, { FadeIn, FadeOut, LinearTransition } from 'react-native-reanimated';
import { type KiloSessionId } from '@kilocode/cloud-agent-sdk';
import {
  type BackgroundActivityItem,
  type BackgroundActivityState,
  selectBackgroundActivity,
} from '@kilocode/cloud-agent-sdk/background-activity';

import { EmptyState, StateAction } from '@/components/empty-state';
import { SheetHeader } from '@/components/sheet-header';
import {
  AlertCircle,
  Bot,
  ChevronDown,
  RefreshCw,
  Terminal,
  Workflow,
} from '@/components/ui/icons';
import { RowFrame } from '@/components/ui/row-frame';
import { RowGroup } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { Section } from '@/components/ui/section';
import { Sheet } from '@/components/ui/sheet';
import { Text } from '@/components/ui/text';
import { useSessionManager } from '@/components/agents/session-provider';
import { selectReducedMotionEntrance, useMotionPolicy } from '@/lib/a11y/motion';
import { TOUCH_TARGET_CLASS } from '@/lib/a11y/tap-target';
import { useIsLargeFontScale } from '@/lib/font-scale/system-font-scale-context';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { useDetailScreenBottomPadding, useSideInsetStyle } from '@/lib/screen-insets';
import { cn } from '@/lib/utils';

const ELAPSED_TICK_MS = 10_000;

type BackgroundActivityCounts = Readonly<{
  agents: number;
  shells: number;
  waiting: number;
}>;

export function summarizeBackgroundActivity(
  items: readonly BackgroundActivityItem[]
): BackgroundActivityCounts {
  let agents = 0;
  let shells = 0;
  let waiting = 0;
  for (const item of items) {
    if (item.waiting) {
      waiting += 1;
    } else if (item.kind === 'subagent') {
      agents += 1;
    } else {
      shells += 1;
    }
  }
  return { agents, shells, waiting };
}

export function isBackgroundActivityVisible(
  state: BackgroundActivityState,
  items: readonly BackgroundActivityItem[]
): boolean {
  if (state.status === 'inactive') {
    return false;
  }
  if (state.status === 'current' && items.length === 0) {
    return false;
  }
  return true;
}

export function formatBackgroundElapsed(started: number, now: number): string {
  const seconds = Math.max(0, Math.floor((now - started) / 1000));
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m`;
}

function useElapsedNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) {
      return undefined;
    }
    setNow(Date.now());
    const timer = setInterval(() => {
      setNow(Date.now());
    }, ELAPSED_TICK_MS);
    return () => {
      clearInterval(timer);
    };
  }, [active]);
  return now;
}

function ActivityRow({
  item,
  now,
  onOpenChildSession,
}: Readonly<{
  item: BackgroundActivityItem;
  now: number;
  onOpenChildSession: (childSessionId: KiloSessionId, childTitle: string) => void;
}>) {
  const { t } = useTranslation();
  const titleLines = useIsLargeFontScale() ? 2 : 1;
  const shellCommand = item.kind === 'shell' ? item.command.trim() : undefined;
  const shellTitle = item.kind === 'shell' ? item.title?.trim() : undefined;
  const distinctShellTitle =
    shellTitle !== undefined && shellTitle.length > 0 && shellTitle !== shellCommand
      ? shellTitle
      : undefined;
  const label =
    item.kind === 'shell'
      ? (distinctShellTitle ?? shellCommand ?? item.command)
      : item.description || item.agent;
  const status = item.waiting ? t('glanceable.needsInput') : t('common.running');
  const elapsed = formatBackgroundElapsed(item.time.started, now);
  const subagent = item.kind === 'subagent' ? item : null;
  const onPress = subagent
    ? () => {
        onOpenChildSession(
          subagent.childSessionID as KiloSessionId,
          subagent.description || subagent.agent
        );
      }
    : undefined;
  const showCommand = distinctShellTitle !== undefined && shellCommand !== undefined;
  const parentLabel =
    item.descendant && item.parentLabel
      ? t('agentChat.backgroundActivity.fromParent', { parent: item.parentLabel })
      : undefined;

  return (
    <RowFrame
      className="py-2.5"
      icon={item.kind === 'subagent' ? Bot : Terminal}
      trailing={subagent ? { kind: 'chevron' } : undefined}
      onPress={onPress}
      accessibilityRole={onPress ? 'button' : undefined}
      accessibilityLabel={
        onPress ? t('agentChat.backgroundActivity.openTranscript', { label }) : undefined
      }
    >
      <Text
        numberOfLines={titleLines}
        ellipsizeMode="tail"
        className="text-sm font-medium text-foreground"
      >
        {label}
      </Text>
      <Text className={cn('mt-0.5 text-xs text-muted-foreground', item.waiting && 'text-warn')}>
        {t('agentChat.backgroundActivity.statusLine', { status, elapsed })}
      </Text>
      {showCommand ? (
        <Text variant="mono" className="mt-0.5 text-xs text-muted-foreground">
          {shellCommand}
        </Text>
      ) : null}
      {parentLabel === undefined ? null : (
        <Text variant="caption" className="mt-1">
          {parentLabel}
        </Text>
      )}
    </RowFrame>
  );
}

function BackgroundActivitySheet({
  visible,
  state,
  items,
  now,
  onClose,
  onRetry,
  onOpenChildSession,
}: Readonly<{
  visible: boolean;
  state: BackgroundActivityState;
  items: readonly BackgroundActivityItem[];
  now: number;
  onClose: () => void;
  onRetry: () => void;
  onOpenChildSession: (childSessionId: KiloSessionId, childTitle: string) => void;
}>) {
  const { t } = useTranslation();
  const bottomPadding = useDetailScreenBottomPadding();
  const agentItems = useMemo(() => items.filter(item => item.kind === 'subagent'), [items]);
  const shellItems = useMemo(() => items.filter(item => item.kind === 'shell'), [items]);
  const openChildSession = (childSessionId: KiloSessionId, childTitle: string) => {
    onClose();
    onOpenChildSession(childSessionId, childTitle);
  };

  let body: ReactNode = null;
  if (state.status === 'unavailable') {
    body = (
      <EmptyState
        placement="top"
        icon={AlertCircle}
        title={t('agentChat.backgroundActivity.statusUnavailable')}
        description={t('agentChat.backgroundActivity.unavailableDescription')}
        action={
          <StateAction
            label={t('common.retry')}
            icon={RefreshCw}
            onPress={onRetry}
            testID="background-activity-retry"
          />
        }
      />
    );
  } else if (state.status === 'loading') {
    body = (
      <RowGroup leadingTile>
        {[0, 1, 2].map(row => (
          <RowSkeleton key={row} tile lines={2} rowFrame />
        ))}
      </RowGroup>
    );
  } else {
    body = (
      <>
        {agentItems.length > 0 ? (
          <Section label={t('common.agents')} className="gap-2">
            <RowGroup leadingTile>
              {agentItems.map(item => (
                <ActivityRow
                  key={item.id}
                  item={item}
                  now={now}
                  onOpenChildSession={openChildSession}
                />
              ))}
            </RowGroup>
          </Section>
        ) : null}
        {shellItems.length > 0 ? (
          <Section label={t('agentChat.instancePicker.terminals')} className="gap-2">
            <RowGroup leadingTile>
              {shellItems.map(item => (
                <ActivityRow
                  key={item.id}
                  item={item}
                  now={now}
                  onOpenChildSession={openChildSession}
                />
              ))}
            </RowGroup>
          </Section>
        ) : null}
      </>
    );
  }

  return (
    <Sheet visible={visible} onClose={onClose} dismissGestures={false}>
      <SheetHeader
        title={t('agentChat.backgroundActivity.title')}
        onDone={onClose}
        variant="close"
        underHandle
        topInset="never"
        surfaceClassName="bg-card"
      />
      <ScrollView
        className="max-h-96 shrink"
        contentContainerClassName="gap-3 px-4 pt-2"
        contentContainerStyle={{ paddingBottom: bottomPadding }}
      >
        {body}
      </ScrollView>
    </Sheet>
  );
}

function BackgroundActivityPill({
  state,
  items,
  open,
  onOpenChange,
  onRetry,
  onOpenChildSession,
}: Readonly<{
  state: BackgroundActivityState;
  items: readonly BackgroundActivityItem[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onRetry: () => void;
  onOpenChildSession: (childSessionId: KiloSessionId, childTitle: string) => void;
}>) {
  const { t } = useTranslation();
  const colors = useThemeColors();
  const sideInsetStyle = useSideInsetStyle();
  const { reducedMotion } = useMotionPolicy();
  const counts = useMemo(() => summarizeBackgroundActivity(items), [items]);
  const now = useElapsedNow(open);
  const summaryParts = useMemo(() => {
    if (state.status === 'unavailable') {
      return [t('agentChat.backgroundActivity.statusUnavailable')];
    }
    if (state.status !== 'current') {
      return [t('agentChat.backgroundActivity.checking')];
    }
    const parts: string[] = [];
    if (counts.agents > 0) {
      parts.push(t('agentChat.backgroundActivity.agentsCount', { count: counts.agents }));
    }
    if (counts.shells > 0) {
      parts.push(t('agentChat.backgroundActivity.terminalsCount', { count: counts.shells }));
    }
    if (counts.waiting > 0) {
      parts.push(t('agentChat.backgroundActivity.needsInputCount', { count: counts.waiting }));
    }
    return parts;
  }, [counts.agents, counts.shells, counts.waiting, state.status, t]);
  const summary = summaryParts.join(t('common.listJoiner'));
  const accessibleLabel = [t('agentChat.backgroundActivity.title'), summary]
    .filter(Boolean)
    .join(t('common.listJoiner'));
  const needsAttention = state.status === 'unavailable' || counts.waiting > 0;
  let statusIcon: ReactNode = <Workflow size={16} color={colors.mutedForeground} />;
  if (needsAttention) {
    statusIcon = <AlertCircle size={16} color={colors.warn} />;
  } else if (state.status === 'loading') {
    statusIcon = <RefreshCw size={16} color={colors.mutedForeground} />;
  }

  return (
    <>
      <Animated.View
        entering={selectReducedMotionEntrance(reducedMotion, FadeIn.duration(200))}
        exiting={selectReducedMotionEntrance(reducedMotion, FadeOut.duration(150))}
        layout={selectReducedMotionEntrance(reducedMotion, LinearTransition.duration(150))}
        style={sideInsetStyle}
      >
        <View className="px-4 pb-1">
          <Pressable
            className={cn('self-start justify-center active:opacity-70', TOUCH_TARGET_CLASS)}
            onPress={() => {
              onOpenChange(true);
            }}
            accessibilityRole="button"
            accessibilityLabel={accessibleLabel}
            accessibilityState={{ expanded: open }}
            testID="background-activity-pill"
          >
            <View
              className={cn(
                'min-h-8 flex-row items-center gap-2 rounded-full border px-2.5 py-1',
                needsAttention
                  ? 'border-warn-tile-border bg-warn-tile-bg'
                  : 'border-border bg-secondary'
              )}
            >
              {statusIcon}
              <Text
                className={cn(
                  'text-sm font-medium',
                  needsAttention ? 'text-warn' : 'text-foreground'
                )}
                numberOfLines={1}
              >
                {summary}
              </Text>
              <ChevronDown size={14} color={colors.mutedForeground} />
            </View>
          </Pressable>
        </View>
      </Animated.View>
      <BackgroundActivitySheet
        visible={open}
        state={state}
        items={items}
        now={now}
        onClose={() => {
          onOpenChange(false);
        }}
        onRetry={onRetry}
        onOpenChildSession={onOpenChildSession}
      />
    </>
  );
}

export function BackgroundActivityIndicator({
  state,
  onRetry,
  onOpenChildSession,
  defaultOpen = false,
}: Readonly<{
  state: BackgroundActivityState;
  onRetry: () => void;
  onOpenChildSession: (childSessionId: KiloSessionId, childTitle: string) => void;
  defaultOpen?: boolean;
}>) {
  const inventory = state.status === 'current' ? state.inventory : null;
  const items = useMemo(() => (inventory ? selectBackgroundActivity(inventory) : []), [inventory]);
  const visible = isBackgroundActivityVisible(state, items);
  const [open, setOpen] = useState(defaultOpen);
  useEffect(() => {
    if (!visible) {
      setOpen(false);
    }
  }, [visible]);
  if (!visible) {
    return null;
  }
  return (
    <BackgroundActivityPill
      state={state}
      items={items}
      open={open}
      onOpenChange={setOpen}
      onRetry={onRetry}
      onOpenChildSession={onOpenChildSession}
    />
  );
}

export function SessionBackgroundActivityIndicator({
  onOpenChildSession,
}: Readonly<{
  onOpenChildSession: (childSessionId: KiloSessionId, childTitle: string) => void;
}>) {
  const manager = useSessionManager();
  const state = useAtomValue(manager.atoms.backgroundActivity);
  const handleRetry = () => {
    manager.retryBackgroundActivity();
  };
  if (
    state.status === 'inactive' ||
    (state.status === 'current' && selectBackgroundActivity(state.inventory).length === 0)
  ) {
    return null;
  }
  return (
    <BackgroundActivityIndicator
      state={state}
      onRetry={handleRetry}
      onOpenChildSession={onOpenChildSession}
    />
  );
}
