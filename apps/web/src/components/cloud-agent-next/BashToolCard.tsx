import { cloudAgentFileLabel } from '@kilocode/app-shared/cloud-agent';
import {
  CLOUD_AGENT_PATH_ID_PREFIX_PATTERN,
  CLOUD_AGENT_WORKSPACE_KIND_PATTERN,
} from '@kilocode/session-ingest-contracts';
import { memo, useMemo } from 'react';
import { Terminal } from 'lucide-react';
import type { ToolPart, ToolState } from './types';
import { ToolCardShell } from './ToolCardShell';
import { ToolCodeBlock } from './ToolOutput';
import { normalizeTerminalOutput } from './normalize-terminal-output';
import { useStickToBottom } from './hooks/useStickToBottom';

type BashToolCardProps = {
  toolPart: ToolPart;
};

const WORKSPACE_PATH_PATTERN = new RegExp(
  String.raw`\/workspace\/(?:app(?![A-Za-z0-9._-])|(?:[^/\s]+\/)?[^/\s]+\/` +
    CLOUD_AGENT_WORKSPACE_KIND_PATTERN +
    String.raw`\/` +
    CLOUD_AGENT_PATH_ID_PREFIX_PATTERN +
    String.raw`[^/\s]+)`,
  'g'
);
const STREAMING_OUTPUT_WINDOW_CLASS = 'max-h-24';

function getCommandPreview(command: string): string {
  const normalized = command.replace(WORKSPACE_PATH_PATTERN, '.');
  const firstLine = normalized.split('\n')[0] || normalized;
  return firstLine.length > 60 ? firstLine.slice(0, 57) + '...' : firstLine;
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

type BashToolCardBodyProps = {
  status: ToolState['status'];
  command: string;
  cwd: string | undefined;
  rawOutput: string;
  error: string | undefined;
};

function BashToolCardBody({ status, command, cwd, rawOutput, error }: BashToolCardBodyProps) {
  const output = useMemo(() => normalizeTerminalOutput(rawOutput), [rawOutput]);
  const outputScroll = useStickToBottom<HTMLPreElement>(output);
  const hasOutput = useMemo(() => Boolean(output.trim()), [output]);
  const normalizedError = useMemo(
    () => (error === undefined ? undefined : normalizeTerminalOutput(error)),
    [error]
  );
  const hasOutputStreaming = status === 'running' && hasOutput;

  return (
    <>
      {command && (
        <ToolCodeBlock
          content={command}
          label="Command"
          compact
          icon={<Terminal className="size-3.5" />}
        />
      )}
      {cwd && (
        <div className="text-muted-foreground font-mono text-xs [overflow-wrap:anywhere]">
          cwd: {cloudAgentFileLabel(cwd)}
        </div>
      )}
      {hasOutput ? (
        <ToolCodeBlock
          content={output}
          label="Output"
          compact
          isStreaming={status === 'running'}
          maxHeightClassName={hasOutputStreaming ? STREAMING_OUTPUT_WINDOW_CLASS : undefined}
          scrollRef={hasOutputStreaming ? outputScroll.ref : undefined}
          onScroll={hasOutputStreaming ? outputScroll.onScroll : undefined}
        />
      ) : null}
      {status === 'completed' && !hasOutput && (
        <div className="text-muted-foreground text-xs">Command completed with no output.</div>
      )}
      {status === 'error' && normalizedError !== undefined && (
        <ToolCodeBlock
          content={normalizedError}
          label="Error"
          className="[&_pre]:text-destructive"
        />
      )}
      {status === 'running' && !hasOutput && (
        <div className="text-muted-foreground text-xs">Waiting for output...</div>
      )}
      {status === 'pending' && (
        <div className="text-muted-foreground text-xs">Waiting to execute...</div>
      )}
    </>
  );
}

export const BashToolCard = memo(function BashToolCard({ toolPart }: BashToolCardProps) {
  const state = toolPart.state;
  const input = state.input;
  const metadata = state.status === 'pending' ? undefined : state.metadata;
  const command = text(input.command) ?? text(metadata?.command) ?? '';
  const description = text(input.description) ?? text(metadata?.description);
  const cwd = text(input.workdir);
  const rawOutput =
    state.status === 'completed'
      ? state.output
      : state.status === 'running' && typeof metadata?.output === 'string'
        ? metadata.output
        : '';
  const error = state.status === 'error' ? state.error : undefined;
  const commandPreview = useMemo(() => getCommandPreview(command), [command]);

  return (
    <ToolCardShell
      icon={Terminal}
      title="Shell"
      subtitle={description ?? commandPreview}
      status={state.status}
    >
      <BashToolCardBody
        status={state.status}
        command={command}
        cwd={cwd}
        rawOutput={rawOutput}
        error={error}
      />
    </ToolCardShell>
  );
});
