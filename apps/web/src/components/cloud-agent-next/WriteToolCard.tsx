import { memo, useMemo } from 'react';
import { FilePlus } from 'lucide-react';
import { cloudAgentFileLabel } from '@kilocode/app-shared/cloud-agent';
import { ToolCardShell } from './ToolCardShell';
import { ToolDiagnostics, ToolDiff, ToolDiffStats, ToolFilePath } from './ToolDiff';
import { ToolCodeBlock } from './ToolOutput';
import { getUnifiedPatch, readFileToolMetadata } from './toolDiffUtils';
import type { ToolPart } from './types';

type WriteToolCardProps = {
  toolPart: ToolPart;
};

export const WriteToolCard = memo(function WriteToolCard({ toolPart }: WriteToolCardProps) {
  const state = toolPart.state;
  const input = state.input;
  const rawMetadata = state.status === 'pending' ? undefined : state.metadata;
  const metadata = useMemo(() => readFileToolMetadata(rawMetadata), [rawMetadata]);
  const metadataFilePath = metadata.filediff?.file;
  const filePath = useMemo(
    () =>
      [metadataFilePath, input.filePath].find(
        (path): path is string =>
          typeof path === 'string' && path.trim().length > 0 && cloudAgentFileLabel(path) !== '.'
      ) ?? metadataFilePath,
    [metadataFilePath, input.filePath]
  );
  const displayFilePath = filePath ? cloudAgentFileLabel(filePath) : undefined;
  const content = typeof input.content === 'string' ? input.content : undefined;
  const metadataPatch = metadata.filediff?.patch;
  const patch = useMemo(() => getUnifiedPatch(metadataPatch), [metadataPatch]);
  const error = state.status === 'error' ? state.error : undefined;

  return (
    <ToolCardShell
      icon={FilePlus}
      title="Write"
      subtitle={displayFilePath ? <ToolFilePath filePath={displayFilePath} /> : undefined}
      badge={<ToolDiffStats {...metadata.filediff} />}
      status={state.status}
    >
      {displayFilePath && (
        <div className="text-muted-foreground font-mono text-xs break-all">{displayFilePath}</div>
      )}
      <ToolDiff
        patch={patch}
        patchValidated
        original={content !== undefined ? '' : undefined}
        modified={content}
        filePath={displayFilePath}
        textLabel="Written content (compared with an empty file)"
      />
      {patch === undefined &&
        content === undefined &&
        state.status === 'completed' &&
        state.output.trim() && <ToolCodeBlock content={state.output} label="Output" />}
      <ToolDiagnostics diagnostics={metadata.diagnostics} filePath={filePath} />
      {error && (
        <pre className="bg-background text-destructive max-h-40 overflow-auto rounded-md p-2 text-xs">
          <code>{error}</code>
        </pre>
      )}
      {state.status === 'running' && (
        <div className="text-muted-foreground text-xs">Writing file…</div>
      )}
      {state.status === 'pending' && (
        <div className="text-muted-foreground text-xs">Waiting to write…</div>
      )}
    </ToolCardShell>
  );
});
