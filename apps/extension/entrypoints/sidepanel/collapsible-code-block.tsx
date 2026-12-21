import { ChevronDown, ChevronUp } from 'lucide-react';
import { useMemo, useState } from 'react';
import type { JSX } from 'react';

export const COLLAPSE_LINE_THRESHOLD = 15;
export const COLLAPSE_PREVIEW_LINES = 8;

/**
 * Index just past the last character when at most one trailing LF/CR/CRLF is
 * ignored. Returns 0 when the whole string is a single trailing newline.
 */
const contentEnd = (code: string): number => {
  const { length } = code;
  if (length === 0) {
    return 0;
  }

  const last = code.codePointAt(length - 1);
  if (last === 10) {
    return length >= 2 && code.codePointAt(length - 2) === 13 ? length - 2 : length - 1;
  }

  if (last === 13) {
    return length - 1;
  }

  return length;
};

export interface CodeBlockSummary {
  readonly collapsible: boolean;
  readonly lineCount: number;
  readonly preview: string;
}

/**
 * Computes collapsibility, line count, and collapsed preview in one pass over
 * the code block without normalizing or splitting it into a full array.
 */
export const summarizeCodeBlock = (code: string): CodeBlockSummary => {
  const end = contentEnd(code);
  if (end === 0) {
    return { collapsible: false, lineCount: 0, preview: '' };
  }

  let breaks = 0;
  let cut = end;
  let hasCarriageReturn = false;
  let previewComplete = false;

  for (let index = 0; index < end; index++) {
    const current = code.codePointAt(index);
    if (current === 13) {
      const isCrlf = index + 1 < end && code.codePointAt(index + 1) === 10;
      if (!previewComplete && breaks + 1 === COLLAPSE_PREVIEW_LINES) {
        cut = index;
        previewComplete = true;
      } else if (!previewComplete) {
        hasCarriageReturn = true;
      }
      breaks++;
      if (isCrlf) {
        index++;
      }
    } else if (current === 10) {
      if (!previewComplete && breaks + 1 === COLLAPSE_PREVIEW_LINES) {
        cut = index;
        previewComplete = true;
      }
      breaks++;
    }
  }

  const lineCount = 1 + breaks;
  const prefix = code.slice(0, cut);
  const preview = hasCarriageReturn
    ? prefix.replaceAll('\r\n', '\n').replaceAll('\r', '\n')
    : prefix;

  return {
    collapsible: lineCount > COLLAPSE_LINE_THRESHOLD,
    lineCount,
    preview,
  };
};

interface CollapsibleCodeBlockProps {
  readonly code: string;
  readonly forceExpanded: boolean;
  readonly languageClassName?: string | undefined;
}

const CodePre = ({
  children,
  languageClassName,
}: {
  readonly children: string;
  readonly languageClassName: string | undefined;
}): JSX.Element => (
  <pre className="min-w-0 overflow-x-hidden break-words whitespace-pre-wrap">
    <code className={languageClassName}>{children}</code>
  </pre>
);

export const CollapsibleCodeBlock = ({
  code,
  forceExpanded,
  languageClassName,
}: CollapsibleCodeBlockProps): JSX.Element => {
  // Always call hooks: collapsible can flip false→true while streaming crosses the
  // Threshold, and forceExpanded can flip true→false at finalize. Conditional hooks
  // Would break order and drop expand state at that handoff.
  const [expanded, setExpanded] = useState(false);
  // Streaming blocks always render raw code, so skip scanning them entirely.
  const summary = useMemo(
    () => (forceExpanded ? null : summarizeCodeBlock(code)),
    [code, forceExpanded]
  );

  if (forceExpanded || summary === null || !summary.collapsible) {
    return <CodePre languageClassName={languageClassName}>{code}</CodePre>;
  }

  const { lineCount, preview } = summary;
  const displayCode = expanded ? code : preview;

  return (
    <div className="relative min-w-0">
      <div className="relative min-w-0">
        <CodePre languageClassName={languageClassName}>{displayCode}</CodePre>
        {expanded ? null : (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-0 bottom-0 h-10 rounded-b bg-gradient-to-t from-surface-inset to-transparent"
          />
        )}
      </div>
      <button
        aria-expanded={expanded}
        className="type-label mt-1 flex w-full items-center gap-1 rounded px-1 py-0.5 text-left text-foreground-muted outline-none transition hover:text-foreground focus-visible:ring-2 focus-visible:ring-brand-primary-ring focus-visible:ring-offset-2 focus-visible:ring-offset-surface-background"
        onClick={() => {
          setExpanded(current => !current);
        }}
        type="button"
      >
        {expanded ? (
          <ChevronUp aria-hidden="true" className="size-3 shrink-0" />
        ) : (
          <ChevronDown aria-hidden="true" className="size-3 shrink-0" />
        )}
        <span>{expanded ? 'Show less' : `Show more (${lineCount} lines)`}</span>
      </button>
    </div>
  );
};
