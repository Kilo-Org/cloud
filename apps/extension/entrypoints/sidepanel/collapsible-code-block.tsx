import { ChevronDown, ChevronUp } from 'lucide-react';
import { useMemo, useState } from 'react';
import type { JSX } from 'react';
import { summarizeCodeBlock } from './collapsible-code-block';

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
