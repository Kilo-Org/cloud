/* eslint-disable max-lines, no-continue -- One-pass lexical state machine; each branch advances index and continues. */
/**
 * Line splitter for workflow scripts. Splits on ECMA-262 line terminator
 * sequences, except U+2028/U+2029 inside string, template, and regex literals:
 * since ES2019 those are valid literal characters in strings and templates,
 * and splitting on them could turn executable code after the closing literal
 * into a misleading comment row. Regex literals and template substitutions are
 * tracked so quotes, comment markers, and backticks inside them cannot corrupt
 * that state.
 */
type SplitContext = { braceDepth: number; kind: 'expression' } | { kind: 'template' };

const isUniversalLineTerminator = (character: string | undefined): boolean =>
  character === '\u2028' || character === '\u2029';

const isLineTerminator = (character: string | undefined): boolean =>
  character === '\r' || character === '\n' || isUniversalLineTerminator(character);

const WHITESPACE = new Set([' ', '\t', '\v', '\f', '\u00A0', '\uFEFF']);

const isWhitespace = (character: string | undefined): boolean =>
  character !== undefined && WHITESPACE.has(character);

const isIdentifierStart = (character: string | undefined): boolean => {
  if (
    character === undefined ||
    character === '\u00A0' ||
    character === '\uFEFF' ||
    isLineTerminator(character)
  ) {
    return false;
  }
  const code = character.codePointAt(0) ?? 0;
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    character === '_' ||
    character === '$' ||
    code > 127
  );
};

const isIdentifierPart = (character: string | undefined): boolean => {
  if (character === undefined) {
    return false;
  }
  const code = character.codePointAt(0) ?? 0;
  return isIdentifierStart(character) || (code >= 48 && code <= 57);
};

// Keywords after which an expression (and therefore a regex literal) may start.
const REGEX_PRECEDING_KEYWORD =
  /^(?:await|case|delete|do|else|extends|in|instanceof|new|of|return|throw|typeof|void|yield)$/;

// Keywords whose parenthesized clause can be followed by a statement where a
// Regex literal is valid (`if (x) /re/.test(y)`).
const CONTROL_KEYWORD = /^(?:catch|for|if|switch|while|with)$/;

// Keywords after which a `{` opens a block statement rather than an object.
const BLOCK_KEYWORD = /^(?:catch|do|else|finally|try)$/;

const OPERATOR_CHARACTERS = ',;?=!&|*%^~<>';

export const splitScriptLines = (script: string): string[] => {
  if (script === '') {
    return [];
  }
  const lines: string[] = [];
  let lineStart = 0;
  let quote: "'" | '"' | undefined = undefined;
  let regexLiteral = false;
  let regexCharClass = false;
  let lineComment = false;
  let blockComment = false;
  let lineContinuation = false;
  let regexAllowed = true;
  let pendingControlParen = false;
  let pendingFunctionParen = false;
  let pendingFunctionIsDeclaration = false;
  let pendingAsyncDeclaration = false;
  let pendingClassBody:
    | { braceDepth: number; declaration: boolean; parenDepth: number }
    | undefined = undefined;
  let nextBraceIsBlock = true;
  let afterPropertyAccess = false;
  let pendingLabel = false;
  let pendingCaseClause = false;
  let pendingBreakKeyword = false;
  let restrictedStatementEnd = false;
  const parenStack: boolean[] = [];
  const braceStack: ('block' | 'object')[] = [];
  const contexts: SplitContext[] = [{ braceDepth: 0, kind: 'expression' }];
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
    if (restrictedStatementEnd) {
      regexAllowed = true;
    }
    restrictedStatementEnd = false;
    pendingBreakKeyword = false;
  };
  const lineTerminatorLength = (): number => {
    if (script[index] === '\r' && script[index + 1] === '\n') {
      return 2;
    }
    const character = script[index];
    return character === '\r' || character === '\n' || isUniversalLineTerminator(character) ? 1 : 0;
  };
  const skipEscape = (): void => {
    const next = script[index + 1];
    if (next === '\r' || next === '\n') {
      // Backslash-newline is a LineContinuation: the literal continues.
      lineContinuation = true;
      index += 1;
    } else {
      index += 2;
    }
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
      continue;
    }
    if (blockComment) {
      if (character === '*' && script[index + 1] === '/') {
        blockComment = false;
        index += 2;
      } else if (terminatorLength > 0) {
        pushLine(terminatorLength);
      } else {
        index += 1;
      }
      continue;
    }
    if (quote !== undefined) {
      if (character === '\\') {
        skipEscape();
      } else if (character === quote) {
        quote = undefined;
        regexAllowed = false;
        nextBraceIsBlock = false;
        index += 1;
      } else if (terminatorLength > 0) {
        if (isUniversalLineTerminator(character)) {
          // ES2019 allows U+2028/U+2029 inside literals.
          // Executable code after the closing quote stays on the same diff row.
          index += 1;
        } else {
          // LineContinuation keeps a quoted string open; the next row starts inside it.
          pushLine(terminatorLength, lineContinuation);
        }
      } else {
        index += 1;
      }
      continue;
    }
    if (regexLiteral) {
      if (character === '\\') {
        if (isLineTerminator(script[index + 1])) {
          // A line terminator cannot be part of a regex literal; let the loop split it.
          regexLiteral = false;
          index += 1;
        } else {
          index += 2;
        }
      } else if (terminatorLength > 0) {
        // Invalid regex literal: stop tracking it so the line terminator splits.
        regexLiteral = false;
      } else if (regexCharClass) {
        if (character === ']') {
          regexCharClass = false;
        }
        index += 1;
      } else if (character === '[') {
        regexCharClass = true;
        index += 1;
      } else if (character === '/') {
        regexLiteral = false;
        regexAllowed = false;
        nextBraceIsBlock = false;
        index += 1;
      } else {
        index += 1;
      }
      continue;
    }

    const context = contexts.at(-1);
    if (context === undefined) {
      break;
    }
    if (context.kind === 'template') {
      if (character === '\\') {
        skipEscape();
      } else if (character === '`') {
        contexts.pop();
        regexAllowed = false;
        nextBraceIsBlock = false;
        index += 1;
      } else if (character === '$' && script[index + 1] === '{') {
        contexts.push({ braceDepth: 0, kind: 'expression' });
        regexAllowed = true;
        pendingControlParen = false;
        nextBraceIsBlock = false;
        index += 2;
      } else if (terminatorLength > 0) {
        if (isUniversalLineTerminator(character)) {
          // ES2019 allows U+2028/U+2029 inside template literals.
          index += 1;
        } else {
          // Template literals span lines; the next row starts inside the literal.
          pushLine(terminatorLength);
        }
      } else {
        index += 1;
      }
      continue;
    }

    // Comments do not end or start token context, so lookbehind state such as
    // `async /* note */ function` survives them.
    if (character === '/' && script[index + 1] === '/') {
      lineComment = true;
      index += 2;
      continue;
    }
    if (character === '/' && script[index + 1] === '*') {
      blockComment = true;
      index += 2;
      continue;
    }

    if (
      pendingFunctionParen &&
      terminatorLength === 0 &&
      !isWhitespace(character) &&
      character !== '*' &&
      character !== '(' &&
      !isIdentifierStart(character)
    ) {
      pendingFunctionParen = false;
    }
    // Single-token context such as `obj.in` expires after the next token.
    const followsMemberAccess = afterPropertyAccess;
    const followsAsyncDeclaration = pendingAsyncDeclaration;
    const followsStatementLabel = pendingLabel;
    const followsBreakKeyword = pendingBreakKeyword;
    if (terminatorLength === 0 && !isWhitespace(character)) {
      afterPropertyAccess = false;
      pendingAsyncDeclaration = false;
      pendingLabel = false;
      pendingBreakKeyword = false;
      restrictedStatementEnd = false;
    }

    if (character === "'" || character === '"') {
      quote = character;
      pendingControlParen = false;
      index += 1;
    } else if (character === '`') {
      contexts.push({ kind: 'template' });
      pendingControlParen = false;
      pendingFunctionParen = false;
      nextBraceIsBlock = false;
      index += 1;
    } else if (character === '/') {
      if (regexAllowed) {
        regexLiteral = true;
        regexCharClass = false;
        regexAllowed = false;
      } else {
        regexAllowed = true;
      }
      pendingControlParen = false;
      nextBraceIsBlock = false;
      index += 1;
    } else if (character === '(') {
      parenStack.push(
        pendingControlParen || (pendingFunctionParen && pendingFunctionIsDeclaration)
      );
      pendingControlParen = false;
      pendingFunctionParen = false;
      regexAllowed = true;
      nextBraceIsBlock = false;
      index += 1;
    } else if (character === ')') {
      regexAllowed = parenStack.pop() ?? false;
      nextBraceIsBlock = regexAllowed;
      pendingControlParen = false;
      index += 1;
    } else if (character === '[') {
      regexAllowed = true;
      nextBraceIsBlock = false;
      pendingControlParen = false;
      index += 1;
    } else if (character === ']') {
      regexAllowed = false;
      nextBraceIsBlock = false;
      pendingControlParen = false;
      index += 1;
    } else if (character === '{') {
      if (
        pendingClassBody !== undefined &&
        pendingClassBody.parenDepth === parenStack.length &&
        pendingClassBody.braceDepth === braceStack.length
      ) {
        braceStack.push(pendingClassBody.declaration ? 'block' : 'object');
        pendingClassBody = undefined;
      } else {
        braceStack.push(nextBraceIsBlock ? 'block' : 'object');
      }
      context.braceDepth += 1;
      regexAllowed = true;
      pendingControlParen = false;
      index += 1;
    } else if (character === '}') {
      pendingControlParen = false;
      pendingCaseClause = false;
      if (context.braceDepth > 0) {
        context.braceDepth -= 1;
        regexAllowed = braceStack.pop() === 'block';
        nextBraceIsBlock = regexAllowed;
      } else if (contexts.length > 1) {
        contexts.pop();
        nextBraceIsBlock = false;
      } else {
        regexAllowed = false;
        nextBraceIsBlock = false;
      }
      index += 1;
    } else if (character === '+' || character === '-') {
      if (script[index + 1] === character) {
        index += 2;
      } else {
        // A single sign starts an expression; doubled signs preserve operand state.
        regexAllowed = true;
        index += 1;
      }
      nextBraceIsBlock = false;
      pendingControlParen = false;
    } else if (character === ':') {
      regexAllowed = true;
      nextBraceIsBlock = followsStatementLabel || pendingCaseClause;
      pendingCaseClause = false;
      pendingControlParen = false;
      index += 1;
    } else if (character !== undefined && OPERATOR_CHARACTERS.includes(character)) {
      regexAllowed = true;
      nextBraceIsBlock = character === ';';
      if (character === ';') {
        pendingClassBody = undefined;
        pendingCaseClause = false;
      }
      pendingControlParen = false;
      index += 1;
    } else if (isWhitespace(character)) {
      index += 1;
    } else if (terminatorLength > 0) {
      pushLine(terminatorLength);
    } else if (isIdentifierStart(character)) {
      let end = index + 1;
      while (isIdentifierPart(script[end])) {
        end += 1;
      }
      const word = script.slice(index, end);
      if (followsMemberAccess) {
        // A keyword-named property is an identifier, not a keyword; a following
        // `/` is division rather than a regex literal.
        regexAllowed = false;
        nextBraceIsBlock = false;
        pendingControlParen = false;
        pendingFunctionParen = false;
        index = end;
        continue;
      }
      const wasAtStatementStart = nextBraceIsBlock;
      regexAllowed = REGEX_PRECEDING_KEYWORD.test(word);
      pendingControlParen = CONTROL_KEYWORD.test(word);
      if (wasAtStatementStart) {
        pendingLabel = true;
      }
      if (word === 'function') {
        pendingFunctionParen = true;
        pendingFunctionIsDeclaration = wasAtStatementStart || followsAsyncDeclaration;
      }
      if (word === 'async' && wasAtStatementStart) {
        pendingAsyncDeclaration = true;
      }
      if (word === 'class') {
        pendingClassBody = {
          braceDepth: braceStack.length,
          declaration: wasAtStatementStart,
          parenDepth: parenStack.length,
        };
      }
      if (word === 'case' || word === 'default') {
        pendingCaseClause = true;
      }
      if (word === 'break' || word === 'continue') {
        pendingBreakKeyword = true;
        restrictedStatementEnd = true;
      } else if (word === 'debugger' || followsBreakKeyword) {
        restrictedStatementEnd = true;
      }
      nextBraceIsBlock = BLOCK_KEYWORD.test(word);
      index = end;
    } else {
      // Numbers, property dots, and other operand-completing characters.
      regexAllowed = false;
      nextBraceIsBlock = false;
      pendingControlParen = false;
      if (character === '.') {
        afterPropertyAccess = true;
      }
      index += 1;
    }
  }
  lines.push(script.slice(lineStart));
  return lines;
};
