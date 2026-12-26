'use client';

import { MessageBubble } from '@/components/cloud-agent/MessageBubble';
import { MessageErrorBoundary } from '@/components/cloud-agent-next/MessageErrorBoundary';
import type { Message } from '@/components/cloud-agent/types';

export type SessionTraceV1Message = Message & {
  say?: string;
  ask?: string;
  metadata?: Record<string, unknown>;
  partial?: boolean;
};

export function SessionTraceV1Messages({ messages }: { messages: SessionTraceV1Message[] }) {
  return (
    <div className="space-y-2">
      {messages.map((msg, index) => (
        <MessageErrorBoundary key={`${msg.role}-${msg.timestamp}-${index}`}>
          <MessageBubble message={msg} isStreaming={false} />
        </MessageErrorBoundary>
      ))}
    </div>
  );
}
