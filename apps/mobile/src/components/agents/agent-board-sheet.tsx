/* eslint-disable max-lines -- the sheet owns its four states and message rows beside the session trigger. */
import { type KiloSessionId } from '@kilocode/cloud-agent-sdk';
import { type AgentBoardState } from '@kilocode/cloud-agent-sdk/agent-board';
import { type AgentBoard } from '@kilocode/session-ingest-contracts';
import { type ReactNode, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { Pressable, ScrollView, useWindowDimensions, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import Svg, { Circle } from 'react-native-svg';

import { EmptyState } from '@/components/empty-state';
import { QueryError } from '@/components/query-error';
import { SheetHeader } from '@/components/sheet-header';
import { DirectionalArrowRight } from '@/components/ui/directional-icons';
import { Bot, MessageSquare } from '@/components/ui/icons';
import { RowChevron } from '@/components/ui/row-chevron';
import { Sheet } from '@/components/ui/sheet';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import {
  LINE_ACTION_BOX_CLASS,
  LINE_ACTION_HIT_SLOP,
  ROW_TARGET_CLASS,
} from '@/lib/a11y/tap-target';
import { type ThemeColors, useThemeColors } from '@/lib/hooks/use-theme-colors';
import { cn } from '@/lib/utils';

import {
  AGENT_AVATAR_COLOR_KEYS,
  AGENT_AVATAR_GRID,
  AGENT_AVATAR_GRID_SIZE,
  type AgentBoardParticipant,
  type AgentBoardRow as AgentBoardRowModel,
  projectAgentBoard,
} from './agent-board';

export type AgentBoardSheetState =
  | { status: 'loading' }
  | { status: 'empty' }
  | { status: 'error'; message?: string }
  | { status: 'current'; board: AgentBoard };

export function agentBoardSheetState(state: AgentBoardState): AgentBoardSheetState {
  if (state.status !== 'current') {
    return { status: 'loading' };
  }
  return state.board.messages.length === 0
    ? { status: 'empty' }
    : { status: 'current', board: state.board };
}

const LOADING_ROWS = ['one', 'two', 'three'] as const;
const SHEET_SCROLL_FRACTION = 0.65;
const AVATAR_SIZE = 18;
const AVATAR_CELL_RADIUS = 1.5;
const AVATAR_CELL_STEP = 4;
const AVATAR_CELL_OFFSET = 1.5;

function avatarInk(color: number, colors: ThemeColors): string {
  const key = AGENT_AVATAR_COLOR_KEYS[color % AGENT_AVATAR_COLOR_KEYS.length] ?? 'agentSky';
  return colors[key];
}

function ParticipantAvatar({ participant }: Readonly<{ participant: AgentBoardParticipant }>) {
  const colors = useThemeColors();
  if (participant.kind === 'main') {
    return <Bot size={AVATAR_SIZE} color={colors.mutedForeground} />;
  }
  const lit = new Set(participant.cells);
  const fill = avatarInk(participant.color, colors);
  return (
    <Svg width={AVATAR_SIZE} height={AVATAR_SIZE} viewBox="0 0 19 19">
      {AGENT_AVATAR_GRID.map(cell => (
        <Circle
          key={cell}
          cx={(cell % AGENT_AVATAR_GRID_SIZE) * AVATAR_CELL_STEP + AVATAR_CELL_OFFSET}
          cy={Math.floor(cell / AGENT_AVATAR_GRID_SIZE) * AVATAR_CELL_STEP + AVATAR_CELL_OFFSET}
          r={AVATAR_CELL_RADIUS}
          fill={fill}
          fillOpacity={lit.has(cell) ? 1 : 0.1}
        />
      ))}
    </Svg>
  );
}

function ParticipantName({
  participant,
  label,
  onOpenChildSession,
}: Readonly<{
  participant: AgentBoardParticipant | undefined;
  label: string;
  onOpenChildSession: (sessionId: KiloSessionId, title: string) => void;
}>) {
  const { t } = useTranslation();
  if (participant?.kind !== 'agent') {
    return (
      <Text className="min-w-0 shrink text-xs text-muted-foreground" numberOfLines={1}>
        {label}
      </Text>
    );
  }
  const sessionId = participant.sessionId as KiloSessionId;
  return (
    <Pressable
      onPress={() => {
        onOpenChildSession(sessionId, participant.label);
      }}
      accessibilityRole="button"
      accessibilityLabel={t('agentChat.board.openTranscript', { agent: label })}
      hitSlop={LINE_ACTION_HIT_SLOP}
      className={cn(LINE_ACTION_BOX_CLASS, 'min-w-0 shrink justify-center active:opacity-70')}
    >
      <Text className="text-xs text-muted-foreground underline" numberOfLines={1}>
        {label}
      </Text>
    </Pressable>
  );
}

function BoardMessageRow({
  row,
  onOpenChildSession,
}: Readonly<{
  row: AgentBoardRowModel;
  onOpenChildSession: (sessionId: KiloSessionId, title: string) => void;
}>) {
  const { t } = useTranslation();
  const colors = useThemeColors();
  const recipient = row.to.participants.length === 1 ? row.to.participants[0] : undefined;
  return (
    <View className="border-b-[0.5px] border-hair-soft py-3">
      <View
        className="mb-1.5 flex-row items-center gap-1"
        accessibilityRole="text"
        accessibilityLabel={t('agentChat.board.fromTo', {
          from: row.from.label,
          to: row.to.label,
        })}
      >
        <ParticipantAvatar participant={row.from} />
        <ParticipantName
          participant={row.from}
          label={row.from.label}
          onOpenChildSession={onOpenChildSession}
        />
        <DirectionalArrowRight size={12} color={colors.mutedForeground} />
        <View className="shrink-0 flex-row items-center gap-1">
          {row.to.participants.map(participant => (
            <ParticipantAvatar
              key={participant.kind === 'main' ? 'main' : participant.sessionId}
              participant={participant}
            />
          ))}
        </View>
        {recipient ? (
          <ParticipantName
            participant={recipient}
            label={row.to.label}
            onOpenChildSession={onOpenChildSession}
          />
        ) : (
          <Text className="min-w-0 shrink text-xs text-muted-foreground" numberOfLines={1}>
            {row.to.label}
          </Text>
        )}
      </View>
      <Text className="text-sm text-foreground">{row.body}</Text>
    </View>
  );
}

type AgentBoardSheetProps = {
  visible: boolean;
  state: AgentBoardSheetState | AgentBoardState;
  onClose: () => void;
  onDismiss?: () => void;
  onOpenChildSession: (sessionId: KiloSessionId, title: string) => void;
  onRetry?: () => void;
};

export function AgentBoardSheet({
  visible,
  state,
  onClose,
  onDismiss,
  onOpenChildSession,
  onRetry,
}: Readonly<AgentBoardSheetProps>) {
  const { t } = useTranslation();
  const insets = useSafeAreaInsets();
  const { height: windowHeight } = useWindowDimensions();
  const scrollMaxHeight = Math.round(windowHeight * SHEET_SCROLL_FRACTION);
  const resolvedState: AgentBoardSheetState =
    state.status === 'inactive' ? { status: 'loading' } : state;
  const board = resolvedState.status === 'current' ? resolvedState.board : null;
  const rows = useMemo(
    () =>
      board
        ? projectAgentBoard(board, {
            main: t('agentChat.board.primaryAgent'),
            all: t('agentChat.board.allAgents'),
            agent: t('common.agent'),
          })
        : [],
    [board, t]
  );

  let body: ReactNode = null;
  if (resolvedState.status === 'loading') {
    body = (
      <View
        accessibilityRole="progressbar"
        accessibilityLabel={t('agentChat.board.loadingTitle')}
        className="gap-3 px-4 py-3"
      >
        {LOADING_ROWS.map(row => (
          <View key={row} className="gap-2 border-b-[0.5px] border-hair-soft pb-3">
            <Skeleton className="h-3.5 w-28" />
            <Skeleton className="h-4 w-full" />
            <Skeleton className="h-4 w-40" />
          </View>
        ))}
      </View>
    );
  } else if (resolvedState.status === 'error') {
    body = (
      <QueryError
        placement="top"
        inset="gutter"
        className="py-4"
        title={t('agentChat.board.errorTitle')}
        message={resolvedState.message ?? t('agentChat.board.errorDescription')}
        onRetry={onRetry}
      />
    );
  } else if (resolvedState.status === 'empty' || rows.length === 0) {
    body = (
      <EmptyState
        placement="top"
        inset="gutter"
        className="py-6"
        icon={MessageSquare}
        title={t('agentChat.board.emptyTitle')}
        description={t('agentChat.board.emptyDescription')}
      />
    );
  } else {
    body = (
      <ScrollView
        style={{ maxHeight: scrollMaxHeight }}
        contentContainerClassName="px-4 pb-4"
        showsVerticalScrollIndicator={false}
      >
        {board?.hasMore ? (
          <Text variant="caption" className="py-2 text-center">
            {t('agentChat.board.hasMore', { shown: rows.length })}
          </Text>
        ) : null}
        {rows.map(row => (
          <BoardMessageRow key={row.id} row={row} onOpenChildSession={onOpenChildSession} />
        ))}
      </ScrollView>
    );
  }

  return (
    <Sheet visible={visible} onClose={onClose} onDismiss={onDismiss}>
      <View style={{ paddingBottom: insets.bottom }}>
        <SheetHeader
          title={t('agentChat.board.title')}
          onDone={onClose}
          topInset="never"
          underHandle
          surfaceClassName="bg-card"
        />
        <Text className="px-4 pt-3 pb-2 text-sm text-muted-foreground" numberOfLines={2}>
          {t('agentChat.board.subtitle')}
        </Text>
        {body}
      </View>
    </Sheet>
  );
}

export function AgentBoardRow({
  unread,
  onPress,
}: Readonly<{ unread: boolean; onPress: () => void }>) {
  const { t } = useTranslation();
  const colors = useThemeColors();
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={
        unread ? t('agentChat.board.rowUnreadAccessibility') : t('agentChat.board.title')
      }
      className={cn(
        ROW_TARGET_CLASS,
        'flex-row items-center gap-2 border-b-[0.5px] border-hair-soft px-4 active:opacity-70'
      )}
    >
      <MessageSquare size={14} color={colors.primary} />
      <Text className="min-w-0 flex-1 text-sm font-medium text-foreground" numberOfLines={1}>
        {t('agentChat.board.title')}
      </Text>
      {unread ? <View className="h-2 w-2 rounded-full bg-agent-sky" /> : null}
      <RowChevron />
    </Pressable>
  );
}
