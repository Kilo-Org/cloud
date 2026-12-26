'use client';
import React from 'react';

import { MessagePrimitive } from '@assistant-ui/react';
import { isCompactionPart, type StoredMessage } from '../types';
import { readKiloV1BackgroundTaskResult } from '../shared-transcript-presentation';
import { BackgroundResultCard } from '../BackgroundResultCard';
import { CloudMessage } from './CloudMessage';
import { CloudMessagePartByIndex } from './CloudMessageParts';
import { CloudReadOnlyThread } from './CloudThread';
import { useCloudMessagePresentation } from './cloud-presentation-context';
import { AgentWorkGroup } from './AgentWorkGroup';

const SharedMessage = React.memo(function SharedMessage() {
  const presentation = useCloudMessagePresentation();
  const parts = presentation.parts.map(part => part.source);
  if (presentation.sources[0]?.info.role === 'user') {
    const [part] = parts;
    const result = parts.length === 1 && part ? readKiloV1BackgroundTaskResult(part) : undefined;
    if (!part || !result) return <CloudMessage />;
    return (
      <MessagePrimitive.Root className="py-2" data-message-id={presentation.id}>
        <BackgroundResultCard part={part} result={result} />
      </MessagePrimitive.Root>
    );
  }
  if (parts.some(isCompactionPart)) return <CloudMessage />;
  const segments = presentation.segments;
  if (segments.length === 0) return null;
  return (
    <MessagePrimitive.Root
      className="space-y-2 py-2"
      data-message-id={presentation.id}
      data-message-role="assistant"
    >
      {presentation.messageIds.slice(1).map(id => (
        <span key={id} data-message-id={id} aria-hidden="true" />
      ))}
      {segments.map(segment =>
        segment.type === 'chat' ? (
          <div key={segment.id} className="space-y-2">
            {segment.partIndices.map(partIndex => (
              <CloudMessagePartByIndex key={partIndex} index={partIndex} />
            ))}
          </div>
        ) : (
          <AgentWorkGroup key={segment.id} summary={segment.summary}>
            {segment.partIndices.map(partIndex => (
              <CloudMessagePartByIndex key={partIndex} index={partIndex} />
            ))}
          </AgentWorkGroup>
        )
      )}
    </MessagePrimitive.Root>
  );
});

export const CloudSharedTranscript = React.memo(function CloudSharedTranscript({
  messages,
  unavailable = false,
}: {
  messages: StoredMessage[];
  unavailable?: boolean;
}) {
  if (unavailable)
    return (
      <p className="text-muted-foreground text-sm">
        Couldn&apos;t load this transcript. Refresh the page to try again.
      </p>
    );
  if (messages.length === 0)
    return <p className="text-muted-foreground text-sm">This session has no messages yet.</p>;
  return (
    <CloudReadOnlyThread
      messages={messages}
      groupingMode="consecutive-assistant"
      messageComponent={SharedMessage}
    />
  );
});
