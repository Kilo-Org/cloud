'use client';

import ReactMarkdown from 'react-markdown';
import type { Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { createContext, memo, useContext } from 'react';
import type { ComponentProps, ReactNode } from 'react';
import { CheckCircle2, Wrench, XCircle } from 'lucide-react';
import { TimeAgo } from '@/components/shared/TimeAgo';
import { toSafeHttpUrl } from '@/lib/safe-http-url';
import { isToolAskSubtype } from '@/lib/cloud-agent/message-utils';
import type { CloudMessage } from './legacy-session-types';
import { useHideSessionDollarValues } from './session-dollar-visibility';

type LegacyMessageBubbleProps = {
  message: CloudMessage;
};

/** True inside a markdown link, so a nested image stays plain text. */
const InsideLinkContext = createContext(false);

function MarkdownLink({ href, children }: { href?: string; children?: ReactNode }) {
  const safeHref = toSafeHttpUrl(href);
  if (!safeHref) {
    return <>{children}</>;
  }
  return (
    <InsideLinkContext value={true}>
      <a href={safeHref} target="_blank" rel="noopener noreferrer">
        {children}
      </a>
    </InsideLinkContext>
  );
}

/** An image source renders as a link, or as its label when a surrounding link already wraps it. */
function MarkdownImage({ src, alt }: ComponentProps<'img'>) {
  const insideLink = useContext(InsideLinkContext);
  const label = alt || 'Image';
  if (insideLink) {
    return <>{label}</>;
  }
  return <MarkdownLink href={typeof src === 'string' ? src : undefined}>{label}</MarkdownLink>;
}

const markdownComponents: Components = {
  a: MarkdownLink,
  img: MarkdownImage,
};

function ToolSummary({ message }: { message: CloudMessage }) {
  const { ask, metadata } = message;

  let toolName: string | undefined;
  if (ask === 'tool') {
    toolName = metadata?.tool as string | undefined;
  } else if (ask === 'command') {
    toolName = metadata?.command as string | undefined;
  } else if (ask === 'use_mcp_tool') {
    const server = metadata?.server_name as string | undefined;
    const tool = metadata?.tool_name as string | undefined;
    toolName = server && tool ? `${server}/${tool}` : (tool ?? server);
  }

  const approved = metadata?.approved;

  return (
    <div className="text-muted-foreground flex items-center gap-1.5 text-sm">
      <Wrench className="h-3.5 w-3.5 shrink-0" />
      <span>{toolName || 'Tool execution'}</span>
      {approved === true && <CheckCircle2 className="h-3.5 w-3.5 text-green-500" />}
      {approved === false && <XCircle className="h-3.5 w-3.5 text-red-500" />}
    </div>
  );
}

function ApiRequestSummary({ message }: { message: CloudMessage }) {
  const hideDollarValues = useHideSessionDollarValues();
  const cost = message.metadata?.cost as number | undefined;
  const label =
    cost != null && !message.partial && !hideDollarValues
      ? `API Request · $${cost.toFixed(4)}`
      : 'API Request';

  return <div className="text-muted-foreground text-xs">{label}</div>;
}

function CommandOutput({ content }: { content: string }) {
  return (
    <pre className="bg-muted max-h-64 overflow-x-auto overflow-y-auto rounded p-3 text-xs">
      <code>{content}</code>
    </pre>
  );
}

function MarkdownContent({ content }: { content: string }) {
  return (
    <div className="prose prose-sm dark:prose-invert max-w-none">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={markdownComponents}
        urlTransform={toSafeHttpUrl}
      >
        {content}
      </ReactMarkdown>
    </div>
  );
}

function AssistantContent({ message }: { message: CloudMessage }) {
  const content = message.text || message.content || '';
  const { ask, say } = message;

  if (isToolAskSubtype(ask)) {
    return <ToolSummary message={message} />;
  }

  if (say === 'api_req_started') {
    return <ApiRequestSummary message={message} />;
  }

  if (say === 'command_output') {
    return <CommandOutput content={content} />;
  }

  // completion_result, text, or any other say value
  return <MarkdownContent content={content} />;
}

export const LegacyMessageBubble = memo(function LegacyMessageBubble({
  message,
}: LegacyMessageBubbleProps) {
  if (message.type === 'user') {
    const content = message.text || message.content || '';
    return (
      <div className="group/msg flex flex-col items-end py-2">
        <div className="bg-primary text-primary-foreground rounded-2xl px-4 py-2">
          <p className="whitespace-pre-wrap">{content}</p>
        </div>
        <TimeAgo
          timestamp={message.ts}
          className="text-muted-foreground/50 mt-1 text-xs opacity-0 transition-opacity group-hover/msg:opacity-100"
        />
      </div>
    );
  }

  // assistant or system
  return (
    <div className="group/msg py-2">
      <div className="mb-1 opacity-0 transition-opacity group-hover/msg:opacity-100">
        <TimeAgo timestamp={message.ts} className="text-muted-foreground/50 text-xs" />
      </div>
      <AssistantContent message={message} />
    </div>
  );
});
