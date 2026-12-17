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

type ParenKind =
  | 'control'
  | 'for'
  | 'switch'
  | 'functionDeclaration'
  | 'functionExpression'
  | 'expression';

interface ForHeaderState {
  braceDepth: number;
  bracketDepth: number;
  context: SplitContext;
  seenOf: boolean;
  seenSemicolon: boolean;
}

interface ParenFrame {
  forHeader: ForHeaderState | undefined;
  kind: ParenKind;
}

interface BraceFrame {
  allowsRegexAfterClose: boolean;
  isClassBody?: boolean;
  kind: 'block' | 'object' | 'switch' | 'body';
}

interface PendingClassBody {
  braceDepth: number;
  bracketDepth: number;
  context: SplitContext;
  declaration: boolean;
  parenDepth: number;
  stage: 'start' | 'extends';
}

const isUniversalLineTerminator = (character: string | undefined): boolean =>
  character === '\u2028' || character === '\u2029';

const isLineTerminator = (character: string | undefined): boolean =>
  character === '\r' || character === '\n' || isUniversalLineTerminator(character);

// ECMA-262 WhiteSpace: ASCII whitespace, NBSP, all Space_Separator code points, BOM.
const WHITESPACE = new Set([
  ' ',
  '\t',
  '\v',
  '\f',
  '\u00A0',
  '\u1680',
  '\u2000',
  '\u2001',
  '\u2002',
  '\u2003',
  '\u2004',
  '\u2005',
  '\u2006',
  '\u2007',
  '\u2008',
  '\u2009',
  '\u200A',
  '\u202F',
  '\u205F',
  '\u3000',
  '\uFEFF',
]);

const isWhitespace = (character: string | undefined): boolean =>
  character !== undefined && WHITESPACE.has(character);

const isIdentifierStart = (character: string | undefined): boolean => {
  if (character === undefined || isWhitespace(character) || isLineTerminator(character)) {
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

const hexDigitValue = (character: string | undefined): number => {
  if (character === undefined) {
    return -1;
  }
  const code = character.codePointAt(0) ?? 0;
  if (code >= 48 && code <= 57) {
    return code - 48;
  }
  if (code >= 65 && code <= 70) {
    return code - 55;
  }
  if (code >= 97 && code <= 102) {
    return code - 87;
  }
  return -1;
};

const readUnicodeEscape = (
  source: string,
  start: number
): { codePoint: number; length: number } | undefined => {
  if (source[start] !== '\\' || source[start + 1] !== 'u') {
    return undefined;
  }
  if (source[start + 2] === '{') {
    let cursor = start + 3;
    let value = 0;
    let digits = 0;
    while (cursor < source.length && source[cursor] !== '}') {
      const digit = hexDigitValue(source[cursor]);
      if (digit < 0) {
        return undefined;
      }
      value = value * 16 + digit;
      if (value > 1_114_111) {
        return undefined;
      }
      digits += 1;
      cursor += 1;
    }
    if (digits === 0 || source[cursor] !== '}') {
      return undefined;
    }
    return { codePoint: value, length: cursor - start + 1 };
  }
  let value = 0;
  for (let offset = 2; offset < 6; offset += 1) {
    const digit = hexDigitValue(source[start + offset]);
    if (digit < 0) {
      return undefined;
    }
    value = value * 16 + digit;
  }
  return { codePoint: value, length: 6 };
};

const isIdentifierEscapeStart = (source: string, start: number): boolean => {
  if (source[start] !== '\\') {
    return false;
  }
  const escape = readUnicodeEscape(source, start);
  return escape !== undefined && isIdentifierStart(String.fromCodePoint(escape.codePoint));
};

const scanIdentifierEnd = (source: string, start: number) => {
  let cursor = start;
  let hasEscape = false;
  let first = true;
  while (cursor < source.length) {
    const character = source[cursor];
    if (character === '\\') {
      const escape = readUnicodeEscape(source, cursor);
      if (escape === undefined) {
        break;
      }
      const decoded = String.fromCodePoint(escape.codePoint);
      if (first ? !isIdentifierStart(decoded) : !isIdentifierPart(decoded)) {
        break;
      }
      hasEscape = true;
      cursor += escape.length;
      first = false;
      continue;
    }
    if (first ? isIdentifierStart(character) : isIdentifierPart(character)) {
      cursor += 1;
      first = false;
      continue;
    }
    break;
  }
  return { end: cursor, hasEscape };
};

// Keywords after which an expression (and therefore a regex literal) may start.
// `of` is contextual and handled separately inside a for-of header.
const REGEX_PRECEDING_KEYWORD =
  /^(?:await|case|delete|do|else|extends|in|instanceof|new|return|throw|typeof|void|yield)$/;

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
  let pendingControlKind: 'for' | 'switch' | 'control' | undefined = undefined;
  let pendingForAwait = false;
  let pendingSwitchBrace = false;
  let pendingBodyBrace = false;
  let pendingFunctionParen = false;
  let pendingFunctionIsDeclaration = false;
  let pendingAsyncDeclaration = false;
  const pendingClassBodies: PendingClassBody[] = [];
  let nextBraceIsBlock = true;
  let nextBraceCloseAllowsRegex = true;
  let afterPropertyAccess = false;
  let pendingLabel = false;
  let pendingCaseClause: number | undefined = undefined;
  let pendingBreakKeyword = false;
  let restrictedStatementEnd = false;
  let statementMayEnd = false;
  let bracketDepth = 0;
  let lastTokenKind: 'bindingKeyword' | 'none' | 'operand' | 'other' = 'none';
  const parenStack: ParenFrame[] = [];
  const braceStack: BraceFrame[] = [];
  const ternaryDepths: number[] = [0];
  const contexts: SplitContext[] = [{ braceDepth: 0, kind: 'expression' }];
  let index = 0;

  const activeForHeader = (splitContext: SplitContext): ForHeaderState | undefined => {
    const frame = parenStack.at(-1);
    const header = frame?.kind === 'for' ? frame.forHeader : undefined;
    if (
      header === undefined ||
      header.context !== splitContext ||
      header.braceDepth !== braceStack.length ||
      header.bracketDepth !== bracketDepth
    ) {
      return undefined;
    }
    return header;
  };
  const recordForHeaderSemicolon = (splitContext: SplitContext): void => {
    const header = activeForHeader(splitContext);
    if (header !== undefined) {
      header.seenSemicolon = true;
    }
  };
  const nextSignificantCharacter = (from: number): string | undefined => {
    let cursor = from;
    while (
      cursor < script.length &&
      (isWhitespace(script[cursor]) || isLineTerminator(script[cursor]))
    ) {
      cursor += 1;
    }
    return script[cursor];
  };

  const discardPendingClassStart = (): void => {
    const pending = pendingClassBodies.at(-1);
    if (pending?.stage === 'start') {
      pendingClassBodies.pop();
    }
  };
  const popTernaryDepth = (): void => {
    if (ternaryDepths.length > 1) {
      ternaryDepths.pop();
    }
  };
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
      nextBraceIsBlock = true;
      nextBraceCloseAllowsRegex = true;
    } else if (statementMayEnd) {
      // A line break after an expression-ending token can end the statement via
      // ASI, so the next token starts a statement unless it continues the
      // Expression (a leading `{`, `function`, or `class` cannot).
      nextBraceIsBlock = true;
      nextBraceCloseAllowsRegex = true;
    }
    restrictedStatementEnd = false;
    pendingBreakKeyword = false;
    statementMayEnd = false;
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
        nextBraceCloseAllowsRegex = false;
        statementMayEnd = true;
        lastTokenKind = 'operand';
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
        nextBraceCloseAllowsRegex = false;
        statementMayEnd = true;
        lastTokenKind = 'operand';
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
        nextBraceCloseAllowsRegex = false;
        statementMayEnd = true;
        lastTokenKind = 'operand';
        index += 1;
      } else if (character === '$' && script[index + 1] === '{') {
        contexts.push({ braceDepth: 0, kind: 'expression' });
        regexAllowed = true;
        pendingControlParen = false;
        pendingControlKind = undefined;
        nextBraceIsBlock = false;
        nextBraceCloseAllowsRegex = false;
        statementMayEnd = false;
        lastTokenKind = 'other';
        ternaryDepths.push(0);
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
      character !== '\\' &&
      !isIdentifierStart(character)
    ) {
      pendingFunctionParen = false;
    }
    // Single-token context such as `obj.in` expires after the next token.
    const followsMemberAccess = afterPropertyAccess;
    const followsAsyncDeclaration = pendingAsyncDeclaration;
    const followsStatementLabel = pendingLabel;
    const followsBreakKeyword = pendingBreakKeyword;
    const followsForAwait = pendingForAwait;
    const followsSwitchBody = pendingSwitchBrace;
    const followsBodyBrace = pendingBodyBrace;
    if (terminatorLength === 0 && !isWhitespace(character)) {
      afterPropertyAccess = false;
      pendingAsyncDeclaration = false;
      pendingLabel = false;
      pendingBreakKeyword = false;
      pendingBodyBrace = false;
      pendingForAwait = false;
      pendingSwitchBrace = false;
      restrictedStatementEnd = false;
    }
    if (
      terminatorLength === 0 &&
      !isWhitespace(character) &&
      character !== '{' &&
      character !== '\\' &&
      !isIdentifierStart(character)
    ) {
      discardPendingClassStart();
    }

    if (character === "'" || character === '"') {
      quote = character;
      pendingControlParen = false;
      pendingControlKind = undefined;
      nextBraceIsBlock = false;
      nextBraceCloseAllowsRegex = false;
      statementMayEnd = false;
      lastTokenKind = 'other';
      index += 1;
    } else if (character === '`') {
      contexts.push({ kind: 'template' });
      pendingControlParen = false;
      pendingControlKind = undefined;
      pendingFunctionParen = false;
      nextBraceIsBlock = false;
      nextBraceCloseAllowsRegex = false;
      statementMayEnd = false;
      lastTokenKind = 'other';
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
      pendingControlKind = undefined;
      nextBraceIsBlock = false;
      nextBraceCloseAllowsRegex = false;
      statementMayEnd = false;
      lastTokenKind = 'other';
      index += 1;
    } else if (character === '(') {
      let kind: ParenKind = 'expression';
      if (pendingControlParen) {
        kind = pendingControlKind ?? 'control';
      } else if (pendingFunctionParen) {
        kind = pendingFunctionIsDeclaration ? 'functionDeclaration' : 'functionExpression';
      }
      parenStack.push({
        forHeader:
          kind === 'for'
            ? {
                braceDepth: braceStack.length,
                bracketDepth,
                context,
                seenOf: false,
                seenSemicolon: false,
              }
            : undefined,
        kind,
      });
      pendingControlParen = false;
      pendingControlKind = undefined;
      pendingFunctionParen = false;
      regexAllowed = true;
      nextBraceIsBlock = false;
      nextBraceCloseAllowsRegex = false;
      statementMayEnd = false;
      lastTokenKind = 'other';
      ternaryDepths.push(0);
      index += 1;
    } else if (character === ')') {
      const frame = parenStack.pop();
      const kind = frame?.kind ?? 'expression';
      regexAllowed =
        kind === 'control' ||
        kind === 'for' ||
        kind === 'switch' ||
        kind === 'functionDeclaration' ||
        kind === 'functionExpression';
      nextBraceIsBlock = true;
      nextBraceCloseAllowsRegex =
        kind === 'control' || kind === 'for' || kind === 'switch' || kind === 'functionDeclaration';
      if (kind === 'switch') {
        pendingSwitchBrace = true;
      }
      if (kind === 'functionDeclaration' || kind === 'functionExpression') {
        pendingBodyBrace = true;
      }
      pendingControlParen = false;
      pendingControlKind = undefined;
      statementMayEnd = kind === 'expression';
      lastTokenKind = 'operand';
      popTernaryDepth();
      index += 1;
    } else if (character === '[') {
      bracketDepth += 1;
      regexAllowed = true;
      nextBraceIsBlock = false;
      nextBraceCloseAllowsRegex = false;
      pendingControlParen = false;
      pendingControlKind = undefined;
      statementMayEnd = false;
      lastTokenKind = 'other';
      index += 1;
    } else if (character === ']') {
      bracketDepth = Math.max(0, bracketDepth - 1);
      regexAllowed = false;
      nextBraceIsBlock = false;
      nextBraceCloseAllowsRegex = false;
      pendingControlParen = false;
      pendingControlKind = undefined;
      statementMayEnd = true;
      lastTokenKind = 'operand';
      index += 1;
    } else if (character === '{') {
      const pendingClass = pendingClassBodies.at(-1);
      const matchesClass =
        pendingClass !== undefined &&
        pendingClass.context === context &&
        pendingClass.braceDepth === braceStack.length &&
        pendingClass.parenDepth === parenStack.length &&
        pendingClass.bracketDepth === bracketDepth &&
        !followsBodyBrace &&
        (pendingClass.stage === 'start' || lastTokenKind === 'operand');
      let frame: BraceFrame = { allowsRegexAfterClose: false, kind: 'body' };
      if (followsSwitchBody) {
        frame = { allowsRegexAfterClose: true, kind: 'switch' };
      } else if (pendingClass !== undefined && matchesClass) {
        pendingClassBodies.pop();
        frame = pendingClass.declaration
          ? { allowsRegexAfterClose: true, isClassBody: true, kind: 'block' }
          : { allowsRegexAfterClose: false, isClassBody: true, kind: 'body' };
      } else if (followsBodyBrace && !nextBraceIsBlock) {
        // An arrow body brace is a statement region whose closing `}` ends an
        // Expression, not a statement block.
        frame = { allowsRegexAfterClose: false, kind: 'body' };
      } else if (!nextBraceIsBlock) {
        frame = { allowsRegexAfterClose: false, kind: 'object' };
      } else if (nextBraceCloseAllowsRegex) {
        frame = { allowsRegexAfterClose: true, kind: 'block' };
      }
      braceStack.push(frame);
      context.braceDepth += 1;
      regexAllowed = true;
      nextBraceIsBlock = frame.kind !== 'object';
      nextBraceCloseAllowsRegex = frame.kind !== 'object';
      pendingControlParen = false;
      pendingControlKind = undefined;
      statementMayEnd = false;
      lastTokenKind = 'other';
      ternaryDepths.push(0);
      index += 1;
    } else if (character === '}') {
      pendingControlParen = false;
      pendingControlKind = undefined;
      if (context.braceDepth > 0) {
        context.braceDepth -= 1;
        const frame = braceStack.pop();
        regexAllowed = frame?.allowsRegexAfterClose ?? false;
        nextBraceIsBlock = regexAllowed;
        nextBraceCloseAllowsRegex = regexAllowed;
        popTernaryDepth();
      } else if (contexts.length > 1) {
        contexts.pop();
        regexAllowed = false;
        nextBraceIsBlock = false;
        nextBraceCloseAllowsRegex = false;
        popTernaryDepth();
      } else {
        regexAllowed = false;
        nextBraceIsBlock = false;
        nextBraceCloseAllowsRegex = false;
      }
      if (pendingCaseClause !== undefined && pendingCaseClause > ternaryDepths.length) {
        pendingCaseClause = undefined;
      }
      statementMayEnd = true;
      lastTokenKind = 'operand';
      index += 1;
    } else if (character === '+' || character === '-') {
      if (script[index + 1] === character) {
        lastTokenKind = 'operand';
        index += 2;
      } else {
        // A single sign starts an expression; doubled signs preserve operand state.
        regexAllowed = true;
        statementMayEnd = false;
        lastTokenKind = 'other';
        index += 1;
      }
      nextBraceIsBlock = false;
      nextBraceCloseAllowsRegex = true;
      pendingControlParen = false;
      pendingControlKind = undefined;
    } else if (character === ':') {
      regexAllowed = true;
      const depth = ternaryDepths.length;
      const topTernary = ternaryDepths[depth - 1] ?? 0;
      if (topTernary > 0) {
        ternaryDepths[depth - 1] = topTernary - 1;
        nextBraceIsBlock = false;
      } else {
        const isCaseClause = pendingCaseClause === depth;
        nextBraceIsBlock = followsStatementLabel || isCaseClause;
        if (isCaseClause) {
          pendingCaseClause = undefined;
        }
      }
      nextBraceCloseAllowsRegex = true;
      pendingControlParen = false;
      pendingControlKind = undefined;
      statementMayEnd = false;
      lastTokenKind = 'other';
      index += 1;
    } else if (character === '?') {
      const nextCharacter = script[index + 1];
      const afterDot = script[index + 2];
      const isOptionalChain =
        nextCharacter === '.' && !(afterDot !== undefined && afterDot >= '0' && afterDot <= '9');
      if (nextCharacter === '?') {
        index += 2;
        afterPropertyAccess = false;
      } else if (isOptionalChain) {
        index += 2;
        afterPropertyAccess = true;
      } else {
        const topIndex = ternaryDepths.length - 1;
        ternaryDepths[topIndex] = (ternaryDepths[topIndex] ?? 0) + 1;
        index += 1;
      }
      regexAllowed = true;
      nextBraceIsBlock = false;
      nextBraceCloseAllowsRegex = true;
      pendingControlParen = false;
      pendingControlKind = undefined;
      statementMayEnd = false;
      lastTokenKind = 'other';
    } else if (character !== undefined && OPERATOR_CHARACTERS.includes(character)) {
      if (character === '=' && script[index + 1] === '>') {
        // Arrow function body brace is a statement region whose closing `}`
        // Ends an expression, not a statement block. Do not set
        // `nextBraceIsBlock` here: a concise body may begin with `class` or
        // `function`, which are expressions, not declarations.
        index += 2;
        regexAllowed = true;
        nextBraceIsBlock = false;
        nextBraceCloseAllowsRegex = false;
        statementMayEnd = false;
        pendingBodyBrace = true;
      } else {
        regexAllowed = true;
        nextBraceIsBlock = character === ';';
        nextBraceCloseAllowsRegex = true;
        statementMayEnd = character === ';';
        if (character === ';') {
          pendingCaseClause = undefined;
          recordForHeaderSemicolon(context);
        }
        index += 1;
      }
      lastTokenKind = 'other';
      pendingControlParen = false;
      pendingControlKind = undefined;
    } else if (isWhitespace(character)) {
      index += 1;
    } else if (terminatorLength > 0) {
      pushLine(terminatorLength);
    } else if (
      isIdentifierStart(character) ||
      (character === '\\' && isIdentifierEscapeStart(script, index))
    ) {
      const scanned = scanIdentifierEnd(script, index);
      const { end } = scanned;
      const rawWord = script.slice(index, end);
      const word = scanned.hasEscape ? '' : rawWord;
      const pendingClass = pendingClassBodies.at(-1);
      if (
        pendingClass?.stage === 'start' &&
        pendingClass.context === context &&
        pendingClass.braceDepth === braceStack.length &&
        pendingClass.parenDepth === parenStack.length &&
        pendingClass.bracketDepth === bracketDepth
      ) {
        // The identifier after `class` is either its name or `extends`; in both
        // Cases the class header is no longer waiting for its first token.
        pendingClass.stage = 'extends';
      }
      if (followsMemberAccess) {
        // A keyword-named property is an identifier, not a keyword; a following
        // `/` is division rather than a regex literal.
        regexAllowed = false;
        nextBraceIsBlock = false;
        nextBraceCloseAllowsRegex = true;
        pendingControlParen = false;
        pendingControlKind = undefined;
        pendingFunctionParen = false;
        statementMayEnd = true;
        lastTokenKind = 'operand';
        index = end;
        continue;
      }
      const wasAtStatementStart = nextBraceIsBlock;
      const isForAwait = word === 'await' && followsForAwait;
      const isControlKeyword = CONTROL_KEYWORD.test(word);
      const forHeader = activeForHeader(context);
      const nextCharacter = nextSignificantCharacter(end);
      const isForOfSeparator =
        word === 'of' &&
        forHeader !== undefined &&
        !forHeader.seenSemicolon &&
        !forHeader.seenOf &&
        lastTokenKind === 'operand' &&
        nextCharacter !== undefined &&
        !'=;),]}:'.includes(nextCharacter);
      if (isForOfSeparator && forHeader !== undefined) {
        forHeader.seenOf = true;
      }
      regexAllowed = REGEX_PRECEDING_KEYWORD.test(word) || isForOfSeparator;
      if (isForAwait) {
        pendingControlParen = true;
        pendingControlKind = 'for';
      } else if (isControlKeyword) {
        pendingControlParen = true;
        if (word === 'for') {
          pendingControlKind = 'for';
        } else if (word === 'switch') {
          pendingControlKind = 'switch';
        } else {
          pendingControlKind = 'control';
        }
      } else {
        pendingControlParen = false;
        pendingControlKind = undefined;
      }
      pendingForAwait = word === 'for';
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
      if (word === 'class' && !(wasAtStatementStart && braceStack.at(-1)?.isClassBody === true)) {
        pendingClassBodies.push({
          braceDepth: braceStack.length,
          bracketDepth,
          context,
          declaration: wasAtStatementStart,
          parenDepth: parenStack.length,
          stage: 'start',
        });
      }
      if ((word === 'case' || word === 'default') && braceStack.at(-1)?.kind === 'switch') {
        pendingCaseClause = ternaryDepths.length;
      }
      if (word === 'break' || word === 'continue') {
        pendingBreakKeyword = true;
        restrictedStatementEnd = true;
      } else if (word === 'debugger' || followsBreakKeyword) {
        restrictedStatementEnd = true;
      }
      if (word === 'static') {
        // `static { ... }` is a class static initialization block.
        nextBraceIsBlock = true;
        nextBraceCloseAllowsRegex = false;
        pendingBodyBrace = true;
      } else {
        nextBraceIsBlock = BLOCK_KEYWORD.test(word);
        nextBraceCloseAllowsRegex = true;
      }
      statementMayEnd = !regexAllowed || word === 'return' || word === 'yield';
      if (word === 'let' || word === 'const' || word === 'var') {
        lastTokenKind = 'bindingKeyword';
      } else if (
        word !== '' &&
        (REGEX_PRECEDING_KEYWORD.test(word) ||
          CONTROL_KEYWORD.test(word) ||
          BLOCK_KEYWORD.test(word) ||
          word === 'function' ||
          word === 'class' ||
          word === 'default' ||
          word === 'static' ||
          word === 'break' ||
          word === 'continue' ||
          word === 'debugger')
      ) {
        lastTokenKind = 'other';
      } else {
        lastTokenKind = 'operand';
      }
      index = end;
    } else {
      // Numbers, property dots, spread, private-name prefixes, and other
      // Operand-completing characters.
      regexAllowed = false;
      nextBraceIsBlock = false;
      nextBraceCloseAllowsRegex = true;
      pendingControlParen = false;
      pendingControlKind = undefined;
      if (character === '.' && script[index + 1] === '.' && script[index + 2] === '.') {
        // Spread is an expression-start operator, not property access.
        regexAllowed = true;
        afterPropertyAccess = false;
        statementMayEnd = false;
        lastTokenKind = 'other';
        index += 3;
      } else if (character === '.') {
        afterPropertyAccess = true;
        statementMayEnd = false;
        lastTokenKind = 'other';
        index += 1;
      } else if (character === '#') {
        // A private name's following identifier is a property name, not a keyword.
        afterPropertyAccess = true;
        statementMayEnd = false;
        lastTokenKind = 'other';
        index += 1;
      } else {
        const isDigit = character !== undefined && character >= '0' && character <= '9';
        statementMayEnd = isDigit;
        lastTokenKind = isDigit ? 'operand' : 'other';
        index += 1;
      }
    }
  }
  lines.push(script.slice(lineStart));
  return lines;
};
