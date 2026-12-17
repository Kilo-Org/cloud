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

const countLineBreaks = (code: string, end: number): number => {
  let breaks = 0;
  for (let index = 0; index < end; index++) {
    const current = code.codePointAt(index);
    if (current === 13) {
      breaks++;
      if (index + 1 < end && code.codePointAt(index + 1) === 10) {
        index++;
      }
    } else if (current === 10) {
      breaks++;
    }
  }
  return breaks;
};

/** Trailing-newline tolerant line count (a trailing `\n` does not create a phantom empty line). */
export const countCodeLines = (code: string): number => {
  const end = contentEnd(code);
  if (end === 0) {
    return 0;
  }
  return 1 + countLineBreaks(code, end);
};

export const isCollapsible = (code: string): boolean => {
  const end = contentEnd(code);
  if (end === 0) {
    return false;
  }

  let breaks = 0;
  for (let index = 0; index < end; index++) {
    const current = code.codePointAt(index);
    if (current === 13) {
      breaks++;
      if (index + 1 < end && code.codePointAt(index + 1) === 10) {
        index++;
      }
    } else if (current === 10) {
      breaks++;
    }

    if (breaks >= COLLAPSE_LINE_THRESHOLD) {
      return true;
    }
  }
  return false;
};

/** First {@link COLLAPSE_PREVIEW_LINES} lines of the code block. */
export const previewCode = (code: string): string => {
  const end = contentEnd(code);
  if (end === 0) {
    return '';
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
        break;
      }
      if (!previewComplete) {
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
        break;
      }
      breaks++;
    }
  }

  const prefix = code.slice(0, cut);
  if (!hasCarriageReturn) {
    return prefix;
  }
  return prefix.replaceAll('\r\n', '\n').replaceAll('\r', '\n');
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

export type CodeBlockChrome = 'plain' | 'expanded-no-chrome' | 'collapsible';

/**
 * Pure render decision for an assistant markdown code block.
 * - plain: short block, identical to default ReactMarkdown output
 * - expanded-no-chrome: long block while this message is still streaming
 * - collapsible: long finalized block with collapse chrome
 */
export const resolveCodeBlockChrome = ({
  collapsible,
  forceExpanded,
}: {
  readonly collapsible: boolean;
  readonly forceExpanded: boolean;
}): CodeBlockChrome => {
  if (!collapsible) {
    return 'plain';
  }

  if (forceExpanded) {
    return 'expanded-no-chrome';
  }

  return 'collapsible';
};
