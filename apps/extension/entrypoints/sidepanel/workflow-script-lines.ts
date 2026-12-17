/**
 * Line splitter for workflow scripts. Splits on ECMA-262 line terminator
 * sequences, except U+2028/U+2029 inside string and template literals: since
 * ES2019 those are valid literal characters, and splitting on them could turn
 * executable code after the closing quote into a misleading comment row.
 */
const isUniversalLineTerminator = (character: string | undefined): boolean =>
  character === '\u2028' || character === '\u2029';

export const splitScriptLines = (script: string): string[] => {
  if (script === '') {
    return [];
  }
  const lines: string[] = [];
  let lineStart = 0;
  let quote: "'" | '"' | '`' | undefined = undefined;
  let lineComment = false;
  let blockComment = false;
  let lineContinuation = false;
  let index = 0;

  const pushLine = (terminatorLength: number, preserveQuote = false): void => {
    lines.push(script.slice(lineStart, index));
    index += terminatorLength;
    lineStart = index;
    if (!preserveQuote) {
      quote = undefined;
    }
    lineComment = false;
    lineContinuation = false;
  };
  const lineTerminatorLength = (): number => {
    if (script[index] === '\r' && script[index + 1] === '\n') {
      return 2;
    }
    const character = script[index];
    return character === '\r' || character === '\n' || isUniversalLineTerminator(character) ? 1 : 0;
  };

  while (index < script.length) {
    const character = script[index];
    const terminatorLength = lineTerminatorLength();
    if (lineComment) {
      if (terminatorLength > 0) {
        pushLine(terminatorLength);
      } else {
        index += 1;
      }
    } else if (blockComment) {
      if (character === '*' && script[index + 1] === '/') {
        blockComment = false;
        index += 2;
      } else if (terminatorLength > 0) {
        pushLine(terminatorLength);
      } else {
        index += 1;
      }
    } else if (quote !== undefined) {
      if (character === '\\') {
        const next = script[index + 1];
        if (next === '\r' || next === '\n') {
          // Backslash-newline is a LineContinuation: the string continues.
          lineContinuation = true;
          index += 1;
        } else {
          index += 2;
        }
      } else if (character === quote) {
        quote = undefined;
        index += 1;
      } else if (terminatorLength > 0) {
        if (isUniversalLineTerminator(character)) {
          // ES2019 allows U+2028/U+2029 inside literals.
          // Executable code after the closing quote stays on the same diff row.
          index += 1;
        } else {
          // Template literals span lines and LineContinuation keeps a quoted string open.
          // The next row therefore starts inside the literal.
          pushLine(terminatorLength, quote === '`' || lineContinuation);
        }
      } else {
        index += 1;
      }
    } else if (character === "'" || character === '"' || character === '`') {
      quote = character;
      index += 1;
    } else if (character === '/' && script[index + 1] === '/') {
      lineComment = true;
      index += 2;
    } else if (character === '/' && script[index + 1] === '*') {
      blockComment = true;
      index += 2;
    } else if (terminatorLength > 0) {
      pushLine(terminatorLength);
    } else {
      index += 1;
    }
  }
  lines.push(script.slice(lineStart));
  return lines;
};
