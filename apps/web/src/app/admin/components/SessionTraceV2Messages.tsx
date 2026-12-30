'use client';

import { createContext, memo, useCallback, useContext, useMemo, useRef } from 'react';
import { CloudReadOnlyThread } from '@/components/cloud-agent-next/assistant-ui/CloudThread';
import { CloudMessage } from '@/components/cloud-agent-next/assistant-ui/CloudMessage';
import { useCloudMessagePresentation } from '@/components/cloud-agent-next/assistant-ui/cloud-presentation-context';
import { MessageErrorBoundary } from '@/components/cloud-agent-next/MessageErrorBoundary';
import type { StoredMessage } from '@/components/cloud-agent-next/types';
import { V1_TRACE_VIEWPORT_HEIGHT } from './SessionTraceV1MessagesWindow';
import { useTraceMessageVirtualization } from './useTraceMessageVirtualization';
import type { RegisterRow } from './useTraceMessageVirtualization';

export type GetMessageModelLabel = (message: StoredMessage) => string | null;

type GetRowKey = (message: StoredMessage) => string | undefined;
type GetIsLastMessage = (message: StoredMessage) => boolean;

type V2TraceRowContextValue = {
  getModelLabel: GetMessageModelLabel;
  registerRow: RegisterRow;
  getRowKey: GetRowKey;
  getIsLastMessage: GetIsLastMessage;
};

const V2TraceRowContext = createContext<V2TraceRowContextValue | null>(null);

function useV2TraceRowContext(): V2TraceRowContextValue {
  const context = useContext(V2TraceRowContext);
  if (!context) throw new Error('V2 trace row requires row context');
  return context;
}

function getMessageKey(message: StoredMessage, index: number): string {
  const id = message?.info?.id;
  return `${typeof id === 'string' && id ? id : 'message'}-${index}`;
}

const V2TraceMessage = memo(function V2TraceMessage() {
  const presentation = useCloudMessagePresentation();
  const message = presentation.sources[0];
  const { getModelLabel, registerRow, getRowKey, getIsLastMessage } = useV2TraceRowContext();
  const rowKey = message ? getRowKey(message) : undefined;
  const isLastMessage = message ? getIsLastMessage(message) : false;
  const setRowRef = useCallback(
    (node: HTMLDivElement | null) => {
      if (rowKey) registerRow(rowKey, node);
    },
    [registerRow, rowKey]
  );
  const model = message?.info?.role === 'user' ? getModelLabel(message) : null;

  return (
    <div
      ref={setRowRef}
      data-testid="v2-trace-row"
      className={isLastMessage ? 'space-y-1' : 'space-y-1 pb-2'}
    >
      <MessageErrorBoundary>
        {model && (
          <div className="text-muted-foreground flex items-center gap-2 px-3 text-xs">
            <span className="font-medium">Model:</span>
            <code className="bg-muted rounded px-1 py-0.5 font-mono">{model}</code>
          </div>
        )}
        <CloudMessage />
      </MessageErrorBoundary>
    </div>
  );
});

export const SessionTraceV2Messages = memo(function SessionTraceV2Messages({
  messages,
  getModelLabel,
}: {
  messages: StoredMessage[];
  getModelLabel: GetMessageModelLabel;
}) {
  const { scrollContainerRef, registerRow, layout, handleScroll } = useTraceMessageVirtualization({
    messages,
    getMessageKey,
  });
  const { start, end, topOffset, bottomOffset } = layout;

  const windowMessages = useMemo(() => messages.slice(start, end), [messages, start, end]);
  const windowMessageGroups = useMemo(
    () => windowMessages.map(message => [message]),
    [windowMessages]
  );

  // Build keys only for the mounted window so indexing stays O(window) while
  // the ref-backed lookup keeps a stable function identity for retained rows.
  const rowKeyByMessageRef = useRef<Map<StoredMessage, string> | null>(null);
  const windowRowKeys = useMemo(() => {
    const map = new Map<StoredMessage, string>();
    for (let index = start; index < end; index += 1) {
      const message = messages[index];
      if (!message) continue;
      map.set(message, getMessageKey(message, index));
    }
    return map;
  }, [messages, start, end]);
  rowKeyByMessageRef.current = windowRowKeys;

  const getRowKey = useCallback<GetRowKey>(message => rowKeyByMessageRef.current?.get(message), []);

  const lastMessage = messages[messages.length - 1];
  const getIsLastMessage = useCallback<GetIsLastMessage>(
    message => message === lastMessage,
    [lastMessage]
  );

  const rowContextValue = useMemo<V2TraceRowContextValue>(
    () => ({
      getModelLabel,
      registerRow,
      getRowKey,
      getIsLastMessage,
    }),
    // `messages` must invalidate the context so retained rows re-run `getRowKey`
    // and re-register under their new index keys when the transcript changes.
    // Scroll-window shifts keep `messages` stable, so retained rows still bail.
    [getModelLabel, registerRow, getRowKey, getIsLastMessage, messages]
  );

  const thread = useMemo(
    () => (
      <CloudReadOnlyThread
        messages={windowMessages}
        messageGroups={windowMessageGroups}
        messageComponent={V2TraceMessage}
      />
    ),
    [windowMessages, windowMessageGroups]
  );

  return (
    <div
      ref={scrollContainerRef}
      data-testid="v2-trace-messages-viewport"
      className="overflow-y-auto"
      style={{ height: V1_TRACE_VIEWPORT_HEIGHT, overflowAnchor: 'none' }}
      onScroll={handleScroll}
    >
      {messages.length > 0 && (
        <div>
          <div aria-hidden="true" data-testid="v2-trace-top-spacer" style={{ height: topOffset }} />
          <V2TraceRowContext.Provider value={rowContextValue}>{thread}</V2TraceRowContext.Provider>
          <div
            aria-hidden="true"
            data-testid="v2-trace-bottom-spacer"
            style={{ height: bottomOffset }}
          />
        </div>
      )}
    </div>
  );
});

Object.defineProperty(SessionTraceV2Messages, 'name', {
  value: 'SessionTraceV2Messages',
});
