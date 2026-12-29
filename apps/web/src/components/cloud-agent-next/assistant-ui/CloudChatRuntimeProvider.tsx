'use client';
import React from 'react';

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  AssistantRuntimeProvider,
  useExternalStoreRuntime,
  type AppendMessage,
  type ThreadMessageLike,
} from '@assistant-ui/react';
import { createCloudMessageProjector } from './message-projection';
import {
  cloudRuntimeGates,
  type CloudProjectionInput,
  type CloudThreadState,
} from './presentation-types';

const convertMessage = (message: ThreadMessageLike): ThreadMessageLike => message;

type CloudChatRuntimeProviderProps = {
  active?: boolean;
  projection: CloudProjectionInput;
  state: CloudThreadState;
  onNew: (message: AppendMessage) => Promise<void>;
  onCancel?: () => Promise<void>;
  children: ReactNode;
};

export function CloudChatRuntimeProvider({
  active = true,
  projection,
  state,
  onNew,
  onCancel,
  children,
}: CloudChatRuntimeProviderProps) {
  const [project] = useState(createCloudMessageProjector);
  const {
    messages,
    messageGroups,
    groupingMode,
    presentationMode,
    isStreaming,
    pendingMessages,
    sendingMessageIds,
    preparationByMessageId,
    commitsAfterMessage,
  } = projection;
  const lastVisibleMessagesRef = useRef<readonly ThreadMessageLike[]>([]);
  const projectedMessages = useMemo(() => {
    if (!active) return null;
    const next = project({
      messages,
      messageGroups,
      groupingMode,
      presentationMode,
      isStreaming,
      pendingMessages,
      sendingMessageIds,
      preparationByMessageId,
      commitsAfterMessage,
    }).map(row => row.message);
    const previous = lastVisibleMessagesRef.current;
    if (
      next.length === previous.length &&
      next.every((message, index) => message === previous[index])
    ) {
      return previous;
    }
    return next;
  }, [
    active,
    project,
    messages,
    messageGroups,
    groupingMode,
    presentationMode,
    isStreaming,
    pendingMessages,
    sendingMessageIds,
    preparationByMessageId,
    commitsAfterMessage,
  ]);
  useEffect(() => {
    if (projectedMessages !== null) {
      lastVisibleMessagesRef.current = projectedMessages;
    }
  }, [projectedMessages]);
  // Keep mounted transcript rows stable while other workspace tabs are active.
  const visibleMessages = projectedMessages ?? lastVisibleMessagesRef.current;
  const { canCancel, ...gates } = cloudRuntimeGates(state);
  const runtime = useExternalStoreRuntime({
    ...gates,
    messages: visibleMessages,
    convertMessage,
    onNew,
    ...(canCancel && onCancel ? { onCancel } : {}),
  });
  return <AssistantRuntimeProvider runtime={runtime}>{children}</AssistantRuntimeProvider>;
}
