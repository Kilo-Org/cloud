'use client';

import React from 'react';
import { CloudToolRenderer } from '@/components/cloud-agent-next/assistant-ui/CloudToolRenderer';
import {
  CloudPresentationContext,
  type CloudPresentationActions,
} from '@/components/cloud-agent-next/assistant-ui/cloud-presentation-context';
import {
  FilePartRenderer,
  TextPartRenderer,
} from '@/components/cloud-agent-next/chat-part-content';
import { MessageErrorBoundary } from '@/components/cloud-agent-next/MessageErrorBoundary';
import {
  ReasoningPartRenderer,
  SubtaskPartRenderer,
  UnknownPartRenderer,
} from '@/components/cloud-agent-next/part-content';
import type { Part } from '@/components/cloud-agent-next/types';

const historicalReadOnlyActions: CloudPresentationActions = {
  depth: 0,
  presentationMode: 'historical',
  renderChildTranscript: () => null,
};

function SharedTranscriptDetailPart({ part }: { part: Part }) {
  switch (part.type) {
    case 'text':
      return <TextPartRenderer text={part.text} isStreaming={false} />;
    case 'reasoning':
      return <ReasoningPartRenderer part={part} isStreaming={false} />;
    case 'file':
      return <FilePartRenderer part={part} />;
    case 'subtask':
      return <SubtaskPartRenderer part={part} />;
    case 'tool':
      return <CloudToolRenderer part={part} />;
    case 'step-start':
    case 'step-finish':
    case 'patch':
      return null;
    default:
      return <UnknownPartRenderer part={part} />;
  }
}

export default function SharedTranscriptDetails({ parts }: { parts: Part[] }) {
  return (
    <CloudPresentationContext.Provider value={historicalReadOnlyActions}>
      {parts.map(part => (
        <MessageErrorBoundary
          key={part.id}
          fallback={
            <p className="text-destructive text-xs">
              {part.type === 'tool' ? 'Failed to render tool' : 'Failed to render content'}
            </p>
          }
        >
          <span hidden data-scroll-anchor={part.id} />
          <SharedTranscriptDetailPart part={part} />
        </MessageErrorBoundary>
      ))}
    </CloudPresentationContext.Provider>
  );
}
