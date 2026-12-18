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
  seenToken: boolean;
}

interface PendingCaseClause {
  braceDepth: number;
  bracketDepth: number;
  context: SplitContext;
  parenDepth: number;
  ternaryDepth: number;
}

interface MethodModifiers {
  async: boolean;
  generator: boolean;
}

interface FunctionFlags {
  async: boolean;
  generator: boolean;
}

interface FunctionContext extends FunctionFlags {
  order: number;
}

interface ConciseFunctionContext extends FunctionContext {
  braceDepth: number;
  bracketDepth: number;
  context: SplitContext;
  parenDepth: number;
  ternaryTop: number;
}

interface ParenFrame {
  forHeader: ForHeaderState | undefined;
  functionAsync: boolean;
  functionGenerator: boolean;
  isAsyncMethod: boolean;
  isGeneratorMethod: boolean;
  kind: ParenKind;
  parameterContext?: FunctionContext | undefined;
  precededByAsync: boolean;
}

interface BraceFrame {
  allowsRegexAfterClose: boolean;
  asiAllowsRegexAfterClose?: boolean;
  context: SplitContext;
  functionContext?: FunctionContext;
  isClassBody?: boolean;
  kind: 'block' | 'object' | 'switch' | 'body';
  memberBracketDepth?: number;
  memberInValue?: boolean;
  memberParenDepth?: number;
  memberValueContext?: FunctionContext | undefined;
}

interface BindingDeclarationState {
  braceDepth: number;
  bracketDepth: number;
  context: SplitContext;
  parenDepth: number;
  phase: 'afterBinding' | 'expectBinding' | 'initializer' | 'pattern';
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
  let value = '';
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
      value += decoded;
      cursor += escape.length;
      first = false;
      continue;
    }
    if (first ? isIdentifierStart(character) : isIdentifierPart(character)) {
      value += character;
      cursor += 1;
      first = false;
      continue;
    }
    break;
  }
  return { end: cursor, value };
};

const isDecimalDigit = (character: string | undefined): boolean =>
  character !== undefined && character >= '0' && character <= '9';

const isRadixDigit = (prefix: string | undefined, character: string | undefined): boolean => {
  if (prefix === 'x') {
    return hexDigitValue(character) >= 0;
  }
  if (prefix === 'b') {
    return character === '0' || character === '1';
  }
  return character !== undefined && character >= '0' && character <= '7';
};

const scanNumericLiteralEnd = (source: string, start: number): number | undefined => {
  let cursor = start;
  const first = source[cursor];
  let hasDecimalPoint = false;
  if (first === '.') {
    if (!isDecimalDigit(source[cursor + 1])) {
      return undefined;
    }
    hasDecimalPoint = true;
    cursor += 1;
  } else if (!isDecimalDigit(first)) {
    return undefined;
  } else if (
    first === '0' &&
    (source[cursor + 1] === 'x' ||
      source[cursor + 1] === 'X' ||
      source[cursor + 1] === 'b' ||
      source[cursor + 1] === 'B' ||
      source[cursor + 1] === 'o' ||
      source[cursor + 1] === 'O')
  ) {
    const prefix = source[cursor + 1]?.toLowerCase();
    cursor += 2;
    let digits = 0;
    while (cursor < source.length) {
      const character = source[cursor];
      if (isRadixDigit(prefix, character)) {
        digits += 1;
        cursor += 1;
      } else if (character === '_' && digits > 0 && isRadixDigit(prefix, source[cursor + 1])) {
        cursor += 1;
      } else {
        break;
      }
    }
    if (source[cursor] === 'n') {
      cursor += 1;
    }
    return cursor;
  }
  let digits = 0;
  while (cursor < source.length) {
    const character = source[cursor];
    if (isDecimalDigit(character)) {
      digits += 1;
      cursor += 1;
    } else if (character === '_' && digits > 0 && isDecimalDigit(source[cursor + 1])) {
      cursor += 1;
    } else {
      break;
    }
  }
  if (!hasDecimalPoint && source[cursor] === '.') {
    cursor += 1;
    let fractionDigits = 0;
    while (cursor < source.length) {
      const character = source[cursor];
      if (isDecimalDigit(character)) {
        fractionDigits += 1;
        cursor += 1;
      } else if (character === '_' && fractionDigits > 0 && isDecimalDigit(source[cursor + 1])) {
        cursor += 1;
      } else {
        break;
      }
    }
  }
  if (source[cursor] === 'e' || source[cursor] === 'E') {
    let exponentCursor = cursor + 1;
    if (source[exponentCursor] === '+' || source[exponentCursor] === '-') {
      exponentCursor += 1;
    }
    if (isDecimalDigit(source[exponentCursor])) {
      cursor = exponentCursor + 1;
      while (cursor < source.length) {
        const character = source[cursor];
        if (isDecimalDigit(character)) {
          cursor += 1;
        } else if (character === '_' && isDecimalDigit(source[cursor + 1])) {
          cursor += 1;
        } else {
          break;
        }
      }
    }
  }
  if (source[cursor] === 'n') {
    cursor += 1;
  }
  return cursor;
};

// Keywords after which an expression (and therefore a regex literal) may start.
// `of`, `await`, and `yield` are contextual and handled separately.
const REGEX_PRECEDING_KEYWORD =
  /^(?:case|delete|do|else|extends|in|instanceof|new|return|throw|typeof|void)$/;

// Keywords whose parenthesized clause can be followed by a statement where a
// Regex literal is valid (`if (x) /re/.test(y)`).
const CONTROL_KEYWORD = /^(?:catch|for|if|switch|while|with)$/;

// Keywords after which a `{` opens a block statement rather than an object.
const BLOCK_KEYWORD = /^(?:catch|do|else|finally|try)$/;

// Reserved words that can never be a BindingIdentifier; await and yield remain valid binding names in non-async/non-generator scripts.
const RESERVED_BINDING_WORD =
  /^(?:break|case|catch|class|const|continue|debugger|default|delete|do|else|enum|export|extends|false|finally|for|function|if|import|in|instanceof|new|null|return|super|switch|this|throw|true|try|typeof|var|void|while|with)$/;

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
  let pendingBodyAsync = false;
  let pendingBodyGenerator = false;
  let pendingFunctionParen = false;
  let pendingFunctionIsDeclaration = false;
  let pendingFunctionAsync = false;
  let pendingFunctionGenerator = false;
  let pendingAsyncDeclaration = false;
  let pendingAsyncPrefix = false;
  let pendingMethodModifiers: MethodModifiers | undefined = undefined;
  let pendingMethodNameComplete = false;
  let pendingMethodComputedDepth: number | undefined = undefined;
  let afterPrivateNameHash = false;
  let conciseEndPending = false;
  let pendingArrowAsync = false;
  let pendingClosedParenKind: ParenKind | undefined = undefined;
  let pendingClosedParenAsync = false;
  let pendingClosedParenGenerator = false;
  let pendingClosedParenPrecededByAsync = false;
  let pendingConciseBody: FunctionFlags | undefined = undefined;
  let nextFunctionContextOrder = 1;
  let asiRegexAfterBreak = false;
  let lineTerminatorSinceLastToken = false;
  const bindingDeclarations: BindingDeclarationState[] = [];
  const pendingClassBodies: PendingClassBody[] = [];
  const pendingMemberValueFrames: BraceFrame[] = [];
  const pendingCaseClauses: PendingCaseClause[] = [];
  const conciseFunctionContexts: ConciseFunctionContext[] = [];
  let nextBraceIsBlock = true;
  let nextBraceCloseAllowsRegex = true;
  let afterPropertyAccess = false;
  let pendingLabel = false;
  let pendingBreakKeyword = false;
  let pendingExportKeyword = false;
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
  const activeBraceFrame = (): BraceFrame | undefined => {
    const frame = braceStack.at(-1);
    if (frame === undefined || frame.context !== contexts.at(-1)) {
      return undefined;
    }
    return frame;
  };
  const activeMemberFrame = (): BraceFrame | undefined => {
    const frame = activeBraceFrame();
    if (
      frame === undefined ||
      (frame.isClassBody !== true && frame.kind !== 'object') ||
      frame.memberParenDepth !== parenStack.length ||
      frame.memberBracketDepth !== bracketDepth
    ) {
      return undefined;
    }
    return frame;
  };
  const updateMemberValueState = (character: string): void => {
    const memberFrame = activeMemberFrame();
    if (memberFrame === undefined) {
      return;
    }
    if (character === '=') {
      if (memberFrame.isClassBody === true && memberFrame.memberInValue !== true) {
        memberFrame.memberValueContext = {
          async: false,
          generator: false,
          order: nextFunctionContextOrder,
        };
        nextFunctionContextOrder += 1;
      }
      memberFrame.memberInValue = true;
      return;
    }
    if (character === ';' || character === ',') {
      memberFrame.memberInValue = false;
      memberFrame.memberValueContext = undefined;
    }
  };
  const matchingBindingDeclaration = (): BindingDeclarationState | undefined => {
    const currentContext = contexts.at(-1);
    for (let cursor = bindingDeclarations.length - 1; cursor >= 0; cursor -= 1) {
      const declaration = bindingDeclarations[cursor];
      if (declaration === undefined) {
        continue;
      }
      if (
        !contexts.includes(declaration.context) ||
        declaration.braceDepth > braceStack.length ||
        declaration.parenDepth > parenStack.length ||
        declaration.bracketDepth > bracketDepth
      ) {
        bindingDeclarations.splice(cursor, 1);
        continue;
      }
      if (
        declaration.context === currentContext &&
        declaration.braceDepth === braceStack.length &&
        declaration.parenDepth === parenStack.length &&
        declaration.bracketDepth === bracketDepth
      ) {
        return declaration;
      }
    }
    return undefined;
  };
  const removeMatchingBindingDeclaration = (): void => {
    const declaration = matchingBindingDeclaration();
    if (declaration === undefined) {
      return;
    }
    const declarationIndex = bindingDeclarations.indexOf(declaration);
    if (declarationIndex >= 0) {
      bindingDeclarations.splice(declarationIndex, 1);
    }
  };
  const startBindingDeclaration = (): void => {
    const currentContext = contexts.at(-1);
    if (currentContext === undefined) {
      return;
    }
    removeMatchingBindingDeclaration();
    bindingDeclarations.push({
      braceDepth: braceStack.length,
      bracketDepth,
      context: currentContext,
      parenDepth: parenStack.length,
      phase: 'expectBinding',
    });
  };
  const noteBindingIdentifier = (): void => {
    const declaration = matchingBindingDeclaration();
    if (declaration?.phase === 'expectBinding') {
      declaration.phase = 'afterBinding';
      asiRegexAfterBreak = true;
    }
  };
  const noteBindingPatternStart = (): void => {
    const declaration = matchingBindingDeclaration();
    if (declaration?.phase === 'expectBinding') {
      declaration.phase = 'pattern';
    }
  };
  const noteBindingPatternClose = (): void => {
    const declaration = matchingBindingDeclaration();
    if (declaration?.phase === 'pattern') {
      declaration.phase = 'afterBinding';
      asiRegexAfterBreak = true;
    }
  };
  const noteBindingEquals = (): void => {
    const declaration = matchingBindingDeclaration();
    if (declaration?.phase === 'afterBinding') {
      declaration.phase = 'initializer';
    }
  };
  const noteBindingComma = (): void => {
    const declaration = matchingBindingDeclaration();
    if (
      declaration !== undefined &&
      (declaration.phase === 'afterBinding' || declaration.phase === 'initializer')
    ) {
      declaration.phase = 'expectBinding';
    }
  };
  const nextSignificantCharacter = (from: number): string | undefined => {
    let cursor = from;
    for (;;) {
      while (
        cursor < script.length &&
        (isWhitespace(script[cursor]) || isLineTerminator(script[cursor]))
      ) {
        cursor += 1;
      }
      if (script[cursor] === '/' && script[cursor + 1] === '/') {
        cursor += 2;
        while (cursor < script.length && !isLineTerminator(script[cursor])) {
          cursor += 1;
        }
        continue;
      }
      if (script[cursor] === '/' && script[cursor + 1] === '*') {
        cursor += 2;
        while (cursor < script.length && !(script[cursor] === '*' && script[cursor + 1] === '/')) {
          cursor += 1;
        }
        if (cursor < script.length) {
          cursor += 2;
        }
        continue;
      }
      return script[cursor];
    }
  };

  const startsExpressionContinuation = (): boolean => {
    const character = script[index];
    if (character === undefined) {
      return false;
    }
    if ((character === '+' || character === '-') && script[index + 1] === character) {
      return false;
    }
    if (character === '!') {
      return script[index + 1] === '=';
    }
    if (
      character === '.' ||
      character === '(' ||
      character === '[' ||
      character === '`' ||
      character === ':' ||
      character === '?' ||
      character === '+' ||
      character === '-' ||
      character === '*' ||
      character === '/' ||
      character === '%' ||
      character === '<' ||
      character === '>' ||
      character === '=' ||
      character === '&' ||
      character === '|' ||
      character === '^'
    ) {
      return true;
    }
    if (
      isIdentifierStart(character) ||
      (character === '\\' && isIdentifierEscapeStart(script, index))
    ) {
      const { value } = scanIdentifierEnd(script, index);
      return value === 'in' || value === 'instanceof';
    }
    return false;
  };

  const notePendingMethodName = (
    followsModifiers: MethodModifiers | undefined,
    followsNameComplete: boolean,
    followsAsyncPrefix: boolean
  ): void => {
    if (followsModifiers !== undefined && !followsNameComplete) {
      pendingMethodModifiers = followsModifiers;
      pendingMethodNameComplete = true;
      pendingMethodComputedDepth = undefined;
    } else if (followsAsyncPrefix) {
      pendingMethodModifiers = { async: true, generator: false };
      pendingMethodNameComplete = true;
      pendingMethodComputedDepth = undefined;
    }
  };

  const noteAsterisk = (followsAsyncPrefix: boolean, insideComputedName: boolean): void => {
    if (pendingFunctionParen) {
      pendingFunctionGenerator = true;
      return;
    }
    if (insideComputedName) {
      return;
    }
    const topFrame = activeBraceFrame();
    if (followsAsyncPrefix || topFrame?.isClassBody === true || topFrame?.kind === 'object') {
      pendingMethodModifiers = { async: followsAsyncPrefix, generator: true };
      pendingMethodNameComplete = false;
      pendingMethodComputedDepth = undefined;
    }
  };

  const discardPendingClassStart = (): void => {
    const pending = pendingClassBodies.at(-1);
    if (pending?.stage === 'start') {
      pendingClassBodies.pop();
    }
  };
  const prunePendingClassBodies = (): void => {
    for (let cursor = pendingClassBodies.length - 1; cursor >= 0; cursor -= 1) {
      const pending = pendingClassBodies[cursor];
      if (
        pending === undefined ||
        !contexts.includes(pending.context) ||
        pending.braceDepth > braceStack.length ||
        pending.parenDepth > parenStack.length ||
        pending.bracketDepth > bracketDepth
      ) {
        pendingClassBodies.splice(cursor, 1);
      }
    }
  };
  const prunePendingCaseClauses = (): void => {
    for (let cursor = pendingCaseClauses.length - 1; cursor >= 0; cursor -= 1) {
      const clause = pendingCaseClauses[cursor];
      if (
        clause === undefined ||
        !contexts.includes(clause.context) ||
        clause.braceDepth > braceStack.length ||
        clause.parenDepth > parenStack.length ||
        clause.bracketDepth > bracketDepth
      ) {
        pendingCaseClauses.splice(cursor, 1);
      }
    }
  };
  const pruneConciseFunctionContexts = (): void => {
    for (let cursor = conciseFunctionContexts.length - 1; cursor >= 0; cursor -= 1) {
      const concise = conciseFunctionContexts[cursor];
      if (
        concise === undefined ||
        !contexts.includes(concise.context) ||
        concise.braceDepth > braceStack.length ||
        concise.parenDepth > parenStack.length ||
        concise.bracketDepth > bracketDepth
      ) {
        conciseFunctionContexts.splice(cursor, 1);
      }
    }
  };
  const endConciseFunctionContextsAtCurrentScope = (
    splitContext: SplitContext,
    ternaryTop?: number
  ): void => {
    for (let cursor = conciseFunctionContexts.length - 1; cursor >= 0; cursor -= 1) {
      const concise = conciseFunctionContexts[cursor];
      if (
        concise !== undefined &&
        concise.context === splitContext &&
        concise.braceDepth === braceStack.length &&
        concise.parenDepth === parenStack.length &&
        concise.bracketDepth === bracketDepth &&
        (ternaryTop === undefined || concise.ternaryTop === ternaryTop)
      ) {
        conciseFunctionContexts.splice(cursor, 1);
      }
    }
  };
  const matchesPendingCaseClause = (
    clause: PendingCaseClause,
    splitContext: SplitContext
  ): boolean =>
    clause.context === splitContext &&
    clause.braceDepth === braceStack.length &&
    clause.parenDepth === parenStack.length &&
    clause.bracketDepth === bracketDepth &&
    clause.ternaryDepth === ternaryDepths.length;
  const discardPendingCaseClausesAtCurrentScope = (splitContext: SplitContext): void => {
    for (let cursor = pendingCaseClauses.length - 1; cursor >= 0; cursor -= 1) {
      const clause = pendingCaseClauses[cursor];
      if (clause !== undefined && matchesPendingCaseClause(clause, splitContext)) {
        pendingCaseClauses.splice(cursor, 1);
      }
    }
  };
  const consumePendingCaseClauseAtCurrentScope = (splitContext: SplitContext): boolean => {
    for (let cursor = pendingCaseClauses.length - 1; cursor >= 0; cursor -= 1) {
      const clause = pendingCaseClauses[cursor];
      if (clause !== undefined && matchesPendingCaseClause(clause, splitContext)) {
        pendingCaseClauses.splice(cursor, 1);
        return true;
      }
    }
    return false;
  };
  const discardPendingClassBodiesAtCurrentScope = (splitContext: SplitContext): void => {
    for (let cursor = pendingClassBodies.length - 1; cursor >= 0; cursor -= 1) {
      const pending = pendingClassBodies[cursor];
      if (
        pending !== undefined &&
        pending.context === splitContext &&
        pending.braceDepth === braceStack.length &&
        pending.parenDepth === parenStack.length &&
        pending.bracketDepth === bracketDepth
      ) {
        pendingClassBodies.splice(cursor, 1);
      }
    }
  };
  const activeFunctionContext = (): FunctionContext => {
    let selected: FunctionContext = {
      async: true,
      generator: false,
      order: 0,
    };
    for (let cursor = braceStack.length - 1; cursor >= 0; cursor -= 1) {
      const frame = braceStack[cursor];
      const braceContext = frame?.memberValueContext ?? frame?.functionContext;
      if (braceContext !== undefined) {
        if (braceContext.order > selected.order) {
          selected = braceContext;
        }
        break;
      }
    }
    const concise = conciseFunctionContexts.at(-1);
    if (concise !== undefined && concise.order > selected.order) {
      selected = concise;
    }
    for (let cursor = parenStack.length - 1; cursor >= 0; cursor -= 1) {
      const parameterContext = parenStack[cursor]?.parameterContext;
      if (parameterContext !== undefined) {
        if (parameterContext.order > selected.order) {
          selected = parameterContext;
        }
        break;
      }
    }
    return selected;
  };
  const popTernaryDepth = (): void => {
    if (ternaryDepths.length > 1) {
      ternaryDepths.pop();
    }
  };
  const pushLine = (
    terminatorLength: number,
    preserveQuote = false,
    marksLineBreak = true
  ): void => {
    lines.push(script.slice(lineStart, index));
    index += terminatorLength;
    lineStart = index;
    if (!preserveQuote) {
      quote = undefined;
    }
    lineComment = false;
    lineContinuation = false;
    if (!marksLineBreak) {
      return;
    }
    // A LineTerminator after `async` ends the prefix before `function`, arrow
    // Parameters, and method names. Method modifiers survive once the name has
    // Started, and generator `*` survives a break before the name.
    pendingAsyncPrefix = false;
    pendingAsyncDeclaration = false;
    pendingArrowAsync = false;
    pendingClosedParenPrecededByAsync = false;
    if (
      pendingMethodModifiers?.async === true &&
      !pendingMethodNameComplete &&
      pendingMethodComputedDepth === undefined
    ) {
      pendingMethodModifiers = pendingMethodModifiers.generator
        ? { async: false, generator: true }
        : undefined;
      if (pendingMethodModifiers === undefined) {
        pendingMethodNameComplete = false;
      }
    }
    if (restrictedStatementEnd || statementMayEnd) {
      conciseEndPending = true;
    }
    const memberFrame = activeMemberFrame();
    if (memberFrame?.memberInValue === true && (restrictedStatementEnd || statementMayEnd)) {
      pendingMemberValueFrames.length = 0;
      pendingMemberValueFrames.push(memberFrame);
    }
    if (restrictedStatementEnd || asiRegexAfterBreak) {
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
    asiRegexAfterBreak = false;
    lineTerminatorSinceLastToken = true;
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
    let atForHeaderStart = false;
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
          pushLine(terminatorLength, lineContinuation, !lineContinuation);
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
          pushLine(terminatorLength, false, false);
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

    if (pendingMemberValueFrames.length > 0 && terminatorLength === 0 && !isWhitespace(character)) {
      const [frame] = pendingMemberValueFrames;
      pendingMemberValueFrames.length = 0;
      if (
        frame !== undefined &&
        braceStack.at(-1) === frame &&
        frame.context === contexts.at(-1) &&
        !startsExpressionContinuation()
      ) {
        frame.memberInValue = false;
        frame.memberValueContext = undefined;
      }
    }

    if (conciseEndPending && terminatorLength === 0 && !isWhitespace(character)) {
      if (!startsExpressionContinuation()) {
        endConciseFunctionContextsAtCurrentScope(context);
      }
      conciseEndPending = false;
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
      pendingFunctionAsync = false;
      pendingFunctionGenerator = false;
    }
    // Single-token context such as `obj.in` expires after the next token.
    const followsMemberAccess = afterPropertyAccess;
    const followsPrivateNameHash = afterPrivateNameHash;
    const followsAsyncDeclaration = pendingAsyncDeclaration;
    const followsStatementLabel = pendingLabel;
    const followsBreakKeyword = pendingBreakKeyword;
    const followsExportKeyword = pendingExportKeyword;
    const followsForAwait = pendingForAwait;
    const followsSwitchBody = pendingSwitchBrace;
    const followsBodyBrace = pendingBodyBrace;
    const followsBodyAsync = pendingBodyAsync;
    const followsBodyGenerator = pendingBodyGenerator;
    const followsAsyncPrefix = pendingAsyncPrefix;
    const followsMethodModifiers: MethodModifiers | undefined = pendingMethodModifiers;
    const followsMethodNameComplete = pendingMethodNameComplete;
    const followsMethodComputedDepth: number | undefined = pendingMethodComputedDepth;
    const followsArrowAsync = pendingArrowAsync;
    const followsClosedParenKind = pendingClosedParenKind;
    const followsClosedParenAsync = pendingClosedParenAsync;
    const followsClosedParenGenerator = pendingClosedParenGenerator;
    const followsClosedParenPrecededByAsync = pendingClosedParenPrecededByAsync;
    const followsConciseBody = pendingConciseBody;
    const insideComputedName =
      followsMethodComputedDepth !== undefined && bracketDepth >= followsMethodComputedDepth;
    if (terminatorLength === 0 && !isWhitespace(character)) {
      const tokenForHeader = activeForHeader(context);
      atForHeaderStart = tokenForHeader !== undefined && !tokenForHeader.seenToken;
      if (tokenForHeader !== undefined) {
        tokenForHeader.seenToken = true;
      }
      afterPropertyAccess = false;
      afterPrivateNameHash = false;
      pendingAsyncDeclaration = false;
      pendingLabel = false;
      pendingBreakKeyword = false;
      pendingExportKeyword = false;
      pendingBodyBrace = false;
      pendingBodyAsync = false;
      pendingBodyGenerator = false;
      pendingForAwait = false;
      pendingSwitchBrace = false;
      pendingAsyncPrefix = false;
      asiRegexAfterBreak = false;
      const declaration = matchingBindingDeclaration();
      if (declaration !== undefined) {
        if (declaration.phase === 'expectBinding') {
          // A token that cannot start a binding identifier or pattern ends a
          // stale declaration candidate (for example sloppy-mode `let = 1`).
          if (
            !isIdentifierStart(character) &&
            !(character === '\\' && isIdentifierEscapeStart(script, index)) &&
            character !== '[' &&
            character !== '{'
          ) {
            removeMatchingBindingDeclaration();
          }
        } else if (lineTerminatorSinceLastToken) {
          if (declaration.phase === 'afterBinding') {
            if (character !== '=' && character !== ',' && character !== ';') {
              removeMatchingBindingDeclaration();
            } else if (character === '=' && script[index + 1] === '>') {
              removeMatchingBindingDeclaration();
            }
          } else if (declaration.phase === 'initializer') {
            if (character !== ',' && character !== ';' && !startsExpressionContinuation()) {
              removeMatchingBindingDeclaration();
            }
          }
        }
      }
      if (lineTerminatorSinceLastToken) {
        lineTerminatorSinceLastToken = false;
      }
      if (!insideComputedName) {
        pendingMethodModifiers = undefined;
        pendingMethodNameComplete = false;
        pendingMethodComputedDepth = undefined;
      }
      pendingArrowAsync = false;
      pendingClosedParenKind = undefined;
      pendingClosedParenAsync = false;
      pendingClosedParenGenerator = false;
      pendingClosedParenPrecededByAsync = false;
      pendingConciseBody = undefined;
      restrictedStatementEnd = false;
    }
    if (
      followsConciseBody !== undefined &&
      terminatorLength === 0 &&
      !isWhitespace(character) &&
      !(character === '{' && followsBodyBrace)
    ) {
      conciseFunctionContexts.push({
        async: followsConciseBody.async,
        braceDepth: braceStack.length,
        bracketDepth,
        context,
        generator: followsConciseBody.generator,
        order: nextFunctionContextOrder,
        parenDepth: parenStack.length,
        ternaryTop: ternaryDepths.at(-1) ?? 0,
      });
      nextFunctionContextOrder += 1;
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
      if (followsMethodComputedDepth === undefined) {
        notePendingMethodName(
          followsMethodModifiers,
          followsMethodNameComplete,
          followsAsyncPrefix
        );
      }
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
      const isFunctionKind = kind === 'functionDeclaration' || kind === 'functionExpression';
      const hasMethodModifiers =
        followsMethodComputedDepth === undefined && followsMethodNameComplete;
      const isAsyncMethod =
        !isFunctionKind && hasMethodModifiers && (followsMethodModifiers?.async ?? false);
      const isGeneratorMethod =
        !isFunctionKind && hasMethodModifiers && (followsMethodModifiers?.generator ?? false);
      const memberFrame = activeMemberFrame();
      const isMethodParams =
        !isFunctionKind && memberFrame !== undefined && memberFrame.memberInValue !== true;
      let parameterContext: FunctionContext | undefined = undefined;
      if (isFunctionKind || isMethodParams) {
        parameterContext = {
          async: isFunctionKind ? pendingFunctionAsync : isAsyncMethod,
          generator: isFunctionKind ? pendingFunctionGenerator : isGeneratorMethod,
          order: nextFunctionContextOrder,
        };
        nextFunctionContextOrder += 1;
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
                seenToken: false,
              }
            : undefined,
        functionAsync: isFunctionKind ? pendingFunctionAsync : false,
        functionGenerator: isFunctionKind ? pendingFunctionGenerator : false,
        isAsyncMethod,
        isGeneratorMethod,
        kind,
        parameterContext,
        precededByAsync: !isFunctionKind && followsAsyncPrefix,
      });
      pendingControlParen = false;
      pendingControlKind = undefined;
      pendingFunctionParen = false;
      pendingFunctionAsync = false;
      pendingFunctionGenerator = false;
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
        pendingBodyAsync = frame?.functionAsync ?? false;
        pendingBodyGenerator = frame?.functionGenerator ?? false;
      } else {
        pendingClosedParenKind = kind;
        pendingClosedParenAsync = frame?.isAsyncMethod ?? false;
        pendingClosedParenGenerator = frame?.isGeneratorMethod ?? false;
        pendingClosedParenPrecededByAsync = frame?.precededByAsync ?? false;
      }
      pendingControlParen = false;
      pendingControlKind = undefined;
      statementMayEnd = kind === 'expression';
      lastTokenKind = 'operand';
      popTernaryDepth();
      prunePendingCaseClauses();
      prunePendingClassBodies();
      pruneConciseFunctionContexts();
      index += 1;
    } else if (character === '[') {
      noteBindingPatternStart();
      bracketDepth += 1;
      if (
        followsMethodComputedDepth === undefined &&
        ((followsMethodModifiers !== undefined && !followsMethodNameComplete) || followsAsyncPrefix)
      ) {
        pendingMethodModifiers = followsMethodModifiers ?? { async: true, generator: false };
        pendingMethodNameComplete = false;
        pendingMethodComputedDepth = bracketDepth;
      }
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
      noteBindingPatternClose();
      if (pendingMethodComputedDepth !== undefined && bracketDepth < pendingMethodComputedDepth) {
        pendingMethodComputedDepth = undefined;
        pendingMethodNameComplete = true;
      }
      regexAllowed = false;
      nextBraceIsBlock = false;
      nextBraceCloseAllowsRegex = false;
      pendingControlParen = false;
      pendingControlKind = undefined;
      statementMayEnd = true;
      lastTokenKind = 'operand';
      prunePendingCaseClauses();
      prunePendingClassBodies();
      pruneConciseFunctionContexts();
      index += 1;
    } else if (character === '{') {
      noteBindingPatternStart();
      const pendingClass = pendingClassBodies.at(-1);
      const matchesClass =
        pendingClass !== undefined &&
        pendingClass.context === context &&
        pendingClass.braceDepth === braceStack.length &&
        pendingClass.parenDepth === parenStack.length &&
        pendingClass.bracketDepth === bracketDepth &&
        !followsBodyBrace &&
        (pendingClass.stage === 'start' || lastTokenKind === 'operand');
      let frame: BraceFrame = { allowsRegexAfterClose: false, context, kind: 'body' };
      if (followsSwitchBody) {
        frame = { allowsRegexAfterClose: true, context, kind: 'switch' };
      } else if (pendingClass !== undefined && matchesClass) {
        pendingClassBodies.pop();
        frame = pendingClass.declaration
          ? { allowsRegexAfterClose: true, context, isClassBody: true, kind: 'block' }
          : { allowsRegexAfterClose: false, context, isClassBody: true, kind: 'body' };
      } else if (followsBodyBrace && !nextBraceIsBlock) {
        // An arrow body brace is a statement region whose closing `}` ends an
        // Expression, not a statement block.
        frame = {
          allowsRegexAfterClose: false,
          asiAllowsRegexAfterClose: true,
          context,
          kind: 'body',
        };
      } else if (!nextBraceIsBlock) {
        frame = { allowsRegexAfterClose: false, context, kind: 'object' };
      } else if (nextBraceCloseAllowsRegex) {
        frame = { allowsRegexAfterClose: true, context, kind: 'block' };
      }
      const topFrame = activeBraceFrame();
      const isMethodBody =
        followsClosedParenKind === 'expression' &&
        (topFrame?.isClassBody === true || topFrame?.kind === 'object');
      if (followsBodyBrace) {
        frame = {
          ...frame,
          functionContext: {
            async: followsBodyAsync,
            generator: followsBodyGenerator,
            order: nextFunctionContextOrder,
          },
        };
        nextFunctionContextOrder += 1;
      } else if (isMethodBody) {
        frame = {
          ...frame,
          functionContext: {
            async: followsClosedParenAsync,
            generator: followsClosedParenGenerator,
            order: nextFunctionContextOrder,
          },
        };
        nextFunctionContextOrder += 1;
        if (topFrame !== undefined) {
          topFrame.memberInValue = false;
          topFrame.memberValueContext = undefined;
        }
      }
      if (frame.isClassBody === true || frame.kind === 'object') {
        frame.memberInValue = false;
        frame.memberParenDepth = parenStack.length;
        frame.memberBracketDepth = bracketDepth;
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
        nextBraceIsBlock = regexAllowed || activeBraceFrame()?.isClassBody === true;
        nextBraceCloseAllowsRegex = regexAllowed;
        if (frame?.asiAllowsRegexAfterClose === true) {
          asiRegexAfterBreak = true;
        }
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
      noteBindingPatternClose();
      prunePendingCaseClauses();
      prunePendingClassBodies();
      pruneConciseFunctionContexts();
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
      const memberFrame = activeMemberFrame();
      if (memberFrame !== undefined) {
        memberFrame.memberInValue = true;
      }
      const depth = ternaryDepths.length;
      const topTernary = ternaryDepths[depth - 1] ?? 0;
      if (topTernary > 0) {
        ternaryDepths[depth - 1] = topTernary - 1;
        nextBraceIsBlock = false;
        endConciseFunctionContextsAtCurrentScope(context, topTernary);
      } else {
        nextBraceIsBlock = followsStatementLabel || consumePendingCaseClauseAtCurrentScope(context);
        endConciseFunctionContextsAtCurrentScope(context);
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
        pendingBodyAsync = followsArrowAsync || followsClosedParenPrecededByAsync;
        pendingBodyGenerator = false;
        pendingConciseBody = {
          async: pendingBodyAsync,
          generator: pendingBodyGenerator,
        };
      } else {
        regexAllowed = true;
        nextBraceIsBlock = character === ';';
        nextBraceCloseAllowsRegex = true;
        statementMayEnd = character === ';';
        if (character === '*') {
          noteAsterisk(followsAsyncPrefix, insideComputedName);
        }
        if (character === '=') {
          noteBindingEquals();
        } else if (character === ',') {
          noteBindingComma();
        } else if (character === ';') {
          removeMatchingBindingDeclaration();
        }
        updateMemberValueState(character);
        if (character === ';' || character === ',') {
          endConciseFunctionContextsAtCurrentScope(context);
        }
        if (character === ';') {
          discardPendingCaseClausesAtCurrentScope(context);
          discardPendingClassBodiesAtCurrentScope(context);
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
      const { end, value: word } = scanned;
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
        if (followsPrivateNameHash && !insideComputedName && followsMethodModifiers !== undefined) {
          pendingMethodModifiers = followsMethodModifiers;
          pendingMethodNameComplete = true;
          pendingMethodComputedDepth = undefined;
        }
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
      const enclosingBraceFrame = activeBraceFrame();
      const inClassOrObjectBody =
        enclosingBraceFrame?.isClassBody === true || enclosingBraceFrame?.kind === 'object';
      const memberFrame = activeMemberFrame();
      const isMemberNamePosition = memberFrame !== undefined && memberFrame.memberInValue !== true;
      const bindingPhaseBeforeIdentifier = matchingBindingDeclaration()?.phase;
      if (bindingPhaseBeforeIdentifier === 'expectBinding' && RESERVED_BINDING_WORD.test(word)) {
        removeMatchingBindingDeclaration();
      } else {
        noteBindingIdentifier();
        if (bindingPhaseBeforeIdentifier === 'afterBinding' && (word === 'of' || word === 'in')) {
          removeMatchingBindingDeclaration();
        }
      }
      const isForAwait = word === 'await' && followsForAwait;
      const functionContext =
        word === 'await' || word === 'yield' ? activeFunctionContext() : undefined;
      const isContextualKeyword =
        isForAwait ||
        (word === 'await' && functionContext?.async === true) ||
        (word === 'yield' && functionContext?.generator === true);
      const isControlKeyword = CONTROL_KEYWORD.test(word) && !inClassOrObjectBody;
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
      const isStaticBlock =
        word === 'static' && activeBraceFrame()?.isClassBody === true && nextCharacter === '{';
      regexAllowed = REGEX_PRECEDING_KEYWORD.test(word) || isForOfSeparator || isContextualKeyword;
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
      pendingForAwait = word === 'for' && !inClassOrObjectBody;
      if (wasAtStatementStart) {
        pendingLabel = true;
      }
      pendingExportKeyword = word === 'export' && !inClassOrObjectBody;
      const isMethodModifierName =
        !insideComputedName && followsMethodModifiers !== undefined && !followsMethodNameComplete;
      const isAsyncPrefixedName = !insideComputedName && followsAsyncPrefix;
      if (word === 'function' && !isMethodModifierName && !isMemberNamePosition) {
        pendingFunctionParen = true;
        pendingFunctionIsDeclaration = wasAtStatementStart || followsAsyncDeclaration;
        pendingFunctionAsync = followsAsyncPrefix;
        pendingFunctionGenerator = false;
      }
      if (isMethodModifierName) {
        pendingMethodModifiers = followsMethodModifiers;
        pendingMethodNameComplete = true;
        pendingMethodComputedDepth = undefined;
      } else if (isAsyncPrefixedName && (word !== 'function' || isMemberNamePosition)) {
        pendingMethodModifiers = { async: true, generator: false };
        pendingMethodNameComplete = true;
        pendingMethodComputedDepth = undefined;
        pendingArrowAsync = true;
      } else if (word === 'async') {
        pendingAsyncPrefix = true;
        if (wasAtStatementStart) {
          pendingAsyncDeclaration = true;
        }
      }
      if (word === 'class' && !(wasAtStatementStart && activeBraceFrame()?.isClassBody === true)) {
        pendingClassBodies.push({
          braceDepth: braceStack.length,
          bracketDepth,
          context,
          declaration: wasAtStatementStart,
          parenDepth: parenStack.length,
          stage: 'start',
        });
      }
      if (
        !inClassOrObjectBody &&
        (word === 'let' || word === 'const' || word === 'var') &&
        (forHeader !== undefined ? atForHeaderStart : wasAtStatementStart || followsExportKeyword)
      ) {
        startBindingDeclaration();
      }
      if ((word === 'case' || word === 'default') && activeBraceFrame()?.kind === 'switch') {
        pendingCaseClauses.push({
          braceDepth: braceStack.length,
          bracketDepth,
          context,
          parenDepth: parenStack.length,
          ternaryDepth: ternaryDepths.length,
        });
      }
      if (word === 'break' || word === 'continue') {
        pendingBreakKeyword = true;
        restrictedStatementEnd = true;
      } else if (word === 'debugger' || followsBreakKeyword) {
        restrictedStatementEnd = true;
      }
      if (isStaticBlock) {
        // `static { ... }` is a class static initialization block.
        nextBraceIsBlock = true;
        nextBraceCloseAllowsRegex = false;
        pendingBodyBrace = true;
        pendingBodyAsync = false;
        pendingBodyGenerator = false;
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
          (!inClassOrObjectBody && CONTROL_KEYWORD.test(word)) ||
          (!inClassOrObjectBody && BLOCK_KEYWORD.test(word)) ||
          isContextualKeyword ||
          isStaticBlock ||
          word === 'function' ||
          word === 'class' ||
          word === 'default' ||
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
      const numericEnd = scanNumericLiteralEnd(script, index);
      if (numericEnd !== undefined) {
        if (followsMethodComputedDepth === undefined) {
          notePendingMethodName(
            followsMethodModifiers,
            followsMethodNameComplete,
            followsAsyncPrefix
          );
        }
        afterPropertyAccess = false;
        statementMayEnd = true;
        lastTokenKind = 'operand';
        index = numericEnd;
      } else if (character === '.' && script[index + 1] === '.' && script[index + 2] === '.') {
        // Spread is an expression-start operator, not property access.
        regexAllowed = true;
        afterPropertyAccess = false;
        statementMayEnd = false;
        lastTokenKind = 'other';
        const memberFrame = activeMemberFrame();
        if (memberFrame !== undefined) {
          memberFrame.memberInValue = true;
        }
        index += 3;
      } else if (character === '.') {
        afterPropertyAccess = true;
        statementMayEnd = false;
        lastTokenKind = 'other';
        index += 1;
      } else if (character === '#') {
        if (
          followsMethodComputedDepth === undefined &&
          ((followsMethodModifiers !== undefined && !followsMethodNameComplete) ||
            followsAsyncPrefix)
        ) {
          pendingMethodModifiers = followsMethodModifiers ?? { async: true, generator: false };
          pendingMethodNameComplete = false;
          pendingMethodComputedDepth = undefined;
        }
        // A private name's following identifier is a property name, not a keyword.
        afterPrivateNameHash = true;
        afterPropertyAccess = true;
        statementMayEnd = false;
        lastTokenKind = 'other';
        index += 1;
      } else {
        statementMayEnd = false;
        lastTokenKind = 'other';
        index += 1;
      }
    }
  }
  lines.push(script.slice(lineStart));
  return lines;
};
