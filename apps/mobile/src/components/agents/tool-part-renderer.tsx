import { type StoredMessage, type ToolPart } from '@kilocode/cloud-agent-sdk';
import { type ReactNode } from 'react';

import { type RemoteMcpToolView } from '@/lib/chat/remote-mcp-state';
import { type SessionModelOption } from '@/lib/hooks/use-session-model-options';

import {
  LiveChildSessionSection,
  type OpenChildSession,
  type RenderPartFn,
} from './child-session-section';
import {
  BashToolCard,
  EditToolCard,
  GenericToolCard,
  GlobToolCard,
  GrepToolCard,
  ListToolCard,
  McpAppToolCard,
  PatchToolCard,
  ReadToolCard,
  SkillToolCard,
  TaskToolCard,
  TodoToolCard,
  WebSearchToolCard,
  WriteToolCard,
} from './tool-cards';
import { partRendersContent } from './message-visibility';
import { SuggestToolCard } from './suggest-tool-card';
import { resolveToolPresentationKind } from './tool-presentation';
import { ToolSummaryTranslationScope } from './tool-summary-translation-scope';

type ToolPartRendererProps = {
  part: ToolPart;
  getChildMessages?: (sessionId: string) => StoredMessage[];
  renderPart?: RenderPartFn;
  onOpenChildSession?: OpenChildSession;
  modelOptions?: SessionModelOption[];
  resolveRemoteMcpView?: (toolName: string) => RemoteMcpToolView | undefined;
};

export function ToolPartRenderer({
  part,
  getChildMessages,
  renderPart,
  onOpenChildSession,
  modelOptions,
  resolveRemoteMcpView,
}: Readonly<ToolPartRendererProps>) {
  if (!partRendersContent(part)) {
    return null;
  }

  if (part.tool === 'task' && getChildMessages && renderPart && onOpenChildSession) {
    // `LiveChildSessionSection` subscribes to the child transcript itself, so
    // the memoized `MessageBubble` above can keep one prop identity across
    // streaming publishes while the card's activity label still updates.
    return (
      <LiveChildSessionSection
        part={part}
        getChildMessages={getChildMessages}
        onOpenChildSession={onOpenChildSession}
        modelOptions={modelOptions}
      />
    );
  }

  const kind = resolveToolPresentationKind(part.tool);
  let card: ReactNode = null;
  switch (kind) {
    case 'read': {
      card = <ReadToolCard part={part} />;
      break;
    }
    case 'edit': {
      card = <EditToolCard part={part} />;
      break;
    }
    case 'write': {
      card = <WriteToolCard part={part} />;
      break;
    }
    case 'bash': {
      card = <BashToolCard part={part} />;
      break;
    }
    case 'glob': {
      card = <GlobToolCard part={part} />;
      break;
    }
    case 'grep': {
      card = <GrepToolCard part={part} />;
      break;
    }
    case 'websearch': {
      card = <WebSearchToolCard part={part} />;
      break;
    }
    case 'list': {
      card = <ListToolCard part={part} />;
      break;
    }
    case 'patch': {
      card = <PatchToolCard part={part} />;
      break;
    }
    case 'todo': {
      card = <TodoToolCard part={part} />;
      break;
    }
    case 'task': {
      card = <TaskToolCard part={part} />;
      break;
    }
    case 'suggest': {
      card = <SuggestToolCard part={part} />;
      break;
    }
    case 'skill': {
      card = <SkillToolCard part={part} />;
      break;
    }
    case 'generic': {
      // A tool whose server attached an MCP Apps view draws that view under its
      // row, once the call has an answer to hand it. Every other tool, and every
      // call still running or failed, keeps the row it has always had.
      const view =
        part.state.status === 'completed' ? resolveRemoteMcpView?.(part.tool) : undefined;
      card =
        view === undefined ? (
          <GenericToolCard part={part} />
        ) : (
          <McpAppToolCard part={part} view={view} />
        );
      break;
    }
    default: {
      const exhaustive: never = kind;
      void exhaustive;
      card = <GenericToolCard part={part} />;
    }
  }

  return <ToolSummaryTranslationScope itemId={part.id}>{card}</ToolSummaryTranslationScope>;
}
