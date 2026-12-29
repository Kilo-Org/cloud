'use client';

import { memo, useEffect, useRef, useState } from 'react';
import type { UIEvent } from 'react';
import { MessageBubble } from '@/components/cloud-agent/MessageBubble';
import { MessageErrorBoundary } from '@/components/cloud-agent-next/MessageErrorBoundary';
import type { Message } from '@/components/cloud-agent/types';
import {
  computeV1TraceMessageWindow,
  V1_TRACE_ROW_STRIDE,
  V1_TRACE_VIEWPORT_HEIGHT,
} from './SessionTraceV1MessagesWindow';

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
}: {
  message: SessionTraceV1Message;
  index: number;
}) {
  return (
    <MessageErrorBoundary key={getMessageKey(message, index)}>
      <MessageBubble message={message} isStreaming={false} />
    </MessageErrorBoundary>
  );
});

export const SessionTraceV1Messages = memo(function SessionTraceV1Messages({
  messages,
}: {
  messages: SessionTraceV1Message[];
}) {
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(V1_TRACE_VIEWPORT_HEIGHT);
  const scrollContainerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setScrollTop(0);
    const container = scrollContainerRef.current;
    if (!container) return;
    container.scrollTop = 0;
    if (container.clientHeight > 0) {
      setViewportHeight(container.clientHeight);
    }
  }, [messages]);

  const handleScroll = (event: UIEvent<HTMLDivElement>) => {
    setScrollTop(event.currentTarget.scrollTop);
  };

  const { start, end } = computeV1TraceMessageWindow(messages.length, scrollTop, viewportHeight);
  const topSpacerHeight = start * V1_TRACE_ROW_STRIDE;
  const bottomSpacerHeight = Math.max(0, messages.length - end) * V1_TRACE_ROW_STRIDE;

  return (
    <div
      ref={scrollContainerRef}
      data-testid="v1-trace-messages-viewport"
      className="overflow-y-auto"
      style={{ height: V1_TRACE_VIEWPORT_HEIGHT }}
      onScroll={handleScroll}
    >
      <div>
        <div
          aria-hidden="true"
          data-testid="v1-trace-top-spacer"
          style={{ height: topSpacerHeight }}
        />
        {messages.slice(start, end).map((message, offset) => {
          const index = start + offset;
          return (
            <SessionTraceV1MessageRow
              key={getMessageKey(message, index)}
              message={message}
              index={index}
            />
          );
        })}
        <div
          aria-hidden="true"
          data-testid="v1-trace-bottom-spacer"
          style={{ height: bottomSpacerHeight }}
        />
      </div>
    </div>
  );
});

Object.defineProperty(SessionTraceV1Messages, 'name', {
  value: 'SessionTraceV1Messages',
});
