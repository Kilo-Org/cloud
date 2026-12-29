function stripAnsi(raw: string): string {
  // eslint-disable-next-line no-control-regex
  return raw.replaceAll(/\u001B\[[0-?]*[ -/]*[@-~]/g, '');
}

/**
 * Collapses carriage-return progress frames to the last non-empty frame on
 * each line, and turns CRLF endings into plain newlines. Trailing `\r` frames
 * that are empty after ANSI stripping do not hide the text before them.
 */
function collapseCarriageReturns(text: string): string {
  const length = text.length;
  const parts: string[] = [];
  let lineStart = 0;
  let nextCr = text.indexOf('\r');

  while (lineStart <= length) {
    if (nextCr !== -1 && nextCr < lineStart) {
      nextCr = text.indexOf('\r', lineStart);
    }

    const newline = text.indexOf('\n', lineStart);
    const lineEnd = newline === -1 ? length : newline;
    let effectiveEnd = lineEnd;
    if (newline !== -1 && effectiveEnd > lineStart && text.codePointAt(effectiveEnd - 1) === 13) {
      effectiveEnd -= 1;
    }

    if (nextCr === -1 || nextCr >= effectiveEnd) {
      if (effectiveEnd > lineStart) {
        parts.push(text.slice(lineStart, effectiveEnd));
      }
    } else {
      let frameEnd = effectiveEnd;
      while (frameEnd > lineStart) {
        const previousCr = text.lastIndexOf('\r', frameEnd - 1);
        const frameStart = previousCr >= lineStart ? previousCr + 1 : lineStart;
        if (frameEnd > frameStart) {
          parts.push(text.slice(frameStart, frameEnd));
          break;
        }
        if (previousCr < lineStart) {
          break;
        }
        frameEnd = previousCr;
      }
    }

    if (newline === -1) {
      break;
    }
    parts.push('\n');
    lineStart = newline + 1;
  }

  return parts.join('');
}

export function normalizeTerminalOutput(output: string): string {
  if (output.length === 0) {
    return '';
  }

  const hasEsc = output.includes('\u001B');
  const hasCr = output.includes('\r');
  if (!hasEsc && !hasCr) {
    return output;
  }

  let text = output;
  if (hasEsc) {
    text = stripAnsi(text);
  }
  if (!text.includes('\r')) {
    return text;
  }
  return collapseCarriageReturns(text);
}
