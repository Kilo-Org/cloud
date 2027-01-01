import { memo } from 'react';
import type { JSX } from 'react';
import { CollapsibleCodeBlock } from './collapsible-code-block';
import { buildUnifiedScriptDiff } from './workflow-script-diff';
import type { ScriptDiffHunk, ScriptDiffLineKind } from './workflow-script-diff';
import { highlightScriptLine } from './workflow-script-highlight';
import type { ScriptToken } from './workflow-script-highlight';

/**
 * Renders one workflow-script comparison for the save card. A create or an
 * identical update shows the plain new script; a changed update shows one
 * unified diff (git-style hunks with syntax-highlighted rows); a script above
 * the diff size guard shows the plain script plus a one-line note.
 */
const labelClass = 'type-label text-foreground-muted';

const syntaxClassName = (token: ScriptToken): string | undefined => {
  switch (token) {
    case 'comment': {
      return 'text-syntax-comment';
    }
    case 'keyword': {
      return 'text-syntax-keyword';
    }
    case 'number': {
      return 'text-syntax-number';
    }
    case 'string': {
      return 'text-syntax-string';
    }
    case 'plain': {
      return undefined;
    }
  }
};

const lineRowClassName = (kind: ScriptDiffLineKind): string => {
  switch (kind) {
    case 'add': {
      return 'whitespace-pre-wrap break-words bg-diff-add-surface text-diff-add-text';
    }
    case 'del': {
      return 'whitespace-pre-wrap break-words bg-diff-delete-surface text-diff-delete-text';
    }
    case 'context': {
      return 'whitespace-pre-wrap break-words text-foreground-muted';
    }
  }
};

const linePrefix = (kind: ScriptDiffLineKind): string => {
  switch (kind) {
    case 'add': {
      return '+';
    }
    case 'del': {
      return '-';
    }
    case 'context': {
      return ' ';
    }
  }
};

const terminatorMarker = (
  terminator: string
): { description: string; label: string } | undefined => {
  switch (terminator) {
    case '\u2028': {
      return { description: 'Unicode line separator U+2028', label: '[U+2028]' };
    }
    case '\u2029': {
      return { description: 'Unicode paragraph separator U+2029', label: '[U+2029]' };
    }
    case '\r\n': {
      return { description: 'Carriage return + line feed', label: '[CRLF]' };
    }
    case '\r': {
      return { description: 'Carriage return', label: '[CR]' };
    }
    case '\n': {
      return { description: 'Line feed', label: '[LF]' };
    }
    default: {
      return undefined;
    }
  }
};

/**
 * Memoized on primitive kind, text, and leadingTerminator so rebuilds of the
 * diff reuse the rendered row (and its highlight) when the row itself did not
 * change.
 */
// eslint-disable-next-line prefer-arrow-callback -- named function expression preserves component identity in React DevTools
const DiffLine = memo(function DiffLine({
  kind,
  text,
  leadingTerminator,
}: {
  kind: ScriptDiffLineKind;
  text: string;
  leadingTerminator?: string | undefined;
}): JSX.Element {
  const marker =
    leadingTerminator === undefined || leadingTerminator === ''
      ? undefined
      : terminatorMarker(leadingTerminator);
  return (
    <div className={lineRowClassName(kind)}>
      {linePrefix(kind)}
      {marker ? (
        <span className="text-foreground-subtle" title={marker.description}>
          {marker.label}
        </span>
      ) : null}
      {highlightScriptLine(text).map((span, index) => (
        // eslint-disable-next-line react/no-array-index-key -- token plus position is the stable key for a static line's spans
        <span className={syntaxClassName(span.token)} key={`${span.token}:${index}`}>
          {span.text}
        </span>
      ))}
    </div>
  );
});

const DiffHunk = ({ hunk }: { hunk: ScriptDiffHunk }): JSX.Element => (
  <>
    <div className="whitespace-pre-wrap break-words text-foreground-subtle">{hunk.header}</div>
    {hunk.lines.map((line, index) => (
      <DiffLine
        // eslint-disable-next-line react/no-array-index-key -- header plus position is the stable key for a static hunk's rows
        key={`${hunk.header}:${index}`}
        kind={line.kind}
        leadingTerminator={line.leadingTerminator}
        text={line.text}
      />
    ))}
  </>
);

const unicodeLineSeparators = (script: string): string[] => {
  const separators: string[] = [];
  if (script.includes('\u2028')) {
    separators.push('U+2028');
  }
  if (script.includes('\u2029')) {
    separators.push('U+2029');
  }
  return separators;
};

const PlainScriptBlock = ({ script }: { script: string }): JSX.Element => {
  const separators = unicodeLineSeparators(script);
  return (
    <div className="space-y-1">
      <CollapsibleCodeBlock
        code={script.replaceAll(/\r\n|[\r\n\u2028\u2029]/g, '\n')}
        forceExpanded
      />
      {separators.length > 0 ? (
        <p className="type-label text-foreground-subtle">
          Unicode line separators: {separators.join(', ')}
        </p>
      ) : null}
    </div>
  );
};

/**
 * Memoized so parent state changes (saving, save errors, ancestor re-renders)
 * with unchanged scripts skip the O(N * M) diff and per-line highlighting.
 */
// eslint-disable-next-line prefer-arrow-callback -- named function expression preserves component identity in React DevTools
export const WorkflowScriptDiff = memo(function WorkflowScriptDiff({
  newScript,
  oldScript,
}: {
  newScript: string;
  oldScript: string | undefined;
}): JSX.Element {
  if (oldScript === undefined) {
    return (
      <div className="space-y-1">
        <p className={labelClass}>Script</p>
        <PlainScriptBlock script={newScript} />
      </div>
    );
  }

  const diff = buildUnifiedScriptDiff(oldScript, newScript);

  if (diff.kind === 'unchanged') {
    return (
      <div className="space-y-1">
        <p className={labelClass}>Script (unchanged)</p>
        <PlainScriptBlock script={newScript} />
      </div>
    );
  }

  if (diff.kind === 'tooLarge') {
    return (
      <div className="space-y-1">
        <p className={labelClass}>Script</p>
        <p className={labelClass}>Script too large to diff line by line.</p>
        <PlainScriptBlock script={newScript} />
      </div>
    );
  }

  return (
    <div aria-label="Script changes" className="space-y-1">
      <p className={labelClass}>Script changes</p>
      <div className="font-mono text-xs leading-4">
        {diff.hunks.map(hunk => (
          <DiffHunk hunk={hunk} key={hunk.header} />
        ))}
      </div>
    </div>
  );
});
