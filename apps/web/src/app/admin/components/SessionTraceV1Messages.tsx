'use client';

import { memo, useCallback } from 'react';
import { MessageBubble } from '@/components/cloud-agent/MessageBubble';
import { MessageErrorBoundary } from '@/components/cloud-agent-next/MessageErrorBoundary';
import type { Message } from '@/components/cloud-agent/types';
import { V1_TRACE_VIEWPORT_HEIGHT } from './SessionTraceV1MessagesWindow';
import { useTraceMessageVirtualization } from './useTraceMessageVirtualization';
import type { RegisterRow } from './useTraceMessageVirtualization';

export {
  computeV1TraceMessageWindow,
  V1_TRACE_OVERSCAN,
  V1_TRACE_ROW_STRIDE,
  V1_TRACE_VIEWPORT_HEIGHT,
} from './SessionTraceV1MessagesWindow';
export type { V1TraceMessageWindow } from './SessionTraceV1MessagesWindow';

export type SessionTraceV1Message = Message & {
  say?: string;
  ask?: string;
  metadata?: Record<string, unknown>;
  partial?: boolean;
};

function getMessageKey(message: SessionTraceV1Message, index: number): string {
  return `${message.role}-${message.timestamp}-${index}`;
}

const SessionTraceV1MessageRow = memo(function SessionTraceV1MessageRow({
  message,
  index,
  rowKey,
  registerRow,
}: {
  message: SessionTraceV1Message;
  index: number;
  rowKey: string;
  registerRow: RegisterRow;
}) {
  const setRowRef = useCallback(
    (node: HTMLDivElement | null) => {
      registerRow(rowKey, node);
    },
    [registerRow, rowKey]
  );

  return (
    <div ref={setRowRef} data-testid="v1-trace-row">
      <MessageErrorBoundary key={getMessageKey(message, index)}>
        <MessageBubble message={message} isStreaming={false} />
      </MessageErrorBoundary>
    </div>
  );
});

export const SessionTraceV1Messages = memo(function SessionTraceV1Messages({
  messages,
}: {
  messages: SessionTraceV1Message[];
}) {
  const { scrollContainerRef, registerRow, layout, handleScroll } = useTraceMessageVirtualization({
    messages,
    getMessageKey,
  });
  const { start, end, topOffset, bottomOffset } = layout;

  return (
    <div
      ref={scrollContainerRef}
      data-testid="v1-trace-messages-viewport"
      className="overflow-y-auto"
      style={{ height: V1_TRACE_VIEWPORT_HEIGHT, overflowAnchor: 'none' }}
      onScroll={handleScroll}
    >
      <div>
        <div aria-hidden="true" data-testid="v1-trace-top-spacer" style={{ height: topOffset }} />
        {messages.slice(start, end).map((message, offset) => {
          const index = start + offset;
          const rowKey = getMessageKey(message, index);
          return (
            <SessionTraceV1MessageRow
              key={rowKey}
              message={message}
              index={index}
              rowKey={rowKey}
              registerRow={registerRow}
            />
          );
        })}
        <div
          aria-hidden="true"
          data-testid="v1-trace-bottom-spacer"
          style={{ height: bottomOffset }}
        />
      </div>
    </div>
  );
});

Object.defineProperty(SessionTraceV1Messages, 'name', {
  value: 'SessionTraceV1Messages',
});
