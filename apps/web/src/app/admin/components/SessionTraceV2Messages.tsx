'use client';

import { useMemo } from 'react';
import { CloudReadOnlyThread } from '@/components/cloud-agent-next/assistant-ui/CloudThread';
import { CloudMessage } from '@/components/cloud-agent-next/assistant-ui/CloudMessage';
import { useCloudMessagePresentation } from '@/components/cloud-agent-next/assistant-ui/cloud-presentation-context';
import { MessageErrorBoundary } from '@/components/cloud-agent-next/MessageErrorBoundary';
import type { StoredMessage } from '@/components/cloud-agent-next/types';

export type GetMessageModelLabel = (message: StoredMessage) => string | null;

function V2TraceMessage({ getModelLabel }: { getModelLabel: GetMessageModelLabel }) {
  const presentation = useCloudMessagePresentation();
  const message = presentation.sources[0];
  const model = message?.info.role === 'user' ? getModelLabel(message) : null;
  return (
    <MessageErrorBoundary>
      <div className="mb-2 space-y-1 last:mb-0">
        {model && (
          <div className="text-muted-foreground flex items-center gap-2 px-3 text-xs">
            <span className="font-medium">Model:</span>
            <code className="bg-muted rounded px-1 py-0.5 font-mono">{model}</code>
          </div>
        )}
        <CloudMessage />
      </div>
    </MessageErrorBoundary>
  );
}

export function SessionTraceV2Messages({
  messages,
  getModelLabel,
}: {
  messages: StoredMessage[];
  getModelLabel: GetMessageModelLabel;
}) {
  const messageGroups = useMemo(() => messages.map(message => [message]), [messages]);
  const TraceMessage = useMemo(() => {
    return function TraceMessage() {
      return <V2TraceMessage getModelLabel={getModelLabel} />;
    };
  }, [getModelLabel]);

  return (
    <div className="space-y-2">
      <CloudReadOnlyThread
        messages={messages}
        messageGroups={messageGroups}
        messageComponent={TraceMessage}
      />
    </div>
  );
}
