'use client';

import {
  Suspense,
  lazy,
  memo,
  useCallback,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import {
  getFiletypeFromFileName,
  getHighlighterOptions,
  preloadHighlighter,
  type FileDiffMetadata,
  type FileOptions,
  type SupportedLanguages,
} from '@pierre/diffs';
import { File, FileDiff } from '@pierre/diffs/react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import type { WorktreeFileRecord } from '@kilocode/worker-utils/cloud-agent-worktree-changes';
import { Columns2, FoldVertical, UnfoldVertical } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { CopyMessageButton } from '@/components/shared/CopyMessageButton';
import { useLocalStorage } from '@/hooks/useLocalStorage';
import { toSafeHttpUrl } from '@/lib/safe-http-url';
import type { WorktreeFileViewMode } from './workspace-tabs';
import {
  getWorktreeFileViewMode,
  isWorktreeMarkdownPath,
  worktreeFileOmissionMessages,
} from './worktree-file';
import {
  getWorktreeDiffExpansion,
  parseSavedWorktreePatch,
  selectWorktreeRenderedDiff,
} from './worktree-file-diff';
import type { WorktreeReviewDiffProps } from './WorktreeReviewEditor';
import type { WorktreeReviewCapture } from './worktree-review';
import type { WorktreeFileReviewBindings } from './worktree-review-bindings';

const WorktreeReviewEditor = lazy(() =>
  import('./WorktreeReviewEditor').then(module => ({ default: module.WorktreeReviewEditor }))
);

const rendererCSS = `
:host {
  --diffs-bg: var(--background);
  --diffs-fg: var(--foreground);
  --diffs-font-family: var(--font-mono-loaded, ui-monospace, monospace);
  --diffs-header-font-family: var(--font-sans-loaded, ui-sans-serif, system-ui, sans-serif);
  --diffs-fg-number-override: var(--muted-foreground);
  --diffs-bg-separator-override: var(--muted);
  --diffs-addition-color-override: var(--diff-add-text);
  --diffs-deletion-color-override: var(--diff-delete-text);
}
[data-line-type="change-addition"]:not([data-selected-line]) { background-color: var(--diff-add-surface); }
[data-line-type="change-deletion"]:not([data-selected-line]) { background-color: var(--diff-delete-surface); }
[data-code] [data-line][tabindex]:focus-visible,
[data-expand-index] [data-expand-button]:focus-visible,
[data-expand-index] [data-unmodified-lines]:focus-visible {
  outline: 2px solid var(--ring);
  outline-offset: -2px;
  border-radius: 4px;
}
@media (max-width: 639px) {
  [data-separator][data-expand-index],
  [data-expand-index] [data-separator-wrapper] { min-height: 44px; }
  [data-expand-index] [data-expand-button],
  [data-expand-index] [data-unmodified-lines] {
    min-width: 44px;
    min-height: 44px;
  }
  [data-expand-index] [data-unmodified-lines] {
    display: inline-flex;
    align-items: center;
  }
}
`;

const fileOptions = {
  theme: 'pierre-dark',
  themeType: 'dark',
  disableFileHeader: true,
  disableLineNumbers: false,
  disableErrorHandling: true,
  overflow: 'wrap',
  lineHoverHighlight: 'disabled',
  unsafeCSS: rendererCSS,
} satisfies FileOptions<undefined>;

export type WorktreeDiffStyle = 'unified' | 'split';

export function parseWorktreeDiffStyle(value: string): WorktreeDiffStyle {
  try {
    const style: unknown = JSON.parse(value);
    return style === 'unified' || style === 'split' ? style : 'unified';
  } catch {
    return 'unified';
  }
}

export type WorktreeFileHighlighterResult =
  | { status: 'ready'; lang: SupportedLanguages }
  | { status: 'error' };

export function prepareWorktreeFileHighlighter(
  path: string,
  onSettled: (result: WorktreeFileHighlighterResult) => void,
  preload: typeof preloadHighlighter = preloadHighlighter
): () => void {
  let active = true;
  async function prepare() {
    let result: WorktreeFileHighlighterResult;
    try {
      const detected = getFiletypeFromFileName(path);
      const lang = typeof detected === 'string' ? detected : 'text';
      await preload(getHighlighterOptions(lang, fileOptions));
      result = { status: 'ready', lang };
    } catch {
      result = { status: 'error' };
    }
    if (active) onSettled(result);
  }
  void prepare();
  return () => {
    active = false;
  };
}

type WorktreeFileHighlighterState = WorktreeFileHighlighterResult | { status: 'loading' };

function WorktreeFileHighlighter({
  result,
  children,
}: {
  result: WorktreeFileHighlighterState;
  children: (lang: SupportedLanguages) => ReactNode;
}) {
  if (result.status !== 'ready') {
    return (
      <p
        role={result.status === 'error' ? 'alert' : 'status'}
        className="text-muted-foreground p-4 text-sm"
      >
        {result.status === 'error'
          ? 'This saved file could not be rendered. Try another view or reload the page.'
          : 'Loading saved file viewer…'}
      </p>
    );
  }
  return children(result.lang);
}

function MarkdownLink({ href, children }: { href?: string; children?: ReactNode }) {
  const safeHref = toSafeHttpUrl(href);
  return safeHref ? (
    <a
      href={safeHref}
      target="_blank"
      rel="noopener noreferrer"
      className="text-link hover:text-link-hover focus-visible:ring-ring rounded-sm focus-visible:ring-2 focus-visible:outline-none"
    >
      {children}
    </a>
  ) : (
    <>{children}</>
  );
}

const markdownComponents = {
  a: MarkdownLink,
  img: ({ alt }: { alt?: string }) => <span className="text-muted-foreground">{alt}</span>,
  table: ({ children }: { children?: ReactNode }) => (
    <div className="overflow-x-auto">
      <table>{children}</table>
    </div>
  ),
};

const markdownRemarkPlugins = [remarkGfm];

const MarkdownPreview = memo(function MarkdownPreview({ text }: { text: string }) {
  return (
    <div className="prose prose-sm prose-invert max-w-none p-4 break-words [&_pre]:whitespace-pre-wrap">
      <ReactMarkdown skipHtml remarkPlugins={markdownRemarkPlugins} components={markdownComponents}>
        {text}
      </ReactMarkdown>
    </div>
  );
});

function prepareExpansionControls(node: HTMLElement) {
  const controls = node.shadowRoot?.querySelectorAll<HTMLElement>(
    '[data-expand-index] [data-expand-button], [data-expand-index] [data-unmodified-lines]'
  );
  for (const control of controls ?? []) {
    control.tabIndex = 0;
    control.setAttribute('role', 'button');
    control.setAttribute(
      'aria-label',
      control.hasAttribute('data-expand-all-button')
        ? 'Show all unchanged lines in this region'
        : 'Show more unchanged lines'
    );
    control.onkeydown = event => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      control.click();
    };
  }
}

function HighlightedWorktreeDiff({
  diff,
  lang,
  revision,
  scope,
  expanded,
  reviewProps,
  diffStyle,
}: {
  diff: FileDiffMetadata;
  lang: SupportedLanguages;
  revision: number;
  scope?: WorktreeFileRecord['scope'];
  expanded: boolean;
  reviewProps?: WorktreeReviewDiffProps;
  diffStyle: WorktreeDiffStyle;
}) {
  const fileDiff = useMemo(() => ({ ...diff, lang }), [diff, lang]);
  const reviewOptions = reviewProps?.options;
  const reviewUnsafeCSS = reviewOptions?.unsafeCSS;
  const reviewPostRender = reviewOptions?.onPostRender;
  const onPostRender = useCallback<
    NonNullable<NonNullable<WorktreeReviewDiffProps['options']>['onPostRender']>
  >(
    (node, instance, phase) => {
      if (phase !== 'unmount') prepareExpansionControls(node);
      reviewPostRender?.(node, instance, phase);
    },
    [reviewPostRender]
  );
  const unsafeCSS = useMemo(
    () => [fileOptions.unsafeCSS, reviewUnsafeCSS].filter(Boolean).join('\n'),
    [reviewUnsafeCSS]
  );
  const options = useMemo(
    () => ({
      ...fileOptions,
      ...reviewOptions,
      unsafeCSS,
      diffStyle,
      diffIndicators: 'none' as const,
      hunkSeparators: 'line-info-basic' as const,
      expandUnchanged: expanded,
      onPostRender,
    }),
    [reviewOptions, unsafeCSS, diffStyle, expanded, onPostRender]
  );
  return (
    <FileDiff
      key={JSON.stringify([diff.name, scope, revision, expanded])}
      fileDiff={fileDiff}
      {...reviewProps}
      options={options}
      disableWorkerPool
    />
  );
}

export default function WorktreeFileRenderer({
  file,
  mode,
  onModeChange,
  review,
  reviewCapture,
}: {
  file: WorktreeFileRecord;
  mode: WorktreeFileViewMode;
  onModeChange?: (mode: WorktreeFileViewMode) => void;
  review?: WorktreeFileReviewBindings;
  reviewCapture?: WorktreeReviewCapture;
}) {
  const patch = file.diff.status === 'available' ? file.diff.patch : undefined;
  const parsed = useMemo(
    () => (patch !== undefined ? parseSavedWorktreePatch(patch, file.path) : null),
    [patch, file.path]
  );
  const expansion = useMemo(
    () => (parsed ? getWorktreeDiffExpansion(file, parsed) : undefined),
    [file, parsed]
  );
  const canExpand = expansion?.status === 'available';
  const requestedMode = getWorktreeFileViewMode(file, mode);
  const viewMode = requestedMode === 'expanded' && !canExpand ? 'diff' : requestedMode;
  const expanded = viewMode === 'expanded';
  const [diffStyle, setDiffStyle] = useLocalStorage<WorktreeDiffStyle>(
    'cloud-agent:worktree-diff-style',
    'unified',
    { initializeWithValue: false, deserializer: parseWorktreeDiffStyle }
  );
  const canPreview = file.content.status === 'available';
  const expandLabel = expanded ? 'Hide unchanged lines' : 'Show all lines';
  const diffStyleLabel = diffStyle === 'split' ? 'Show unified diff' : 'Show side-by-side diff';
  const expansionHint =
    expansion?.status === 'unavailable'
      ? `Full content unavailable. ${worktreeFileOmissionMessages[expansion.reason]}`
      : expansion?.status === 'complete'
        ? 'This saved diff has no hidden lines.'
        : file.diff.status === 'omitted'
          ? `Diff omitted. ${worktreeFileOmissionMessages[file.diff.reason]}`
          : 'This saved diff could not be rendered.';
  const previewHint =
    file.content.status === 'unavailable'
      ? `Preview unavailable. ${worktreeFileOmissionMessages[file.content.reason]}`
      : viewMode === 'preview'
        ? 'Show changes'
        : 'Preview Markdown';
  const highlighterKey = JSON.stringify([file.path, file.scope, file.revision]);
  const renderedDiff = parsed === null ? null : selectWorktreeRenderedDiff(parsed, expansion);
  const needsHighlighter =
    parsed !== null && viewMode !== 'preview' && (parsed.hunks.length > 0 || expanded);
  const [highlighter, setHighlighter] = useState<{
    key: string;
    result: WorktreeFileHighlighterResult;
  }>();
  const highlighterResult: WorktreeFileHighlighterState =
    highlighter?.key === highlighterKey ? highlighter.result : { status: 'loading' };

  useEffect(() => {
    if (mode !== viewMode) onModeChange?.(viewMode);
  }, [mode, viewMode, onModeChange]);

  useEffect(() => {
    if (!needsHighlighter) return;
    return prepareWorktreeFileHighlighter(file.path, result => {
      setHighlighter({ key: highlighterKey, result });
    });
  }, [file.path, highlighterKey, needsHighlighter]);

  function renderBody(reviewProps?: WorktreeReviewDiffProps) {
    let body: ReactNode;
    if (viewMode === 'preview' && file.content.status === 'available') {
      body =
        file.content.text === '' ? (
          <p role="status" className="text-muted-foreground p-4 text-sm">
            This saved file is empty.
          </p>
        ) : (
          <MarkdownPreview text={file.content.text} />
        );
    } else if (file.diff.status === 'omitted') {
      body = (
        <p role="status" className="text-muted-foreground p-4 text-sm">
          Diff omitted. {worktreeFileOmissionMessages[file.diff.reason]}
        </p>
      );
    } else if (!parsed) {
      body = (
        <p role="alert" className="text-muted-foreground p-4 text-sm">
          This saved diff could not be rendered.
        </p>
      );
    } else if (parsed.hunks.length === 0) {
      const text = expanded && file.content.status === 'available' ? file.content.text : undefined;
      body = (
        <>
          <div className="text-muted-foreground space-y-2 p-4 text-sm">
            <p role="status">Metadata-only change. No text hunks were saved.</p>
            {parsed.type === 'new' && <p>Empty file added.</p>}
            {parsed.type === 'deleted' && <p>Empty file deleted.</p>}
            {parsed.prevMode && parsed.mode && parsed.prevMode !== parsed.mode && (
              <p>
                File mode: <code>{parsed.prevMode}</code> → <code>{parsed.mode}</code>
              </p>
            )}
          </div>
          {text !== undefined && (
            <WorktreeFileHighlighter result={highlighterResult}>
              {lang => (
                <File
                  file={{ name: file.path, contents: text, lang }}
                  options={fileOptions}
                  disableWorkerPool
                />
              )}
            </WorktreeFileHighlighter>
          )}
        </>
      );
    } else {
      body = (
        <WorktreeFileHighlighter result={highlighterResult}>
          {lang => (
            <HighlightedWorktreeDiff
              diff={renderedDiff ?? parsed}
              lang={lang}
              revision={file.revision}
              scope={file.scope}
              expanded={expanded}
              reviewProps={reviewProps}
              diffStyle={diffStyle}
            />
          )}
        </WorktreeFileHighlighter>
      );
    }
    return <div className="min-h-0 min-w-0 flex-1 overflow-auto">{body}</div>;
  }

  return (
    <>
      <div className="flex h-12 shrink-0 items-center gap-1 border-b px-2 sm:h-10">
        <div className="flex min-w-0 flex-1 items-center">
          <p className="min-w-0 truncate px-1 font-mono text-xs" title={file.path}>
            {file.path}
          </p>
          <CopyMessageButton
            getText={() => file.path}
            label="Copy path"
            className="h-11 w-11 shrink-0 sm:h-8 sm:w-8"
          />
        </div>
        {viewMode !== 'diff' &&
          file.content.status === 'available' &&
          file.content.source === 'deleted-original' && (
            <span className="text-muted-foreground shrink-0 text-xs">Deleted · original</span>
          )}
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              type="button"
              variant={expanded ? 'secondary' : 'ghost'}
              size="icon"
              className="text-muted-foreground h-11 w-11 shrink-0 aria-disabled:cursor-not-allowed aria-disabled:opacity-50 aria-disabled:hover:bg-transparent motion-reduce:transition-none sm:h-8 sm:w-8"
              aria-label={expandLabel}
              aria-pressed={expanded}
              aria-disabled={!canExpand}
              onClick={() => {
                if (canExpand) onModeChange?.(expanded ? 'diff' : 'expanded');
              }}
            >
              {expanded ? (
                <FoldVertical aria-hidden="true" className="size-4" />
              ) : (
                <UnfoldVertical aria-hidden="true" className="size-4" />
              )}
            </Button>
          </TooltipTrigger>
          <TooltipContent side="bottom" className="max-w-xs">
            {canExpand ? expandLabel : expansionHint}
          </TooltipContent>
        </Tooltip>
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              type="button"
              variant={diffStyle === 'split' ? 'secondary' : 'ghost'}
              size="icon"
              className="text-muted-foreground h-11 w-11 shrink-0 aria-disabled:cursor-not-allowed aria-disabled:opacity-50 aria-disabled:hover:bg-transparent motion-reduce:transition-none sm:h-8 sm:w-8"
              aria-label={diffStyleLabel}
              aria-pressed={diffStyle === 'split'}
              onClick={() => setDiffStyle(diffStyle === 'split' ? 'unified' : 'split')}
            >
              <Columns2 aria-hidden="true" className="size-4" />
            </Button>
          </TooltipTrigger>
          <TooltipContent side="bottom" className="max-w-xs">
            {diffStyleLabel}
          </TooltipContent>
        </Tooltip>
        {isWorktreeMarkdownPath(file.path) && (
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                type="button"
                variant={viewMode === 'preview' ? 'secondary' : 'ghost'}
                size="sm"
                className="text-muted-foreground h-11 shrink-0 px-2 text-xs aria-disabled:cursor-not-allowed aria-disabled:opacity-50 aria-disabled:hover:bg-transparent motion-reduce:transition-none sm:h-8"
                aria-label="Preview Markdown"
                aria-pressed={viewMode === 'preview'}
                aria-disabled={!canPreview}
                onClick={() => {
                  if (canPreview) onModeChange?.(viewMode === 'preview' ? 'diff' : 'preview');
                }}
              >
                Preview
              </Button>
            </TooltipTrigger>
            <TooltipContent side="bottom" className="max-w-xs">
              {previewHint}
            </TooltipContent>
          </Tooltip>
        )}
      </div>
      {review && reviewCapture && viewMode !== 'preview' ? (
        <Suspense fallback={renderBody()}>
          <WorktreeReviewEditor
            key={JSON.stringify([file.path, reviewCapture])}
            file={file}
            diff={renderedDiff}
            capture={reviewCapture}
            review={review}
            renderStatus={highlighterResult.status}
          >
            {renderBody}
          </WorktreeReviewEditor>
        </Suspense>
      ) : (
        renderBody()
      )}
    </>
  );
}
