'use client';

import React, { Component, Suspense, lazy, useEffect, useState, type ReactNode } from 'react';
import { isCompactionSummaryPart } from '@kilocode/cloud-agent-sdk/kilo2-source-messages';
import { parseChildSessionCallbackPrompt } from '@kilocode/worker-utils/cloud-agent-child-callback';
import { AgentWorkGroup } from '@/components/cloud-agent-next/assistant-ui/AgentWorkGroup';
import { BackgroundResultCard } from '@/components/cloud-agent-next/BackgroundResultCard';
import {
  FilePartRenderer,
  TextPartRenderer,
} from '@/components/cloud-agent-next/chat-part-content';
import { ChildSessionCallbackCard } from '@/components/cloud-agent-next/ChildSessionCallbackCard';
import { CompactionSummary } from '@/components/cloud-agent-next/CompactionSummary';
import { MessageErrorBoundary } from '@/components/cloud-agent-next/MessageErrorBoundary';
import {
  CompactionSeparator,
  InlineFileAttachment,
  InlineImageAttachmentCount,
  TextWithLinks,
  getUserTextContent,
} from '@/components/cloud-agent-next/message-content';
import {
  getAssistantErrorMessage,
  isAssistantInterruptError,
} from '@/components/cloud-agent-next/message-error';
import { getVisibleAssistantParts } from '@/components/cloud-agent-next/message-presentation';
import { RuntimeContinuationCard } from '@/components/cloud-agent-next/RuntimeContinuationCard';
import { parseRuntimeContinuation } from '@/components/cloud-agent-next/runtime-continuation';
import { scheduledTaskTitle } from '@/components/cloud-agent-next/scheduled-task-title';
import {
  groupAssistantParts,
  groupConsecutiveAssistantMessages,
  readKiloV1BackgroundTaskResult,
} from '@/components/cloud-agent-next/shared-transcript-presentation';
import {
  isAssistantMessage,
  isCompactionPart,
  isFilePart,
  isTextPart,
  type Part,
  type StoredMessage,
} from '@/components/cloud-agent-next/types';
import { parseWorktreeReviewMessage } from '@/components/cloud-agent-next/worktree-review';
import { WorktreeReviewMessageCard } from '@/components/cloud-agent-next/WorktreeReviewMessageCard';
import { CopyMessageButton } from '@/components/shared/CopyMessageButton';
import { TimeAgo } from '@/components/shared/TimeAgo';
import { cn } from '@/lib/utils';

const LazyTranscriptDetails = lazy(() => import('./shared-transcript-details'));

class TranscriptDetailsErrorBoundary extends Component<
  { children: ReactNode },
  { failed: boolean }
> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    if (this.state.failed) {
      return (
        <p role="alert" className="text-destructive px-2 py-1 text-xs">
          Couldn&apos;t load agent work details.
        </p>
      );
    }
    return this.props.children;
  }
}

function inputRecord(part: Extract<Part, { type: 'tool' }>): Record<string, unknown> {
  const input = part.state.input;
  return input && typeof input === 'object' ? (input as Record<string, unknown>) : {};
}

function StaticTranscriptDetailFallback({ part }: { part: Part }) {
  switch (part.type) {
    case 'reasoning': {
      const text = part.text.trim();
      return text ? (
        <div className="text-muted-foreground text-xs whitespace-pre-wrap">
          <span hidden data-scroll-anchor={part.id} />
          {text}
        </div>
      ) : null;
    }
    case 'subtask':
      return (
        <div className="bg-muted/30 border-muted rounded-md border px-3 py-2 text-xs">
          <span hidden data-scroll-anchor={part.id} />
          <p className="font-medium">Subtask{part.agent ? `: ${part.agent}` : ''}</p>
          {part.description && <p className="text-muted-foreground mt-1">{part.description}</p>}
          {part.prompt && (
            <p className="text-muted-foreground mt-1">
              Prompt: {part.prompt.length > 100 ? `${part.prompt.slice(0, 100)}...` : part.prompt}
            </p>
          )}
        </div>
      );
    case 'tool': {
      const title = scheduledTaskTitle(part.tool, inputRecord(part)) ?? part.tool;
      return (
        <div className="text-muted-foreground text-xs">
          <span hidden data-scroll-anchor={part.id} />
          {title}
        </div>
      );
    }
    case 'text':
    case 'file':
      return <SharedChatPart part={part} />;
    case 'step-start':
    case 'step-finish':
    case 'patch':
      return null;
    default:
      return (
        <div className="text-muted-foreground text-xs">
          Unknown part type: {(part as { type: string }).type}
        </div>
      );
  }
}

function TranscriptDetailsFallback({ parts }: { parts: Part[] }) {
  return (
    <div className="space-y-1 px-2 py-1">
      {parts.map(part => (
        <StaticTranscriptDetailFallback key={part.id} part={part} />
      ))}
    </div>
  );
}

function LazyTranscriptDetailsRegion({
  parts,
  deferUntilClient = false,
}: {
  parts: Part[];
  deferUntilClient?: boolean;
}) {
  if (deferUntilClient) return <DeferredTranscriptDetails parts={parts} />;
  return (
    <TranscriptDetailsErrorBoundary>
      <Suspense fallback={<TranscriptDetailsFallback parts={parts} />}>
        <LazyTranscriptDetails parts={parts} />
      </Suspense>
    </TranscriptDetailsErrorBoundary>
  );
}

function DeferredTranscriptDetails({ parts }: { parts: Part[] }) {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    setReady(true);
  }, []);
  if (!ready) return <TranscriptDetailsFallback parts={parts} />;
  return <LazyTranscriptDetailsRegion parts={parts} />;
}

function SharedChatPart({ part }: { part: Part }) {
  if (!isTextPart(part) && !isFilePart(part)) return null;
  return (
    <MessageErrorBoundary
      fallback={<p className="text-destructive text-xs">Failed to render content</p>}
    >
      <span hidden data-scroll-anchor={part.id} />
      {isTextPart(part) ? (
        <TextPartRenderer text={part.text} isStreaming={false} />
      ) : (
        <FilePartRenderer part={part} />
      )}
    </MessageErrorBoundary>
  );
}

function CompactionParts({ parts }: { parts: Part[] }) {
  const runs: Array<{ kind: 'inline' | 'detail'; parts: Part[] }> = [];
  for (const part of parts) {
    const kind = isTextPart(part) || isFilePart(part) ? 'inline' : 'detail';
    const previous = runs.at(-1);
    if (previous?.kind === kind) previous.parts.push(part);
    else runs.push({ kind, parts: [part] });
  }
  return (
    <>
      {runs.map((run, index) =>
        run.kind === 'inline' ? (
          <React.Fragment key={run.parts[0]?.id ?? `inline-${index}`}>
            {run.parts.map(part => (
              <SharedChatPart key={part.id} part={part} />
            ))}
          </React.Fragment>
        ) : (
          <LazyTranscriptDetailsRegion
            key={run.parts[0]?.id ?? `detail-${index}`}
            parts={run.parts}
            deferUntilClient
          />
        )
      )}
    </>
  );
}

function SharedUserMessage({
  messageIds,
  sources,
  parts,
  isolated,
}: {
  messageIds: readonly string[];
  sources: readonly StoredMessage[];
  parts: Part[];
  isolated: boolean;
}) {
  const first = sources[0];
  const last = sources.at(-1);
  if (!first || !last) return null;
  const isUnconfirmed = 'synthetic' in first.info && first.info.synthetic === true;
  const userText = getUserTextContent(parts);
  const review = isolated ? parseWorktreeReviewMessage(userText) : null;
  const callback = isolated ? parseChildSessionCallbackPrompt(userText) : null;
  const continuation = isolated && !isUnconfirmed ? parseRuntimeContinuation(parts) : null;
  const userCopyText = callback ? (callback.result ?? callback.errorMessage) : userText;
  const files = parts.filter(isFilePart);
  const imageCount = files.filter(part => part.mime.startsWith('image/')).length;

  return (
    <div
      data-message-id={first.info.id}
      data-message-role="user"
      className="group/msg flex flex-col items-end py-2"
    >
      {messageIds.slice(1).map(id => (
        <span key={id} data-message-id={id} aria-hidden="true" />
      ))}
      <div
        className={cn(
          'relative max-w-[95%] sm:max-w-[85%] md:max-w-[80%]',
          callback || continuation
            ? 'w-full'
            : 'bg-primary text-primary-foreground rounded-md px-3 py-2'
        )}
      >
        {callback ? (
          <ChildSessionCallbackCard callback={callback} />
        ) : review ? (
          <WorktreeReviewMessageCard review={review} />
        ) : continuation ? (
          <RuntimeContinuationCard continuation={continuation} />
        ) : (
          userText && (
            <p className="overflow-wrap-anywhere text-sm leading-relaxed wrap-break-word whitespace-pre-wrap">
              <TextWithLinks text={userText} />
            </p>
          )
        )}
        {imageCount > 0 && <InlineImageAttachmentCount count={imageCount} />}
        {files
          .filter(part => !part.mime.startsWith('image/'))
          .map(part => (
            <InlineFileAttachment key={part.id} part={part} />
          ))}
      </div>
      <div className="mt-1 flex items-center gap-2 opacity-0 transition-opacity group-focus-within/msg:opacity-100 group-hover/msg:opacity-100">
        {userCopyText && <CopyMessageButton getText={() => userCopyText} />}
        <TimeAgo timestamp={last.info.time.created} className="text-muted-foreground/70 text-xs" />
      </div>
    </div>
  );
}

function SharedMessage({ sources }: { sources: StoredMessage[] }) {
  const first = sources[0];
  const last = sources.at(-1);
  if (!first || !last) return null;
  const messageIds = sources.map(source => source.info.id);
  const parts = sources.flatMap(source => source.parts);
  const isUser = first.info.role === 'user';
  const isolated = sources.length === 1;

  if (isUser && isolated) {
    const [part] = parts;
    const result = parts.length === 1 && part ? readKiloV1BackgroundTaskResult(part) : undefined;
    if (part && result) {
      return (
        <div className="py-2" data-message-id={first.info.id}>
          <BackgroundResultCard part={part} result={result} />
        </div>
      );
    }
  }

  const compaction = parts.find(isCompactionPart);
  if (compaction) {
    const compactionSummary = parts.find(isCompactionSummaryPart);
    const error = isAssistantMessage(last.info) ? last.info.error : undefined;
    const interrupted = error != null && isAssistantInterruptError(error);
    const errorMessage =
      error != null && !interrupted ? getAssistantErrorMessage(error) : undefined;
    const status = interrupted
      ? 'interrupted'
      : error != null
        ? 'failed'
        : last.info.role === 'assistant' && last.info.time.completed === undefined
          ? 'interrupted'
          : 'completed';
    const visible = isAssistantMessage(first.info) ? getVisibleAssistantParts(parts) : parts;
    const remaining = visible.filter(
      part => !isCompactionPart(part) && !isCompactionSummaryPart(part)
    );
    return (
      <div data-message-id={first.info.id} data-message-role={first.info.role}>
        {messageIds.slice(1).map(id => (
          <span key={id} data-message-id={id} aria-hidden="true" />
        ))}
        <CompactionSeparator
          compactionPart={compaction}
          timestamp={last.info.time.created}
          status={status}
        />
        {last.info.role === 'assistant' && last.info.time.completed !== undefined && !error && (
          <CompactionSummary text={compactionSummary?.text} />
        )}
        {errorMessage && errorMessage !== 'Context compaction failed' && (
          <p className="text-destructive text-sm">{errorMessage}</p>
        )}
        <CompactionParts parts={remaining} />
      </div>
    );
  }

  if (isUser) {
    return (
      <SharedUserMessage
        messageIds={messageIds}
        sources={sources}
        parts={parts}
        isolated={isolated}
      />
    );
  }

  const visible = getVisibleAssistantParts(parts);
  const segments = groupAssistantParts(visible, 'shared', false);
  if (segments.length === 0) return null;
  return (
    <div className="space-y-2 py-2" data-message-id={first.info.id} data-message-role="assistant">
      {messageIds.slice(1).map(id => (
        <span key={id} data-message-id={id} aria-hidden="true" />
      ))}
      {segments.map((segment, index) => {
        const key = segment.parts[0]?.id ?? `${first.info.id}:${index}`;
        if (segment.type === 'chat') {
          return (
            <div key={key} className="space-y-2">
              {segment.parts.map(part => (
                <SharedChatPart key={part.id} part={part} />
              ))}
            </div>
          );
        }
        return (
          <AgentWorkGroup key={key} summary={segment.summary}>
            <LazyTranscriptDetailsRegion parts={segment.parts} />
          </AgentWorkGroup>
        );
      })}
    </div>
  );
}

export const SharedSessionTranscript = React.memo(function SharedSessionTranscript({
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
  const groups = groupConsecutiveAssistantMessages(messages);
  return (
    <div>
      {groups.map((group, index) => (
        <MessageErrorBoundary key={group[0]?.info.id ?? `group-${index}`}>
          <SharedMessage sources={group} />
        </MessageErrorBoundary>
      ))}
    </div>
  );
});
