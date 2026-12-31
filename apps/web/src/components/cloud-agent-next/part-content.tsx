'use client';

import { memo } from 'react';
import { Brain, Loader2 } from 'lucide-react';
import { ToolCardShell } from './ToolCardShell';
import { BackgroundResultCard } from './BackgroundResultCard';
import { readBackgroundResult } from '@kilocode/cloud-agent-sdk/background-result';
import { ToolPartDetailBoundary } from './ToolPartDetail';
import { ReadToolCard } from './ReadToolCard';
import { EditToolCard } from './EditToolCard';
import { WriteToolCard } from './WriteToolCard';
import { BashToolCard } from './BashToolCard';
import { BackgroundProcessToolCard } from './BackgroundProcessToolCard';
import { ScheduledTaskToolCard } from './ScheduledTaskToolCard';
import { ApplyPatchToolCard } from './ApplyPatchToolCard';
import { WebFetchToolCard } from './WebFetchToolCard';
import { ToolErrorCard } from './ToolErrorCard';
import { getToolArguments, getToolInputPath } from './toolCardUtils';
import { readApplyPatchInputPaths } from './toolDiffUtils';
import { isApplyPatchToolName } from '@kilocode/session-ingest-contracts';
import { cloudAgentFileLabel } from '@kilocode/app-shared/cloud-agent';
import { ToolMarkdown } from './ToolOutput';
import { shouldRenderToolPart } from './message-presentation';
import {
  getReasoningHeader,
  getReasoningPresentation,
  getReasoningSummary,
} from './reasoning-presentation';
import { GlobToolCard } from './GlobToolCard';
import { GrepToolCard } from './GrepToolCard';
import { WebSearchToolCard } from './WebSearchToolCard';
import { ListToolCard } from './ListToolCard';
import { GenericToolCard } from './GenericToolCard';
import { TodoWriteToolCard } from './TodoWriteToolCard';
import { QuestionToolStatus } from './QuestionToolStatus';
import { SuggestToolCard } from './SuggestToolCard';
import { SkillToolCard } from './SkillToolCard';
import type { Part } from './types';
import { shouldRenderReasoningPart, isPartStreaming } from './types';

/**
 * Check if a tool part has enough input data to render.
 * During streaming, parts may arrive with incomplete input.
 * Returns true if the tool can be rendered, false if we should show a loading state.
 */
function hasRequiredInput(part: Extract<Part, { type: 'tool' }>): boolean {
  const input = part.state.input;
  if (!input || typeof input !== 'object') return false;

  switch (part.tool) {
    case 'read':
    case 'edit':
    case 'write':
      return typeof input.filePath === 'string' && input.filePath.length > 0;
    case 'bash':
      return typeof input.command === 'string' && input.command.length > 0;
    case 'glob':
    case 'grep':
      return typeof input.pattern === 'string' && input.pattern.length > 0;
    case 'websearch':
    case 'codesearch':
      return typeof input.query === 'string' && input.query.length > 0;
    case 'webfetch':
      return typeof input.url === 'string' && input.url.length > 0;
    case 'list':
      return typeof input.path === 'string' && input.path.length > 0;
    case 'mcp':
      return (
        typeof input.server_name === 'string' &&
        input.server_name.length > 0 &&
        typeof input.tool_name === 'string' &&
        input.tool_name.length > 0
      );
    case 'task':
    case 'todowrite':
    case 'question':
    case 'suggest':
    case 'skill':
    case 'cancel_wakeup':
    case 'cron_list':
      // These tools can render without specific input or handle empty arrays gracefully
      return true;
    case 'schedule_wakeup':
    case 'cron_create':
      return typeof input.prompt === 'string' && input.prompt.length > 0;
    case 'cron_delete':
      return typeof input.id === 'string' && input.id.length > 0;
    default:
      // For unknown tools, assume they can render if they have any input
      return Object.keys(input).length > 0;
  }
}

function StreamingToolPlaceholder({ toolName }: { toolName: string }) {
  return (
    <div className="text-muted-foreground flex min-h-6 items-center gap-2 px-2 py-1 text-xs">
      <Loader2 className="size-3.5 shrink-0 animate-spin motion-reduce:animate-none" />
      <span>
        {toolName}
        <span className="animate-pulse">...</span>
      </span>
    </div>
  );
}

export const ToolPartRenderer = memo(function ToolPartRenderer({
  part,
}: {
  part: Extract<Part, { type: 'tool' }>;
}) {
  if (!shouldRenderToolPart(part)) return null;
  return <ToolPartDetailBoundary part={part}>{renderToolPart}</ToolPartDetailBoundary>;
});

function renderToolPart(part: Extract<Part, { type: 'tool' }>) {
  return <ToolPartCard part={part} />;
}

function ToolPartCard({ part }: { part: Extract<Part, { type: 'tool' }> }) {
  const backgroundResult = readBackgroundResult(part);
  if (backgroundResult) return <BackgroundResultCard part={part} result={backgroundResult} />;
  if (
    part.state.status === 'error' &&
    !['question', 'suggest', 'chart', 'permission'].includes(part.tool)
  ) {
    return (
      <ToolErrorCard
        toolName={part.tool}
        error={part.state.error}
        context={
          isApplyPatchToolName(part.tool)
            ? readApplyPatchInputPaths(part.state.input?.patchText)
                .map(cloudAgentFileLabel)
                .join(', ')
            : getToolInputPath(getToolArguments(part))
        }
      />
    );
  }

  if (
    (part.state.status === 'pending' || part.state.status === 'running') &&
    !hasRequiredInput(part)
  ) {
    return <StreamingToolPlaceholder toolName={part.tool} />;
  }

  switch (part.tool) {
    case 'read':
      return <ReadToolCard toolPart={part} />;
    case 'edit':
      return <EditToolCard toolPart={part} />;
    case 'write':
      return <WriteToolCard toolPart={part} />;
    case 'apply_patch':
      return <ApplyPatchToolCard toolPart={part} />;
    case 'bash':
      return <BashToolCard toolPart={part} />;
    case 'background_process':
      return <BackgroundProcessToolCard toolPart={part} />;
    case 'schedule_wakeup':
    case 'cancel_wakeup':
    case 'cron_create':
    case 'cron_list':
    case 'cron_delete':
      return <ScheduledTaskToolCard toolPart={part} />;
    case 'glob':
      return <GlobToolCard toolPart={part} />;
    case 'grep':
      return <GrepToolCard toolPart={part} />;
    case 'webfetch':
      return <WebFetchToolCard toolPart={part} />;
    case 'websearch':
    case 'codesearch':
      return <WebSearchToolCard toolPart={part} />;
    case 'list':
      return <ListToolCard toolPart={part} />;
    case 'todowrite':
      return <TodoWriteToolCard toolPart={part} />;
    case 'question':
      return <QuestionToolStatus toolPart={part} />;
    case 'suggest':
      return <SuggestToolCard toolPart={part} />;
    case 'skill':
      return <SkillToolCard toolPart={part} />;
    default:
      return <GenericToolCard toolPart={part} />;
  }
}

const REASONING_BODY_CLASS = 'text-muted-foreground max-h-64';

function ReasoningBody({ text, streaming }: { text: string; streaming: boolean }) {
  const { body } = getReasoningPresentation(text);
  if (!body) return null;
  return <ToolMarkdown content={body} className={REASONING_BODY_CLASS} streaming={streaming} />;
}

/**
 * Renders a ReasoningPart as a collapsible card matching tool card visual language
 */
export const ReasoningPartRenderer = memo(function ReasoningPartRenderer({
  part,
  isStreaming,
}: {
  part: Extract<Part, { type: 'reasoning' }>;
  isStreaming?: boolean;
}) {
  const streaming = (isStreaming ?? true) && isPartStreaming(part);

  if (!shouldRenderReasoningPart(part)) {
    return null;
  }

  const { title, hasBody } = getReasoningSummary(part.text);
  if (!title && !hasBody) return null;
  const header = getReasoningHeader(title, part.time, streaming);

  if (!hasBody) {
    return (
      <div className="text-muted-foreground flex min-h-6 items-center gap-2 px-2 py-1 text-xs">
        {streaming ? (
          <Loader2 className="size-3.5 shrink-0 animate-spin motion-reduce:animate-none" />
        ) : (
          <Brain className="size-3.5 shrink-0" />
        )}
        <span className="min-w-0 truncate" title={header}>
          {header}
        </span>
      </div>
    );
  }

  return (
    <ToolCardShell icon={Brain} title={header} status={streaming ? 'running' : 'completed'}>
      <ReasoningBody text={part.text} streaming={streaming} />
    </ToolCardShell>
  );
});

export function SubtaskPartRenderer({ part }: { part: Extract<Part, { type: 'subtask' }> }) {
  return (
    <div className="bg-muted/30 border-muted my-2 rounded-md border px-3 py-2">
      <div className="flex items-center gap-2">
        <div className="bg-primary/20 text-primary rounded px-2 py-0.5 text-xs font-medium">
          Subtask
        </div>
        <span className="text-sm font-medium">{part.agent}</span>
      </div>
      {part.description && <p className="text-muted-foreground mt-1 text-sm">{part.description}</p>}
      {part.prompt && (
        <div className="text-muted-foreground border-muted/50 mt-2 border-t pt-2 text-xs">
          <span className="font-medium">Prompt: </span>
          {part.prompt.length > 100 ? `${part.prompt.slice(0, 100)}...` : part.prompt}
        </div>
      )}
    </div>
  );
}

/**
 * Renders unknown part types with a graceful fallback
 */
export function UnknownPartRenderer({ part }: { part: Part }) {
  return (
    <div className="bg-muted/20 border-muted/50 my-2 rounded-md border px-3 py-2">
      <div className="text-muted-foreground text-xs">
        Unknown part type: {(part as { type: string }).type}
      </div>
    </div>
  );
}
