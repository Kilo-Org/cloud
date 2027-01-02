'use client';

import dynamic from 'next/dynamic';
import { memo, useDeferredValue, useLayoutEffect, useMemo, useRef, type ReactNode } from 'react';
import type { DiffEditorProps, DiffOnMount } from '@monaco-editor/react';
import { cloudAgentFileLabel } from '@kilocode/app-shared/cloud-agent';
import { readToolDiagnostics } from '@kilocode/app-shared/tool-detail';
import { getFilename } from './toolCardUtils';
import {
  countLines,
  getUnifiedPatch,
  MAX_TOOL_DIFF_CHARACTERS,
  MAX_TOOL_DIFF_LINES,
  type ToolFileChanges,
} from './toolDiffUtils';

const DiffEditor = dynamic(
  () => import('@/components/monaco/monaco-react').then(module => module.DiffEditor),
  {
    ssr: false,
    loading: () => <div className="text-muted-foreground p-2 text-xs">Loading diff…</div>,
  }
);

const MountedDiffEditor = memo(function MountedDiffEditor(props: DiffEditorProps) {
  const editorRef = useRef<Parameters<DiffOnMount>[0] | null>(null);

  useLayoutEffect(() => {
    return () => {
      const editor = editorRef.current;
      if (!editor) return;
      editorRef.current = null;
      const models = editor.getModel();
      editor.setModel(null);
      models?.original.dispose();
      models?.modified.dispose();
    };
  }, []);

  return (
    <DiffEditor
      {...props}
      onMount={editor => {
        editorRef.current = editor;
      }}
    />
  );
});

type ToolDiffProps = {
  patch?: string;
  patchValidated?: boolean;
  original?: string;
  modified?: string;
  filePath?: string;
  textLabel?: string;
};

const LINE_BASE_CLASS = 'block min-w-max px-2';
const LINE_HEADER_CLASS = `${LINE_BASE_CLASS} text-muted-foreground`;
const LINE_HUNK_CLASS = `${LINE_BASE_CLASS} bg-muted text-muted-foreground`;
const LINE_ADDITION_CLASS = `${LINE_BASE_CLASS} bg-diff-add-surface text-diff-add-text`;
const LINE_DELETION_CLASS = `${LINE_BASE_CLASS} bg-diff-delete-surface text-diff-delete-text`;

const DIFF_EDITOR_OPTIONS = {
  readOnly: true,
  renderSideBySide: false,
  renderMarginRevertIcon: false,
  renderGutterMenu: false,
  minimap: { enabled: false },
  lineNumbers: 'off',
  scrollBeyondLastLine: false,
  fontSize: 12,
  lineHeight: 18,
  folding: false,
  wordWrap: 'on',
  automaticLayout: true,
  padding: { top: 8, bottom: 8 },
  contextmenu: false,
  links: false,
  renderOverviewRuler: false,
  hideUnchangedRegions: {
    enabled: true,
    contextLineCount: 2,
    minimumLineCount: 3,
    revealLineCount: 10,
  },
  ignoreTrimWhitespace: false,
  diffAlgorithm: 'advanced',
  maxComputationTime: 1000,
} satisfies NonNullable<DiffEditorProps['options']>;

const TOO_LARGE_MESSAGE = 'Diff preview unavailable: this change is too large to display inline.';

type UnifiedPatchView =
  | { status: 'none' }
  | { status: 'too-large' }
  | { status: 'ready'; lines: ReactNode[] };

function parseUnifiedPatchView(
  patch: string | undefined,
  patchValidated: boolean
): UnifiedPatchView {
  const unifiedPatch = patchValidated ? patch : getUnifiedPatch(patch);
  if (unifiedPatch === undefined) return { status: 'none' };
  if (unifiedPatch.length > MAX_TOOL_DIFF_CHARACTERS) return { status: 'too-large' };
  const lines = unifiedPatch.split(/\r?\n/, MAX_TOOL_DIFF_LINES + 1);
  if (lines.length > MAX_TOOL_DIFF_LINES) return { status: 'too-large' };

  let inHunk = false;
  const elements = lines.map((line, index) => {
    const isHunkHeader = line.startsWith('@@');
    const isFileBoundary = line.startsWith('diff ') || line.startsWith('Index:');
    if (isFileBoundary) inHunk = false;
    else if (isHunkHeader) inHunk = true;
    const isHeader =
      !inHunk &&
      (line.startsWith('--- ') ||
        line.startsWith('+++ ') ||
        isFileBoundary ||
        line.startsWith('==='));

    let className = LINE_BASE_CLASS;
    if (isHeader) className = LINE_HEADER_CLASS;
    else if (isHunkHeader) className = LINE_HUNK_CLASS;
    else if (inHunk && line.startsWith('+')) className = LINE_ADDITION_CLASS;
    else if (inHunk && line.startsWith('-')) className = LINE_DELETION_CLASS;

    return (
      <span key={index} className={className}>
        {line || ' '}
      </span>
    );
  });
  return { status: 'ready', lines: elements };
}

type TextDiffViewProps = {
  original: string;
  modified: string;
  filePath?: string;
  textLabel?: string;
};

const TextDiffView = memo(function TextDiffView({
  original,
  modified,
  filePath,
  textLabel,
}: TextDiffViewProps) {
  const deferredOriginal = useDeferredValue(original);
  const deferredModified = useDeferredValue(modified);
  const textMetrics = useMemo(() => {
    if (deferredOriginal.length + deferredModified.length > MAX_TOOL_DIFF_CHARACTERS) {
      return { status: 'too-large' } as const;
    }
    const lineCount = countLines(deferredOriginal) + countLines(deferredModified);
    if (lineCount > MAX_TOOL_DIFF_LINES) {
      return { status: 'too-large' } as const;
    }
    return { status: 'ready', lineCount } as const;
  }, [deferredOriginal, deferredModified]);

  if (textMetrics.status === 'too-large') {
    return <div className="text-muted-foreground text-xs">{TOO_LARGE_MESSAGE}</div>;
  }

  const { lineCount } = textMetrics;
  return (
    <div className="min-w-0 space-y-1">
      {textLabel && <div className="text-muted-foreground text-xs">{textLabel}</div>}
      {deferredOriginal === '' && deferredModified === '' && (
        <div className="text-muted-foreground text-xs">Empty content.</div>
      )}
      <div
        className="bg-background min-w-0 overflow-hidden rounded-md"
        role="region"
        aria-label={filePath ? `Inline diff for ${filePath}` : 'Inline diff'}
      >
        <MountedDiffEditor
          height={Math.min(320, Math.max(96, lineCount * 18 + 16))}
          original={deferredOriginal}
          modified={deferredModified}
          language="plaintext"
          theme="vs-dark"
          options={DIFF_EDITOR_OPTIONS}
        />
      </div>
    </div>
  );
});

export const ToolDiff = memo(function ToolDiff({
  patch,
  patchValidated = false,
  original,
  modified,
  filePath,
  textLabel,
}: ToolDiffProps) {
  const unifiedPatchView = useMemo(
    () => parseUnifiedPatchView(patch, patchValidated),
    [patch, patchValidated]
  );

  if (unifiedPatchView.status === 'too-large') {
    return <div className="text-muted-foreground text-xs">{TOO_LARGE_MESSAGE}</div>;
  }
  if (unifiedPatchView.status === 'ready') {
    return (
      <pre
        className="bg-background focus-visible:ring-ring max-h-80 min-w-0 overflow-auto rounded-md py-2 text-xs focus-visible:ring-2 focus-visible:outline-none"
        tabIndex={0}
        role="region"
        aria-label={filePath ? `Unified patch for ${filePath}` : 'Unified patch'}
      >
        <code className="block w-max min-w-full">{unifiedPatchView.lines}</code>
      </pre>
    );
  }

  if (original === undefined || modified === undefined) {
    return (
      <div className="text-muted-foreground text-xs">
        Diff preview unavailable: no usable patch or text was provided.
      </div>
    );
  }

  return (
    <TextDiffView
      original={original}
      modified={modified}
      filePath={filePath}
      textLabel={textLabel}
    />
  );
});

export function ToolDiffStats({ additions, deletions }: ToolFileChanges) {
  if (additions === undefined && deletions === undefined) return null;
  return (
    <span className="inline-flex shrink-0 gap-1.5 font-mono text-xs tabular-nums">
      {additions !== undefined && (
        <span className="text-diff-add-text" aria-label={`${additions} additions`}>
          +{additions}
        </span>
      )}
      {deletions !== undefined && (
        <span className="text-diff-delete-text" aria-label={`${deletions} deletions`}>
          -{deletions}
        </span>
      )}
    </span>
  );
}

export function ToolFilePath({ filePath }: { filePath: string | undefined }) {
  if (!filePath) return null;
  const normalized = cloudAgentFileLabel(filePath);
  const filename = getFilename(normalized);
  const directory = normalized.slice(0, -filename.length);
  return (
    <span className="inline-flex max-w-full min-w-0 gap-2" title={normalized}>
      <span className="text-foreground max-w-[65%] min-w-0 shrink-0 truncate">{filename}</span>
      {directory && <span className="text-muted-foreground min-w-0 truncate">{directory}</span>}
    </span>
  );
}

export function ToolDiagnostics({
  diagnostics,
  filePath,
}: {
  diagnostics: unknown;
  filePath: string | undefined;
}) {
  const excerpts = readToolDiagnostics(diagnostics, filePath);
  if (excerpts.length === 0) return null;
  return (
    <ul className="space-y-1 text-xs" aria-label="File diagnostics">
      {excerpts.map((diagnostic, index) => (
        <li key={index} className="text-muted-foreground break-words">
          <span className="text-destructive">Error</span>{' '}
          {diagnostic.range && (
            <span className="font-mono">
              [{diagnostic.range.start.line + 1}:{diagnostic.range.start.character + 1}]{' '}
            </span>
          )}
          {diagnostic.message}
        </li>
      ))}
    </ul>
  );
}
