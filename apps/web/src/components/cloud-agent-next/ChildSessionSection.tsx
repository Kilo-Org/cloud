'use client';

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { atom, useAtomValue, useStore, type Atom } from 'jotai';
import { ChevronRight, ChevronDown, Bot, CornerDownRight } from 'lucide-react';
import { StatusSpinner } from '@/components/shared/StatusSpinner';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import type { ChildSessionHydrationState, KiloSessionId } from '@kilocode/cloud-agent-sdk';
import { formatModelRefName } from '@/lib/format-model-name';
import { useOptionalManager } from './CloudAgentProvider';
import type { StoredMessage, ToolPart } from './types';
import { isToolPart } from './types';
import { getToolArguments, getToolInputPath } from './toolCardUtils';
import {
  getChildSessionTaskStatus,
  isBackgroundChildTask,
  updateToolPartCountSnapshot,
  type ToolPartCountSnapshot,
} from './child-session-status';
import type { SessionStatus } from '@kilocode/cloud-agent-sdk/schemas';
import { sessionIdSchema } from '@kilocode/session-ingest-contracts';

const MAX_NESTING_DEPTH = 5;
const EMPTY_CHILD_MESSAGES: StoredMessage[] = [];
const emptyChildSessionStatusAtom = atom(
  () =>
    (_sessionId: string): SessionStatus | undefined =>
      undefined
);
const emptyChildSessionErrorAtom = atom(
  () =>
    (_sessionId: string): string | null =>
      null
);
const emptyChildSessionHydrationStateAtom = atom(
  () =>
    (_sessionId: string): ChildSessionHydrationState | undefined =>
      undefined
);

export type ChildSessionDrawerEntry = {
  sessionId: KiloSessionId;
  description?: string;
  agent?: string;
  model?: string;
};

export type OpenChildSession = (entry: ChildSessionDrawerEntry) => void;

type ChildSessionSectionProps = {
  taskToolPart?: ToolPart;
  sessionId?: KiloSessionId;
  childMessages?: StoredMessage[];
  sessionStatus?: SessionStatus;
  childError?: string | null;
  hydrationState?: ChildSessionHydrationState;
  depth?: number;
  getChildMessages?: (sessionId: string) => StoredMessage[];
  renderChildTranscript?: (
    messages: StoredMessage[],
    depth: number,
    getChildMessages?: (sessionId: string) => StoredMessage[]
  ) => ReactNode;
  onOpenChildSession?: OpenChildSession;
};

function useSessionAtomValue<T>(
  sourceAtom: Atom<(sessionId: string) => T>,
  sessionId: KiloSessionId
): T {
  const sessionAtom = useMemo(
    () => atom(get => get(sourceAtom)(sessionId)),
    [sourceAtom, sessionId]
  );
  return useAtomValue(sessionAtom);
}

export function ChildSessionSection(props: ChildSessionSectionProps) {
  const manager = useOptionalManager();
  const childMessagesAtom = manager?.atoms.childMessages;
  if (childMessagesAtom && props.sessionId) {
    return (
      <LiveChildSessionSection
        childMessagesAtom={childMessagesAtom}
        childSessionStatusAtom={manager?.atoms.childSessionStatus}
        childSessionErrorAtom={manager?.atoms.childSessionError}
        childSessionHydrationStateAtom={manager?.atoms.childSessionHydrationState}
        hydrateChildSession={manager?.hydrateChildSession}
        sessionId={props.sessionId}
        {...props}
      />
    );
  }
  return <FallbackChildSessionSection {...props} />;
}

function FallbackChildSessionSection({
  childMessages,
  sessionId,
  getChildMessages,
  ...props
}: ChildSessionSectionProps) {
  const resolvedChildMessages = useMemo(() => {
    if (childMessages !== undefined) return childMessages;
    if (!sessionId || !getChildMessages) return EMPTY_CHILD_MESSAGES;
    return getChildMessages(sessionId);
  }, [childMessages, sessionId, getChildMessages]);
  return (
    <ChildSessionSectionBody
      {...props}
      sessionId={sessionId}
      childMessages={resolvedChildMessages}
      getChildMessages={getChildMessages}
    />
  );
}

function LiveChildSessionSection({
  childMessagesAtom,
  childSessionStatusAtom,
  childSessionErrorAtom,
  childSessionHydrationStateAtom,
  hydrateChildSession,
  sessionId,
  ...props
}: ChildSessionSectionProps & {
  childMessagesAtom: Atom<(childSessionId: string) => StoredMessage[]>;
  childSessionStatusAtom?: Atom<(childSessionId: string) => SessionStatus | undefined>;
  childSessionErrorAtom?: Atom<(childSessionId: string) => string | null>;
  childSessionHydrationStateAtom?: Atom<(childSessionId: string) => ChildSessionHydrationState>;
  hydrateChildSession?: (sessionId: KiloSessionId) => Promise<void>;
  sessionId: KiloSessionId;
}) {
  const store = useStore();
  const getChildMessages = useMemo(
    () => (targetSessionId: string) => store.get(childMessagesAtom)(targetSessionId),
    [store, childMessagesAtom]
  );
  const childMessages = useSessionAtomValue(childMessagesAtom, sessionId);
  const sessionStatus = useSessionAtomValue(
    childSessionStatusAtom ?? emptyChildSessionStatusAtom,
    sessionId
  );
  const childError = useSessionAtomValue(
    childSessionErrorAtom ?? emptyChildSessionErrorAtom,
    sessionId
  );
  const hydrationState = useSessionAtomValue(
    childSessionHydrationStateAtom ?? emptyChildSessionHydrationStateAtom,
    sessionId
  );
  const taskToolPart = props.taskToolPart;
  useEffect(() => {
    if (sessionStatus || childMessages.length > 0 || !isBackgroundChildTask(taskToolPart)) return;
    void hydrateChildSession?.(sessionId);
  }, [sessionStatus, childMessages.length, taskToolPart, hydrateChildSession, sessionId]);
  return (
    <ChildSessionSectionBody
      {...props}
      sessionId={sessionId}
      childMessages={childMessages}
      sessionStatus={sessionStatus}
      childError={childError}
      hydrationState={hydrationState}
      getChildMessages={getChildMessages}
    />
  );
}

function ChildSessionSectionBody({
  taskToolPart,
  sessionId,
  childMessages = EMPTY_CHILD_MESSAGES,
  sessionStatus,
  childError,
  hydrationState,
  depth = 0,
  getChildMessages,
  renderChildTranscript,
  onOpenChildSession,
}: ChildSessionSectionProps) {
  const [isExpanded, setIsExpanded] = useState(false);
  const description = getTaskDescription(taskToolPart);
  const agent = getTaskAgent(taskToolPart);
  const model = getTaskModel(taskToolPart);
  const taskStatus = getChildSessionTaskStatus({
    taskToolPart,
    childMessages,
    sessionStatus,
    childError,
    hydrationState,
  });
  const isRunning = taskStatus === 'running' || taskStatus === 'pending';
  const toolCountSnapshotRef = useRef<ToolPartCountSnapshot | null>(null);
  const toolCountSnapshot = useMemo(() => {
    const snapshot = updateToolPartCountSnapshot(toolCountSnapshotRef.current, childMessages);
    toolCountSnapshotRef.current = snapshot;
    return snapshot;
  }, [childMessages]);
  const toolCount = toolCountSnapshot.total;
  const latestTool = useMemo(
    () => (isRunning && toolCount > 0 ? getLatestToolActivity(childMessages) : undefined),
    [isRunning, toolCount, toolCountSnapshot]
  );
  const agentLabel = agent ? agent.charAt(0).toUpperCase() + agent.slice(1) : undefined;
  const statusLabel = taskStatus
    ? {
        completed: 'Completed',
        error: 'Failed',
        pending: 'Delegating',
        running: 'Working',
        unavailable: 'Status unavailable',
      }[taskStatus]
    : undefined;
  const canOpenDrawer = Boolean(sessionId && onOpenChildSession);
  const canExpandInline = Boolean(sessionId && !canOpenDrawer && renderChildTranscript);
  const isInteractive = canOpenDrawer || canExpandInline;

  const handleOpen = () => {
    if (!sessionId) return;
    if (onOpenChildSession) {
      onOpenChildSession({ sessionId, description, agent, model });
      return;
    }
    if (canExpandInline) {
      setIsExpanded(expanded => !expanded);
    }
  };

  const summary = (statusLabel || toolCount > 0) && (
    <span className="flex shrink-0 items-center gap-2 font-normal whitespace-nowrap">
      {statusLabel && (
        <span
          className={taskStatus === 'error' ? 'text-destructive' : undefined}
          title={taskStatus === 'unavailable' ? 'Sub-agent status is unavailable.' : undefined}
        >
          {statusLabel}
        </span>
      )}
      {statusLabel && toolCount > 0 && <span aria-hidden="true">·</span>}
      {toolCount > 0 && (
        <span className="tabular-nums">
          {toolCount} {toolCount === 1 ? 'tool call' : 'tool calls'}
        </span>
      )}
    </span>
  );

  const rowContent = (
    <>
      <span className="flex min-w-0 items-center gap-2">
        {isRunning ? (
          <StatusSpinner
            className="size-4 shrink-0 motion-reduce:[&_rect]:animate-none!"
            title={taskStatus === 'pending' ? 'Delegating' : 'Working'}
          />
        ) : (
          <Bot className="size-4 shrink-0" aria-hidden="true" />
        )}
        <span className="flex min-w-0 flex-1 items-center gap-2">
          <span className="min-w-0 truncate font-normal" title={description}>
            {description || 'Subagent task'}
          </span>
          {agentLabel && (
            <Badge
              variant="outline"
              className="max-w-[45%] shrink-0 px-1.5 py-0 text-xs font-normal"
            >
              <span className="truncate" title={agentLabel}>
                {agentLabel}
              </span>
            </Badge>
          )}
        </span>
        {summary}
        {isInteractive &&
          (canExpandInline && isExpanded ? (
            <ChevronDown className="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
          ) : (
            <ChevronRight className="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
          ))}
      </span>
      {latestTool && (
        <span className="text-muted-foreground ml-6 flex min-w-0 items-center gap-2 font-normal">
          <CornerDownRight className="size-4 shrink-0" aria-hidden="true" />
          <span className="truncate" title={latestTool}>
            {latestTool}
          </span>
        </span>
      )}
    </>
  );

  return (
    <div className="text-muted-foreground min-w-0 py-1 text-xs">
      {isInteractive ? (
        <Button
          variant="ghost"
          size={null}
          onClick={handleOpen}
          aria-busy={isRunning || undefined}
          aria-haspopup={canOpenDrawer ? 'dialog' : undefined}
          aria-expanded={canExpandInline ? isExpanded : undefined}
          className="hover:bg-muted/40 h-auto min-h-8 w-full flex-col items-stretch justify-center gap-1 px-2 py-2 text-left text-xs whitespace-normal pointer-coarse:min-h-11"
        >
          {rowContent}
        </Button>
      ) : (
        <div
          aria-busy={isRunning || undefined}
          className="flex min-h-8 w-full flex-col justify-center gap-1 px-2 py-2 pointer-coarse:min-h-11"
        >
          {rowContent}
        </div>
      )}

      {isExpanded && canExpandInline && (
        <div className="space-y-2 px-4 pt-1 pb-3">
          {childMessages.length > 0 ? (
            depth < MAX_NESTING_DEPTH ? (
              renderChildTranscript ? (
                renderChildTranscript(childMessages, depth + 1, getChildMessages)
              ) : null
            ) : (
              <div className="text-muted-foreground text-xs italic">
                Maximum nesting depth reached. Unable to display nested sessions.
              </div>
            )
          ) : (
            <div className="text-muted-foreground text-xs italic">
              {isRunning ? 'Waiting for child session messages...' : 'No messages in child session'}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function getStringProperty(obj: unknown, key: string): string | undefined {
  if (!isRecord(obj)) return undefined;
  const value = obj[key];
  return typeof value === 'string' ? value : undefined;
}

function getTaskDescription(toolPart?: ToolPart): string | undefined {
  if (!toolPart || toolPart.tool !== 'task') return undefined;
  const input = toolPart.state?.input;
  return getStringProperty(input, 'description');
}

function getTaskAgent(toolPart?: ToolPart): string | undefined {
  if (!toolPart || toolPart.tool !== 'task') return undefined;
  const input = toolPart.state?.input;
  return getStringProperty(input, 'subagent_type');
}

function getTaskModel(toolPart?: ToolPart): string | undefined {
  if (!toolPart || toolPart.tool !== 'task') return undefined;
  const state = toolPart.state;
  if (state.status !== 'running' && state.status !== 'completed') return undefined;
  const metadata = state.metadata;
  if (!isRecord(metadata)) return undefined;
  const model = metadata['model'];
  if (!isRecord(model)) return undefined;
  const { providerID, modelID } = model;
  if (typeof providerID !== 'string' || providerID.length === 0) return undefined;
  if (typeof modelID !== 'string' || modelID.length === 0) return undefined;
  return formatModelRefName({ providerID, modelID });
}

/**
 * Extract the child session ID from a task tool part.
 * The session ID is stored in state.metadata.sessionId.
 */
export function getTaskToolSessionId(toolPart: ToolPart): KiloSessionId | undefined {
  if (toolPart.tool !== 'task') return undefined;
  const state = toolPart.state;
  if (state.status === 'running' || state.status === 'completed') {
    const metadata = state.metadata;
    const sessionId = getStringProperty(metadata, 'sessionId');
    return sessionIdSchema.safeParse(sessionId).success ? (sessionId as KiloSessionId) : undefined;
  }
  return undefined;
}

function getLatestToolActivity(childMessages: StoredMessage[]): string | undefined {
  for (let i = childMessages.length - 1; i >= 0; i--) {
    const msg = childMessages[i];
    if (msg.info.role !== 'assistant') continue;

    for (let j = msg.parts.length - 1; j >= 0; j--) {
      const part = msg.parts[j];
      if (!isToolPart(part)) continue;

      const tool = part.tool;
      let context = getToolInputPath(getToolArguments(part));
      const input = part.state.input;
      if (tool === 'bash') {
        const command = getStringProperty(input, 'command');
        if (command) {
          const firstWord = command.split(/\s+/)[0];
          context = [firstWord.length > 20 ? firstWord.slice(0, 20) + '...' : firstWord, context]
            .filter(Boolean)
            .join(' · ');
        }
      } else if (tool === 'glob' || tool === 'grep') {
        const pattern = getStringProperty(input, 'pattern');
        if (pattern) {
          context = [context, pattern.length > 25 ? pattern.slice(0, 25) + '...' : pattern]
            .filter(Boolean)
            .join(' · ');
        }
      } else if (tool === 'task') {
        const taskDescription = getStringProperty(input, 'description');
        if (taskDescription) {
          context =
            taskDescription.length > 30 ? taskDescription.slice(0, 30) + '...' : taskDescription;
        }
      }

      const label = tool === 'bash' ? 'Shell' : tool.charAt(0).toUpperCase() + tool.slice(1);
      return `${label}${context ? ` ${context}` : ''}${part.state.status === 'error' ? ' (failed)' : ''}`;
    }
  }
  return undefined;
}
