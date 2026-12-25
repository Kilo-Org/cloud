/* eslint-disable max-lines -- the card, its scoped live subscription, and the nested message renderer share one module */
import { memo, type ReactNode, useMemo } from 'react';
import { useAtomValue } from 'jotai';
import { selectAtom } from 'jotai/utils';
import { useTranslation } from 'react-i18next';
import { Pressable, View } from 'react-native';
import { Bot, Loader2 } from '@/components/ui/icons';
import { RowChevron } from '@/components/ui/row-chevron';
import Animated, { LinearTransition } from 'react-native-reanimated';
import {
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
  getTaskToolSessionId,
} from './child-session-card-state';
import { getChildSessionModelLabel } from './child-session-model';
import { ChildSessionModelLabel } from './child-session-model-label';
import { MessageErrorBoundary } from './message-error-boundary';
import { partRendersContent } from './message-visibility';
import { isToolPart } from './part-types';
import { useOptionalSessionManager } from './session-manager-context';
import { toolStatusLabel } from './tool-status-label';

const MAX_NESTING_DEPTH = 5;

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

const EMPTY_CHILD_MESSAGES: StoredMessage[] = [];
const NO_MODEL_OPTIONS: SessionModelOption[] = [];

function sameChildSessionMessages(
  previous: readonly StoredMessage[],
  next: readonly StoredMessage[]
): boolean {
  if (previous === next) {
    return true;
  }
  if (previous.length !== next.length) {
    return false;
  }
  for (let index = 0; index < next.length; index += 1) {
    if (previous[index] !== next[index]) {
      return false;
    }
  }
  return true;
}

function sameModelOptions(
  previous: readonly SessionModelOption[] | undefined,
  next: readonly SessionModelOption[] | undefined
): boolean {
  const previousOptions = previous ?? NO_MODEL_OPTIONS;
  const nextOptions = next ?? NO_MODEL_OPTIONS;
  if (previousOptions === nextOptions) {
    return true;
  }
  if (previousOptions.length !== nextOptions.length) {
    return false;
  }
  for (let index = 0; index < nextOptions.length; index += 1) {
    if (previousOptions[index] !== nextOptions[index]) {
      return false;
    }
  }
  return true;
}

export const ChildSessionSection = memo(
  function ChildSessionSection({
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
    const modelLabel = getChildSessionModelLabel(childMessages, modelOptions ?? NO_MODEL_OPTIONS);

    const { status } = part.state;
    const statusLabel = toolStatusLabel(t, status);
    const isRunning = status === 'running' || status === 'pending';
    const sessionId = getTaskToolSessionId(part);

    const borderColor = getStatusBorderColor(status, colors);

    return (
      <Animated.View
        layout={LinearTransition.duration(200)}
        className="overflow-hidden rounded-e-lg"
        // eslint-disable-next-line react-native/no-inline-styles -- dynamic border color
        style={{ borderStartWidth: 2, borderStartColor: borderColor }}
      >
        <Pressable
          className={cn(
            ROW_TARGET_CLASS,
            'flex-row items-center gap-2 px-3 py-2 active:opacity-70'
          )}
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
  },
  (previous, next) =>
    previous.part === next.part &&
    previous.onOpenChildSession === next.onOpenChildSession &&
    sameModelOptions(previous.modelOptions, next.modelOptions) &&
    sameChildSessionMessages(previous.childMessages, next.childMessages)
);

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
export function LiveChildSessionSection({
  part,
  getChildMessages,
  onOpenChildSession,
  modelOptions,
}: Readonly<LiveChildSessionSectionProps>) {
  const manager = useOptionalSessionManager();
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
  return (
    <SubscribedChildSessionSection
      manager={manager}
      part={part}
      getChildMessages={getChildMessages}
      onOpenChildSession={onOpenChildSession}
      modelOptions={modelOptions}
    />
  );
}

function SubscribedChildSessionSection({
  manager,
  part,
  getChildMessages,
  onOpenChildSession,
  modelOptions,
}: Readonly<LiveChildSessionSectionProps & { manager: SessionManager }>) {
  const sessionId = getTaskToolSessionId(part);
  // Scope the subscription to this card's child session. The manager's
  // `childMessages` atom re-emits on every streaming flush of any child; the
  // selector compares this session's rows element-wise so unrelated updates
  // keep the previous array and do not re-render this card.
  const childMessagesAtom = useMemo(
    () =>
      selectAtom(
        manager.atoms.childMessages,
        childMessages => (sessionId ? childMessages(sessionId) : EMPTY_CHILD_MESSAGES),
        sameChildSessionMessages
      ),
    [manager, sessionId]
  );
  // Subscribe for re-render only; the list itself is read through the caller's
  // accessor so a hidden-thinking projection still applies.
  useAtomValue(childMessagesAtom);
  return (
    <ChildSessionSection
      part={part}
      childMessages={resolveChildMessages(part, getChildMessages)}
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
  return sessionId ? getChildMessages(sessionId) : [];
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
          const nestedSessionId = getTaskToolSessionId(p);
          const nestedMessages = nestedSessionId ? getChildMessages(nestedSessionId) : [];

          return (
            <ChildSessionSection
              key={p.id}
              part={p}
              childMessages={nestedMessages}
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
