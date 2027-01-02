/* eslint-disable max-lines -- the subagent card, its scoped subscription, and nested transcript rows share one contract */
import { memo, type ReactNode, useMemo } from 'react';
import { atom, useAtomValue } from 'jotai';
import { useTranslation } from 'react-i18next';
import { Pressable, View } from 'react-native';
import { Bot, Loader2 } from '@/components/ui/icons';
import { RowChevron } from '@/components/ui/row-chevron';
import Animated, { LinearTransition } from 'react-native-reanimated';
import {
  getTaskToolSessionId,
  type KiloSessionId,
  type MessageInfo,
  type Part,
  type SessionManager,
  type StoredMessage,
  type ToolPart,
} from '@kilocode/cloud-agent-sdk';

import { SpinningIcon } from '@/components/ui/spinning-icon';
import { Text } from '@/components/ui/text';
import { ROW_TARGET_CLASS } from '@/lib/a11y/tap-target';
import { type ThemeColors, useThemeColors } from '@/lib/hooks/use-theme-colors';
import { type SessionModelOption } from '@/lib/hooks/use-session-model-options';
import { useTranslatedToolSummary } from '@/lib/tool-summary-translation/use-translated-tool-summary';
import { cn } from '@/lib/utils';

import {
  type ChildSessionCardState,
  getChildSessionActivityLabel,
  getChildSessionCardState,
} from './child-session-card-state';
import { useChildSessionModelResolver } from './child-session-model';
import { ChildSessionModelLabel } from './child-session-model-label';
import { areStoredMessageListsEqual } from './child-session-sheet-memo';
import { MessageErrorBoundary } from './message-error-boundary';
import { partRendersContent } from './message-visibility';
import { isToolPart } from './part-types';
import { useOptionalSessionManager } from './session-manager-context';
import { toolStatusLabel } from './tool-status-label';

const MAX_NESTING_DEPTH = 5;
const EMPTY_CHILD_MESSAGES: StoredMessage[] = [];
const EMPTY_MODEL_OPTIONS: SessionModelOption[] = [];

type ChildSessionStatus = ToolPart['state']['status'];

export type RenderPartFn = (props: {
  part: Part;
  messageInfo?: MessageInfo;
  isStreaming?: boolean;
  getChildMessages?: (sessionId: string) => StoredMessage[];
  onOpenChildSession?: OpenChildSession;
}) => ReactNode;

export type OpenChildSession = (sessionId: KiloSessionId, title: string) => void;

type ChildSessionSectionProps = {
  part: ToolPart;
  childMessages: StoredMessage[];
  onOpenChildSession: OpenChildSession;
  modelOptions?: SessionModelOption[];
};

function ChildSessionSectionView({
  part,
  childMessages,
  onOpenChildSession,
  modelOptions,
}: Readonly<ChildSessionSectionProps>) {
  const colors = useThemeColors();
  const { t } = useTranslation();

  const { agentName, taskName, translatable, latestActivity }: ChildSessionCardState =
    getChildSessionCardState(part, childMessages);
  const shownTaskName = useTranslatedToolSummary(taskName, translatable, part.id);
  const latestActivityLabel = getChildSessionActivityLabel(latestActivity);
  const sessionId = getTaskToolSessionId(part);
  const modelResolver = useChildSessionModelResolver(sessionId ?? null);
  const modelLabel = modelResolver.resolveLabel(childMessages, modelOptions ?? EMPTY_MODEL_OPTIONS);

  const { status } = part.state;
  const statusLabel = toolStatusLabel(t, status);
  const isRunning = status === 'running' || status === 'pending';

  const borderColor = getStatusBorderColor(status, colors);

  return (
    <Animated.View
      layout={LinearTransition.duration(200)}
      className="overflow-hidden rounded-e-lg"
      // eslint-disable-next-line react-native/no-inline-styles -- dynamic border color
      style={{ borderStartWidth: 2, borderStartColor: borderColor }}
    >
      <Pressable
        className={cn(ROW_TARGET_CLASS, 'flex-row items-center gap-2 px-3 py-2 active:opacity-70')}
        onPress={() => {
          if (sessionId) {
            onOpenChildSession(sessionId, shownTaskName);
          }
        }}
        disabled={!sessionId}
        accessibilityRole="button"
        accessibilityLabel={t('agentChat.childSession.accessibilityLabel', {
          agentName,
          taskName: shownTaskName,
          modelLabel: modelLabel ? `, ${modelLabel}` : '',
          latestActivityLabel,
          status: statusLabel,
        })}
        accessibilityHint={sessionId ? t('agentChat.childSession.openHint') : undefined}
        accessibilityState={{ disabled: !sessionId }}
      >
        <RowChevron />

        {isRunning ? (
          <SpinningIcon icon={Loader2} size={16} color={colors.agentSky} />
        ) : (
          <Bot size={16} color={colors.agentSky} />
        )}

        <View className="flex-1">
          <Text className="text-xs leading-[1rem] text-agent-sky" numberOfLines={1}>
            {agentName}
          </Text>
          <Text className="text-sm leading-[1.25rem] text-foreground" numberOfLines={1}>
            {shownTaskName}
          </Text>
          {modelLabel ? <ChildSessionModelLabel modelLabel={modelLabel} /> : null}
          {latestActivity ? (
            <Text className="text-xs leading-[1rem] text-muted-foreground" numberOfLines={1}>
              {
                // oxlint-disable-next-line anti-slop/no-runtime-typeof -- ChildSessionActivity has no discriminant field to narrow on, and `'tool' in latestActivity` would throw for the string variant.
                typeof latestActivity === 'string' ? (
                  latestActivity
                ) : (
                  <>
                    <Text className="text-xs leading-[1rem] text-agent-sky">
                      {latestActivity.tool}
                    </Text>
                    {latestActivity.context ? ` ${latestActivity.context}` : ''}
                  </>
                )
              }
            </Text>
          ) : null}
        </View>

        <StatusBadge status={status} label={statusLabel} />
      </Pressable>
    </Animated.View>
  );
}

function areChildSessionSectionPropsEqual(
  previous: Readonly<ChildSessionSectionProps>,
  next: Readonly<ChildSessionSectionProps>
): boolean {
  return (
    previous.part === next.part &&
    areStoredMessageListsEqual(previous.childMessages, next.childMessages) &&
    previous.onOpenChildSession === next.onOpenChildSession &&
    previous.modelOptions === next.modelOptions
  );
}

const MemoizedChildSessionSection = memo(ChildSessionSectionView, areChildSessionSectionPropsEqual);

export function ChildSessionSection(props: Readonly<ChildSessionSectionProps>) {
  return <MemoizedChildSessionSection {...props} />;
}

type LiveChildSessionSectionProps = {
  part: ToolPart;
  /** Resolves the child transcript. Read on every render so the caller's projection applies. */
  getChildMessages: (sessionId: string) => StoredMessage[];
  onOpenChildSession: OpenChildSession;
  modelOptions?: SessionModelOption[];
};

/**
 * The in-transcript subagent card, kept live by subscribing to the manager's
 * child-message atom. That atom re-emits on every streaming publish (the SDK
 * bumps `partsRevision` per flush), so a card that read a resolved list once
 * would freeze its activity label while the subagent streams. Subscribing here
 * — below the memoized `MessageBubble` — is what lets the bubble's props stay
 * identical across publishes while the card still updates; the transcript's
 * `renderItem` therefore does not need to change identity to re-render rows.
 *
 * Outside the session screen (tests, lighter hosts) there is no manager and the
 * card renders the resolved list the caller already produced, exactly as before.
 */
function LiveChildSessionSectionView({
  part,
  getChildMessages,
  onOpenChildSession,
  modelOptions,
}: Readonly<LiveChildSessionSectionProps>) {
  const manager = useOptionalSessionManager();
  const sessionId = getTaskToolSessionId(part);
  if (!manager) {
    return (
      <ChildSessionSection
        part={part}
        childMessages={resolveChildMessages(part, getChildMessages)}
        onOpenChildSession={onOpenChildSession}
        modelOptions={modelOptions}
      />
    );
  }
  if (!sessionId) {
    return (
      <ChildSessionSection
        part={part}
        childMessages={EMPTY_CHILD_MESSAGES}
        onOpenChildSession={onOpenChildSession}
        modelOptions={modelOptions}
      />
    );
  }
  return (
    <SubscribedChildSessionSection
      manager={manager}
      sessionId={sessionId}
      part={part}
      getChildMessages={getChildMessages}
      onOpenChildSession={onOpenChildSession}
      modelOptions={modelOptions}
    />
  );
}

// Not memoized: the caller's `getChildMessages` accessor is allowed to return a
// different projection while keeping one function identity, so skipping a
// parent render here would leave that projection stale. The inner
// `ChildSessionSection` still compares resolved messages element-wise and bails
// out when the transcript is unchanged.
export function LiveChildSessionSection(props: Readonly<LiveChildSessionSectionProps>) {
  return <LiveChildSessionSectionView {...props} />;
}

type SubscribedChildSessionSectionProps = LiveChildSessionSectionProps & {
  manager: SessionManager;
  sessionId: KiloSessionId;
};

function createScopedChildMessagesAtom(manager: SessionManager, sessionId: KiloSessionId) {
  let previous: StoredMessage[] | null = null;
  return atom(get => {
    // Read this session's raw rows straight from the manager getter. Calling a
    // caller-supplied projection here would read a ref that still holds the
    // previous publish while the store recomputes this atom.
    const next = get(manager.atoms.childMessages)(sessionId);
    if (previous !== null && areStoredMessageListsEqual(previous, next)) {
      return previous;
    }
    previous = next;
    return next;
  });
}

function SubscribedChildSessionSection({
  manager,
  sessionId,
  part,
  getChildMessages,
  onOpenChildSession,
  modelOptions,
}: Readonly<SubscribedChildSessionSectionProps>) {
  const childMessagesAtom = useMemo(
    () => createScopedChildMessagesAtom(manager, sessionId),
    [manager, sessionId]
  );
  // Subscribe to this child session only; the derived atom keeps its previous
  // array identity when another session streams and this session's messages
  // are unchanged, so the store does not notify this card.
  const storedChildMessages = useAtomValue(childMessagesAtom);
  // A caller can change its projection (for example toggling hidden thinking
  // rows) without publishing to the store, leaving the derived atom's cached
  // value stale until the next child-message publish. Resolve the current
  // projection on render and keep the stored array only while it still matches
  // element-wise, so projection-only changes apply immediately while unchanged
  // lists preserve their identity for the memoized card.
  const projectedChildMessages = getChildMessages(sessionId);
  const childMessages = areStoredMessageListsEqual(storedChildMessages, projectedChildMessages)
    ? storedChildMessages
    : projectedChildMessages;
  return (
    <ChildSessionSection
      part={part}
      childMessages={childMessages}
      onOpenChildSession={onOpenChildSession}
      modelOptions={modelOptions}
    />
  );
}

function resolveChildMessages(
  part: ToolPart,
  getChildMessages: (sessionId: string) => StoredMessage[]
): StoredMessage[] {
  const sessionId = getTaskToolSessionId(part);
  return sessionId ? getChildMessages(sessionId) : EMPTY_CHILD_MESSAGES;
}

export function ChildSessionMessage({
  message,
  isStreaming,
  depth,
  getChildMessages,
  renderPart,
  onOpenChildSession,
  modelOptions,
}: Readonly<{
  message: StoredMessage;
  isStreaming?: boolean;
  depth: number;
  getChildMessages: (sessionId: string) => StoredMessage[];
  renderPart: RenderPartFn;
  onOpenChildSession: OpenChildSession;
  modelOptions?: SessionModelOption[];
}>) {
  const { t } = useTranslation();

  if (depth >= MAX_NESTING_DEPTH) {
    return (
      <Text className="text-xs text-muted-foreground">
        {t('agentChat.childSession.maxNestingDepth')}
      </Text>
    );
  }

  const visibleParts = message.parts.filter(partRendersContent);
  if (visibleParts.length === 0) {
    return null;
  }

  return (
    <View className="gap-1 border-s-2 border-hair-soft ps-3 py-1">
      {visibleParts.map(p => {
        if (isToolPart(p) && p.tool === 'task') {
          // Subscribe the nested card to its own child transcript so a
          // grandchild streaming publish refreshes this card even when the
          // containing sheet row keeps its memoized props.
          return (
            <LiveChildSessionSection
              key={p.id}
              part={p}
              getChildMessages={getChildMessages}
              onOpenChildSession={onOpenChildSession}
              modelOptions={modelOptions}
            />
          );
        }

        return (
          <MessageErrorBoundary key={p.id}>
            {renderPart({
              part: p,
              messageInfo: message.info,
              isStreaming,
              getChildMessages,
              onOpenChildSession,
            })}
          </MessageErrorBoundary>
        );
      })}
    </View>
  );
}

function getStatusBorderColor(status: string, colors: ThemeColors): string {
  if (status === 'error') {
    return colors.destructive;
  }
  if (status === 'completed') {
    return colors.good;
  }
  return colors.info;
}

function StatusBadge({ status, label }: Readonly<{ status: ChildSessionStatus; label: string }>) {
  const bgClass = getStatusBgClass(status);
  const textClass = getStatusTextClass(status);

  return (
    <View className={`rounded px-1.5 py-0.5 ${bgClass}`}>
      <Text className={`text-xs ${textClass}`}>{label}</Text>
    </View>
  );
}

function getStatusBgClass(status: string): string {
  if (status === 'completed') {
    return 'bg-good-tile-bg';
  }
  if (status === 'error') {
    return 'bg-danger-tile-bg';
  }
  return 'bg-info-tile-bg';
}

function getStatusTextClass(status: string): string {
  if (status === 'completed') {
    return 'text-good';
  }
  if (status === 'error') {
    return 'text-destructive';
  }
  return 'text-info';
}
