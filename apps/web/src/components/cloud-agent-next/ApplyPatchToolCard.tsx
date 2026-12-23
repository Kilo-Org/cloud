import { memo, useMemo } from 'react';
import { cloudAgentFileLabel } from '@kilocode/app-shared/cloud-agent';
import { FileDiff } from 'lucide-react';
import { readToolDetailMarker } from '@kilocode/cloud-agent-sdk/tool-part-detail';
import { ToolCardShell } from './ToolCardShell';
import { ToolDiff, ToolDiffStats, ToolFilePath } from './ToolDiff';
import { ToolCodeBlock } from './ToolOutput';
import {
  getUnifiedPatch,
  MAX_TOOL_DIFF_CHARACTERS,
  readApplyPatchFiles,
  readApplyPatchInputPaths,
  sumFileChanges,
} from './toolDiffUtils';
import type { ToolPart } from './types';

type ApplyPatchToolCardProps = {
  toolPart: ToolPart;
};

const changeLabels = {
  add: 'Added',
  update: 'Updated',
  delete: 'Deleted',
  move: 'Moved',
};

export const ApplyPatchToolCard = memo(function ApplyPatchToolCard({
  toolPart,
}: ApplyPatchToolCardProps) {
  const state = toolPart.state;
  const metadata = state.status === 'pending' ? undefined : state.metadata;
  const files = useMemo(() => readApplyPatchFiles(metadata), [metadata]);
  const resolvedFiles = useMemo(
    () =>
      files.map(file => ({
        ...file,
        unifiedPatch: getUnifiedPatch(file.patch) ?? getUnifiedPatch(file.diff),
      })),
    [files]
  );
  const patchText = typeof state.input.patchText === 'string' ? state.input.patchText : undefined;
  const detailPaths = useMemo(() => readToolDetailMarker(toolPart)?.summary?.paths, [toolPart]);
  const inputPaths = useMemo(
    () =>
      files.length === 0 && detailPaths === undefined ? readApplyPatchInputPaths(patchText) : [],
    [detailPaths, files.length, patchText]
  );
  const filePaths = useMemo(
    () =>
      files.length > 0
        ? files.map(file =>
            cloudAgentFileLabel(file.relativePath ?? file.movePath ?? file.filePath ?? '')
          )
        : // A preview keeps every patched path even when its patch input is shortened.
          (detailPaths ?? inputPaths).map(cloudAgentFileLabel),
    [detailPaths, files, inputPaths]
  );
  const fileChanges = useMemo(() => sumFileChanges(files), [files]);
  const error = state.status === 'error' ? state.error : undefined;

  return (
    <ToolCardShell
      icon={FileDiff}
      title="Apply patch"
      subtitle={
        filePaths.length === 1 ? (
          <ToolFilePath filePath={filePaths[0]} />
        ) : filePaths.length > 0 ? (
          <span title={filePaths.join(', ')}>
            {files.length > 0 ? `${files.length} files · ` : ''}
            {filePaths.join(', ')}
          </span>
        ) : undefined
      }
      badge={<ToolDiffStats {...fileChanges} />}
      status={state.status}
    >
      {resolvedFiles.map((file, index) => {
        const filePath = cloudAgentFileLabel(
          file.relativePath ?? file.movePath ?? file.filePath ?? ''
        );
        return (
          <section key={`${index}:${filePath}`} className="min-w-0 space-y-2">
            <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1 text-xs">
              <span className="text-muted-foreground">
                {file.type ? changeLabels[file.type] : 'Changed'}
              </span>
              <code className="min-w-0 break-all">{filePath}</code>
              <ToolDiffStats additions={file.additions} deletions={file.deletions} />
            </div>
            {file.type === 'move' && (
              <div className="text-muted-foreground space-y-1 text-xs">
                <div>
                  From:{' '}
                  <code className="break-all">
                    {file.filePath ? cloudAgentFileLabel(file.filePath) : 'Unknown source'}
                  </code>
                </div>
                <div>
                  To:{' '}
                  <code className="break-all">
                    {(file.movePath ?? file.relativePath)
                      ? cloudAgentFileLabel(file.movePath ?? file.relativePath ?? '')
                      : 'Unknown destination'}
                  </code>
                </div>
              </div>
            )}
            <ToolDiff patch={file.unifiedPatch} patchValidated filePath={filePath} />
          </section>
        );
      })}
      {files.length === 0 && (
        <div className="space-y-2">
          <div className="text-muted-foreground text-xs">
            File summaries and diff preview unavailable: no usable file metadata was provided.
          </div>
          {patchText !== undefined && patchText.length > 0 && (
            <div className="space-y-1">
              <div className="text-muted-foreground text-xs">Patch input (not an applied diff)</div>
              <pre
                className="bg-background focus-visible:ring-ring max-h-60 overflow-auto rounded-md p-2 text-xs focus-visible:ring-2 focus-visible:outline-none"
                tabIndex={0}
                role="region"
                aria-label="Patch input"
              >
                <code>{patchText.slice(0, MAX_TOOL_DIFF_CHARACTERS)}</code>
              </pre>
              {patchText.length > MAX_TOOL_DIFF_CHARACTERS && (
                <div className="text-muted-foreground text-xs">Patch input truncated.</div>
              )}
            </div>
          )}
          {state.status === 'completed' && state.output.trim() && (
            <ToolCodeBlock content={state.output} label="Output" />
          )}
        </div>
      )}
      {error && (
        <pre className="bg-background text-destructive max-h-40 overflow-auto rounded-md p-2 text-xs">
          <code>{error}</code>
        </pre>
      )}
      {state.status === 'running' && (
        <div className="text-muted-foreground text-xs">Applying patch…</div>
      )}
      {state.status === 'pending' && (
        <div className="text-muted-foreground text-xs">Waiting to apply patch…</div>
      )}
    </ToolCardShell>
  );
});
