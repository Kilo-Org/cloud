import { Tokenizer, TokenParser, TokenType } from '@streamparser/json';

import { MAX_SINGLE_ITEM_BYTES } from '../util/ingest-limits';

export const MAX_JSON_NESTING_DEPTH = 64;

// The byte lexer scans ahead and stops at the exact item/token budget boundary,
// so full chunks are handed to the tokenizer. The tokenizer must not receive
// arbitrary small slices: `@streamparser/json@0.0.22` corrupts multi-byte UTF-8
// characters when a write ends with a 1-2 byte incomplete character tail.
// A root key that decodes to `data` is tiny even when every character is a
// unicode escape (at most 26 bytes for four characters). Anything longer cannot
// equal `data`, so the raw key capture is capped instead of buffering the key.
const ROOT_KEY_RAW_CAP = 128;

type ItemExtractorOptions = {
  logErrors?: boolean;
  logOversizedItems?: boolean;
  validateStructure?: boolean;
  observeStructure?: boolean;
};

type ContainerState =
  | { type: 'object'; state: 'key_or_end' | 'key' | 'colon' | 'value' | 'comma_or_end' }
  | { type: 'array'; state: 'value_or_end' | 'value' | 'comma_or_end' };

type LexContainer = {
  kind: '{' | '[';
  isDataArray: boolean;
  state: 'key_or_end' | 'key' | 'colon' | 'value' | 'comma_or_end' | 'value_or_end';
  pendingKeyIsData: boolean;
};

type LexItemType = 'object' | 'array' | 'string' | 'scalar';

const QUOTATION_MARK = 0x22;
const REVERSE_SOLIDUS = 0x5c;
const LEFT_BRACE = 0x7b;
const RIGHT_BRACE = 0x7d;
const LEFT_BRACKET = 0x5b;
const RIGHT_BRACKET = 0x5d;
const COMMA = 0x2c;
const COLON = 0x3a;
const LATIN_SMALL_LETTER_U = 0x75;

function isHexDigit(byte: number): boolean {
  return (
    (byte >= 0x30 && byte <= 0x39) ||
    (byte >= 0x41 && byte <= 0x46) ||
    (byte >= 0x61 && byte <= 0x66)
  );
}

function isSimpleEscape(byte: number): boolean {
  return (
    byte === QUOTATION_MARK ||
    byte === REVERSE_SOLIDUS ||
    byte === 0x2f || // /
    byte === 0x62 || // b
    byte === 0x66 || // f
    byte === 0x6e || // n
    byte === 0x72 || // r
    byte === 0x74 // t
  );
}

function isScalarDelimiter(byte: number): boolean {
  return (
    byte === 0x20 ||
    byte === 0x09 ||
    byte === 0x0a ||
    byte === 0x0d ||
    byte === LEFT_BRACE ||
    byte === RIGHT_BRACE ||
    byte === LEFT_BRACKET ||
    byte === RIGHT_BRACKET ||
    byte === COMMA ||
    byte === COLON ||
    byte === QUOTATION_MARK
  );
}

export function createItemExtractor(r2Key: string, options: ItemExtractorOptions = {}) {
  const pending: Record<string, unknown>[] = [];
  let parseError: Error | null = null;
  let skippedItemCount = 0;
  let oversizedItemCount = 0;
  let rootState: 'value' | 'complete' = 'value';
  let structureInvalid = false;
  const containers: ContainerState[] = [];

  // Depth: 0=before root, 1=root object, 2=$.data array, 3+=inside an item
  let depth = 0;
  let pendingKey: string | undefined;
  let foundDataArray = false;
  let dataArray: 'present' | 'missing' | 'wrong_type' = 'missing';
  let rootDataMembers = 0;
  let skippingItem = false;
  let itemParser: TokenParser | null = null;
  let itemContainerBaseline = 0;
  // Raw bytes fed to the tokenizer while `itemParser` is active. This backs
  // up the byte lexer's item budget when malformed separators leave the strict
  // grammar out of sync with what the tokenizer is buffering.
  let activeItemRawBytes = 0;

  // Our own byte-level JSON lexer, driven continuously from byte 0 of the
  // stream. `@streamparser/json`'s token offsets are never trusted: its offset
  // drifts after escaped surrogates and it only reports offsets after a token
  // closes. This lexer tracks exact absolute byte positions for the current
  // token and the current `$.data[*]` element so budgets are enforced mid-token
  // and restarts after a skipped element land on the exact next byte.
  let streamPos = 0;
  let bomState = 0; // 0 undecided, 1 saw EF, 2 saw EF BB, 3 resolved
  const lexerStack: LexContainer[] = [];
  let lexerInString = false;
  let lexerEscape = false;
  let lexerUnicode = 0;
  let lexerStringRole: 'item' | 'key' | 'value' | 'none' = 'none';
  let lexerStringIsRootKey = false;
  let lexerRootKeyCapture = false;
  let lexerRootKeyOverflow = false;
  let lexerRootKeyRaw: number[] = [];
  let lexerTokenKind: 'none' | 'string' | 'scalar' = 'none';
  let lexerTokenBytes = 0;
  let lexerItemActive = false;
  let lexerItemType: LexItemType | null = null;
  let lexerItemBytes = 0;
  let lexerItemRootDepth = 0;
  let lexerItemStarts = 0;
  let lexerByteSkipping = false;
  let lexerSkipKind: LexItemType | null = null;
  let bytesSinceLastToken = 0;
  let tokenEmittedInWrite = false;

  let activeTokenizer: Tokenizer | null = null;

  function startItemParser() {
    itemParser = new TokenParser({ paths: ['$'], keepStack: false });
    activeItemRawBytes = 1;
    itemParser.onValue = ({ value, stack }) => {
      if (stack.length === 0 && value != null) {
        pending.push(value as Record<string, unknown>);
      }
    };
    itemParser.onError = (err: Error) => {
      if (options.logErrors !== false) {
        console.error('TokenParser error in queue consumer', { r2Key, error: err.message });
      }
    };
  }

  function setParseError(message: string) {
    if (parseError) return;
    parseError = new Error(message);
    if (options.logErrors !== false) {
      console.error('Tokenizer error in queue consumer', { r2Key, error: message });
    }
  }

  function consumeValue() {
    const parent = containers.at(-1);
    if (!parent) {
      if (rootState !== 'value') return false;
      rootState = 'complete';
      return true;
    }
    if (parent.type === 'object') {
      if (parent.state !== 'value') return false;
      parent.state = 'comma_or_end';
      return true;
    }
    if (parent.state !== 'value' && parent.state !== 'value_or_end') return false;
    parent.state = 'comma_or_end';
    return true;
  }

  function validateToken(token: TokenType, value: unknown): boolean {
    const current = containers.at(-1);

    if (current?.type === 'object') {
      if (
        (current.state === 'key_or_end' || current.state === 'key') &&
        token === TokenType.STRING
      ) {
        if (containers.length === 1 && value === 'data') rootDataMembers++;
        current.state = 'colon';
        return true;
      }
      if (current.state === 'colon' && token === TokenType.COLON) {
        current.state = 'value';
        return true;
      }
      if (current.state === 'comma_or_end' && token === TokenType.COMMA) {
        current.state = 'key';
        return true;
      }
      if (
        (current.state === 'key_or_end' || current.state === 'comma_or_end') &&
        token === TokenType.RIGHT_BRACE
      ) {
        containers.pop();
        return true;
      }
    } else if (current?.type === 'array') {
      if (current.state === 'comma_or_end' && token === TokenType.COMMA) {
        current.state = 'value';
        return true;
      }
      if (
        (current.state === 'value_or_end' || current.state === 'comma_or_end') &&
        token === TokenType.RIGHT_BRACKET
      ) {
        containers.pop();
        return true;
      }
    }

    const isScalar =
      token === TokenType.STRING ||
      token === TokenType.NUMBER ||
      token === TokenType.TRUE ||
      token === TokenType.FALSE ||
      token === TokenType.NULL;
    if (isScalar) return consumeValue();

    if (token === TokenType.LEFT_BRACE || token === TokenType.LEFT_BRACKET) {
      if (!consumeValue()) return false;
      containers.push(
        token === TokenType.LEFT_BRACE
          ? { type: 'object', state: 'key_or_end' }
          : { type: 'array', state: 'value_or_end' }
      );
      return true;
    }

    return false;
  }

  function startLexerItem(type: LexItemType) {
    lexerItemActive = true;
    lexerItemType = type;
    lexerItemBytes = 1;
    lexerItemRootDepth = 0;
    lexerItemStarts += 1;
    if (type !== 'object') skippedItemCount += 1;
  }

  function endLexerItem() {
    lexerItemActive = false;
    lexerItemType = null;
    lexerItemBytes = 0;
    lexerItemRootDepth = 0;
  }

  /**
   * Consume one byte through our own JSON lexer. Returns true when the active
   * `$.data[*]` element ends on this byte. In `validate` mode (used while
   * byte-skipping an oversized element) malformed escapes, control bytes,
   * nesting depth, and mismatched closers fail like the tokenizer would.
   */
  function stepLexerByte(byte: number, validate: boolean): boolean {
    if (lexerInString) {
      if (lexerTokenKind === 'string') lexerTokenBytes += 1;
      if (lexerItemActive) lexerItemBytes += 1;
      if (lexerRootKeyCapture) {
        if (lexerRootKeyRaw.length < ROOT_KEY_RAW_CAP) lexerRootKeyRaw.push(byte);
        else lexerRootKeyOverflow = true;
      }
      streamPos += 1;

      if (lexerUnicode > 0) {
        if (validate && !isHexDigit(byte)) {
          setParseError('Invalid unicode escape in JSON string');
          return false;
        }
        lexerUnicode -= 1;
        return false;
      }
      if (lexerEscape) {
        lexerEscape = false;
        if (byte === LATIN_SMALL_LETTER_U) {
          lexerUnicode = 4;
          return false;
        }
        if (validate && !isSimpleEscape(byte)) {
          setParseError('Invalid escape sequence in JSON string');
          return false;
        }
        return false;
      }
      if (byte === REVERSE_SOLIDUS) {
        lexerEscape = true;
        return false;
      }
      if (byte === QUOTATION_MARK) {
        lexerInString = false;
        if (lexerTokenKind === 'string') {
          lexerTokenKind = 'none';
          lexerTokenBytes = 0;
        }
        const role = lexerStringRole;
        lexerStringRole = 'none';
        if (role === 'item') {
          if (lexerItemActive && lexerItemType === 'string') {
            endLexerItem();
            return true;
          }
          return false;
        }
        if (role === 'key') {
          const top = lexerStack.at(-1);
          if (top && top.kind === '{') {
            if (lexerStringIsRootKey) {
              let decoded: unknown = null;
              if (!lexerRootKeyOverflow) {
                try {
                  const raw = new Uint8Array(lexerRootKeyRaw);
                  decoded = JSON.parse(new TextDecoder().decode(raw));
                } catch {
                  decoded = null;
                }
              }
              top.pendingKeyIsData = decoded === 'data';
              lexerRootKeyRaw = [];
              lexerRootKeyOverflow = false;
              lexerStringIsRootKey = false;
              lexerRootKeyCapture = false;
            }
            top.state = 'colon';
          }
          return false;
        }
        return false;
      }
      if (validate && byte < 0x20) {
        setParseError('Unescaped control character in JSON string');
        return false;
      }
      return false;
    }

    // Not currently inside a string.
    if (lexerTokenKind === 'scalar') {
      if (!isScalarDelimiter(byte)) {
        lexerTokenBytes += 1;
        if (lexerItemActive) lexerItemBytes += 1;
        streamPos += 1;
        return false;
      }
      lexerTokenKind = 'none';
      lexerTokenBytes = 0;
      if (lexerItemActive && lexerItemType === 'scalar') {
        endLexerItem();
        // A scalar element ends before its delimiter; process the delimiter
        // below as normal structural input.
      }
    }

    if (byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d) {
      if (lexerItemActive) lexerItemBytes += 1;
      streamPos += 1;
      return false;
    }

    const top = lexerStack.at(-1);
    const itemWasActive = lexerItemActive;

    if (byte === QUOTATION_MARK) {
      if (
        top &&
        top.kind === '[' &&
        top.isDataArray &&
        (top.state === 'value_or_end' || top.state === 'value' || top.state === 'comma_or_end')
      ) {
        top.state = 'comma_or_end';
        startLexerItem('string');
        lexerInString = true;
        lexerEscape = false;
        lexerUnicode = 0;
        lexerTokenKind = 'string';
        lexerTokenBytes = 1;
        lexerStringRole = 'item';
        lexerStringIsRootKey = false;
        lexerRootKeyCapture = false;
        streamPos += 1;
        return false;
      }
      if (itemWasActive) lexerItemBytes += 1;
      if (
        top &&
        top.kind === '{' &&
        (top.state === 'key_or_end' || top.state === 'key' || top.state === 'comma_or_end')
      ) {
        top.state = 'key';
        lexerStringRole = 'key';
        if (lexerStack.length === 1) {
          lexerStringIsRootKey = true;
          lexerRootKeyRaw = [byte];
          lexerRootKeyOverflow = false;
          lexerRootKeyCapture = true;
        } else {
          lexerStringIsRootKey = false;
          lexerRootKeyCapture = false;
        }
      } else {
        if (top && top.kind === '{' && (top.state === 'value' || top.state === 'colon')) {
          top.state = 'comma_or_end';
          top.pendingKeyIsData = false;
        } else if (
          top &&
          top.kind === '[' &&
          (top.state === 'value_or_end' || top.state === 'value' || top.state === 'comma_or_end')
        ) {
          top.state = 'comma_or_end';
        }
        lexerStringRole = 'value';
        lexerStringIsRootKey = false;
        lexerRootKeyCapture = false;
      }
      lexerInString = true;
      lexerEscape = false;
      lexerUnicode = 0;
      lexerTokenKind = 'string';
      lexerTokenBytes = 1;
      streamPos += 1;
      return false;
    }

    if (byte === LEFT_BRACE || byte === LEFT_BRACKET) {
      if (validate && lexerStack.length >= MAX_JSON_NESTING_DEPTH) {
        structureInvalid = true;
        setParseError(`JSON nesting depth exceeds maximum of ${MAX_JSON_NESTING_DEPTH}`);
        streamPos += 1;
        return false;
      }
      if (
        top &&
        top.kind === '[' &&
        top.isDataArray &&
        (top.state === 'value_or_end' || top.state === 'value' || top.state === 'comma_or_end')
      ) {
        top.state = 'comma_or_end';
        const type: LexItemType = byte === LEFT_BRACE ? 'object' : 'array';
        startLexerItem(type);
        lexerStack.push({
          kind: byte === LEFT_BRACE ? '{' : '[',
          isDataArray: false,
          state: byte === LEFT_BRACE ? 'key_or_end' : 'value_or_end',
          pendingKeyIsData: false,
        });
        lexerItemRootDepth = lexerStack.length;
        streamPos += 1;
        return false;
      }
      if (itemWasActive) lexerItemBytes += 1;
      let isDataArray = false;
      if (top && top.kind === '{' && (top.state === 'value' || top.state === 'colon')) {
        top.state = 'comma_or_end';
        if (lexerStack.length === 1 && top.pendingKeyIsData && byte === LEFT_BRACKET) {
          isDataArray = true;
        }
        top.pendingKeyIsData = false;
      } else if (
        top &&
        top.kind === '[' &&
        (top.state === 'value_or_end' || top.state === 'value' || top.state === 'comma_or_end')
      ) {
        top.state = 'comma_or_end';
      }
      lexerStack.push({
        kind: byte === LEFT_BRACE ? '{' : '[',
        isDataArray,
        state: byte === LEFT_BRACE ? 'key_or_end' : 'value_or_end',
        pendingKeyIsData: false,
      });
      streamPos += 1;
      return false;
    }

    if (byte === RIGHT_BRACE || byte === RIGHT_BRACKET) {
      if (itemWasActive) lexerItemBytes += 1;
      streamPos += 1;
      if (lexerStack.length === 0) return false;
      const expectedKind = byte === RIGHT_BRACE ? '{' : '[';
      const popped = lexerStack.pop();
      if (!popped) {
        return false;
      }
      if (validate && popped.kind !== expectedKind) {
        setParseError('Unexpected JSON closing token');
        return false;
      }
      if (
        lexerItemActive &&
        (lexerItemType === 'object' || lexerItemType === 'array') &&
        lexerStack.length < lexerItemRootDepth
      ) {
        endLexerItem();
        return true;
      }
      return false;
    }

    if (byte === COMMA) {
      if (itemWasActive) lexerItemBytes += 1;
      if (top && top.kind === '{' && top.state === 'comma_or_end') top.state = 'key';
      else if (top && top.kind === '[' && top.state === 'comma_or_end') top.state = 'value';
      streamPos += 1;
      return false;
    }

    if (byte === COLON) {
      if (itemWasActive) lexerItemBytes += 1;
      if (top && top.kind === '{' && top.state === 'colon') top.state = 'value';
      streamPos += 1;
      return false;
    }

    // Scalar start (number/literal).
    if (
      top &&
      top.kind === '[' &&
      top.isDataArray &&
      (top.state === 'value_or_end' || top.state === 'value' || top.state === 'comma_or_end')
    ) {
      top.state = 'comma_or_end';
      startLexerItem('scalar');
      lexerTokenKind = 'scalar';
      lexerTokenBytes = 1;
      streamPos += 1;
      return false;
    }
    if (itemWasActive) lexerItemBytes += 1;
    if (top && top.kind === '{' && (top.state === 'value' || top.state === 'colon')) {
      top.state = 'comma_or_end';
      top.pendingKeyIsData = false;
    } else if (
      top &&
      top.kind === '[' &&
      (top.state === 'value_or_end' || top.state === 'value' || top.state === 'comma_or_end')
    ) {
      top.state = 'comma_or_end';
    }
    lexerTokenKind = 'scalar';
    lexerTokenBytes = 1;
    streamPos += 1;
    return false;
  }

  function handleToken({ token, value }: Parameters<Tokenizer['onToken']>[0]) {
    tokenEmittedInWrite = true;
    bytesSinceLastToken = 0;
    if (parseError) return;
    if (structureInvalid && options.validateStructure) return;

    const isOpen = token === TokenType.LEFT_BRACE || token === TokenType.LEFT_BRACKET;
    const isClose = token === TokenType.RIGHT_BRACE || token === TokenType.RIGHT_BRACKET;

    if (isOpen && depth >= MAX_JSON_NESTING_DEPTH) {
      structureInvalid = true;
      itemParser = null;
      activeItemRawBytes = 0;
      setParseError(`JSON nesting depth exceeds maximum of ${MAX_JSON_NESTING_DEPTH}`);
      return;
    }

    if (isClose && depth <= 0) {
      structureInvalid = true;
      itemParser = null;
      activeItemRawBytes = 0;
      setParseError(`Unexpected JSON closing token ${TokenType[token]}`);
      return;
    }

    if (
      !structureInvalid &&
      (options.validateStructure || options.observeStructure) &&
      !validateToken(token, value)
    ) {
      structureInvalid = true;
      if (options.validateStructure) {
        setParseError(`Unexpected JSON token ${TokenType[token]}`);
        return;
      }
    }

    if (skippingItem) {
      if (isOpen) depth++;
      if (isClose) {
        depth--;
        if (depth === 2) skippingItem = false;
      }
      return;
    }

    if (foundDataArray && depth >= 3) {
      itemParser?.write({ token, value });
      if (isOpen) depth++;
      if (isClose) {
        depth--;
        if (depth === 2) {
          itemParser = null;
          activeItemRawBytes = 0;
        }
      }
      return;
    }

    if (isOpen) {
      const opensDataArray =
        depth === 1 && token === TokenType.LEFT_BRACKET && pendingKey === 'data';
      if (foundDataArray && depth === 2 && token === TokenType.LEFT_BRACKET) {
        skippingItem = true;
        itemContainerBaseline =
          !structureInvalid && (options.validateStructure || options.observeStructure)
            ? Math.max(0, containers.length - 1)
            : containers.length;
        depth++;
        return;
      }
      if (depth === 1 && pendingKey === 'data') {
        dataArray = opensDataArray ? 'present' : 'wrong_type';
      }
      depth++;

      if (foundDataArray && depth === 3 && token === TokenType.LEFT_BRACE) {
        if (!lexerItemActive) {
          activeTokenizer = null;
          itemParser = null;
          setParseError('Malformed data array outside tracked byte budget');
          return;
        }
        itemContainerBaseline =
          !structureInvalid && (options.validateStructure || options.observeStructure)
            ? Math.max(0, containers.length - 1)
            : containers.length;
        startItemParser();
        itemParser?.write({ token, value });
        return;
      }

      if (opensDataArray) {
        foundDataArray = true;
        pendingKey = undefined;
        return;
      }

      pendingKey = undefined;
      return;
    }

    if (isClose) {
      if (foundDataArray && depth === 2 && token === TokenType.RIGHT_BRACKET) {
        foundDataArray = false;
      }
      depth--;
      return;
    }

    if (depth === 1 && pendingKey === 'data' && token !== TokenType.COLON) {
      dataArray = 'wrong_type';
    }
    if (depth === 1 && token === TokenType.STRING) {
      pendingKey = value as string;
    } else if (token !== TokenType.COLON) {
      pendingKey = undefined;
    }
  }

  function handleTokenizerError(err: Error) {
    if (parseError) return;
    if (options.logErrors !== false) {
      console.error('Tokenizer error in queue consumer', { r2Key, error: err.message });
    }
    parseError = err;
  }

  function createTokenizer(): Tokenizer {
    bytesSinceLastToken = 0;
    const tokenizer = new Tokenizer({ stringBufferSize: 64 * 1024 });
    tokenizer.onToken = handleToken;
    tokenizer.onError = handleTokenizerError;
    return tokenizer;
  }

  activeTokenizer = createTokenizer();

  function beginByteSkip() {
    const type = lexerItemType;
    // Non-object elements were already counted as skipped when they started.
    if (type === 'object') {
      skippedItemCount += 1;
      oversizedItemCount += 1;
    }
    if (options.logOversizedItems !== false) {
      console.warn('Skipping oversized item in queue consumer (byte budget exceeded)', {
        r2Key,
        bytesConsumed: lexerItemBytes,
        maxBytes: MAX_SINGLE_ITEM_BYTES,
      });
    }
    skippingItem = true;
    itemParser = null;
    activeTokenizer = null;
    lexerByteSkipping = true;
    lexerSkipKind = type;
    if (type === 'string' || type === 'scalar') {
      // No item container was pushed by the tokenizer for a bare string/scalar
      // token; the data-array container is the baseline to truncate back to.
      itemContainerBaseline = containers.length;
    }
  }

  function finishByteSkip() {
    const kind = lexerSkipKind;
    lexerByteSkipping = false;
    lexerSkipKind = null;
    skippingItem = false;
    itemParser = null;
    lexerInString = false;
    lexerEscape = false;
    lexerUnicode = 0;
    lexerTokenKind = 'none';
    lexerTokenBytes = 0;
    lexerStringRole = 'none';
    lexerStringIsRootKey = false;
    lexerRootKeyCapture = false;
    lexerRootKeyOverflow = false;
    lexerRootKeyRaw = [];
    endLexerItem();

    depth = 2;
    if (containers.length > itemContainerBaseline) containers.length = itemContainerBaseline;

    if (
      (kind === 'string' || kind === 'scalar') &&
      !structureInvalid &&
      (options.validateStructure || options.observeStructure)
    ) {
      const parent = containers.at(-1);
      if (parent?.type === 'array' && parent.state !== 'comma_or_end') {
        parent.state = 'comma_or_end';
      }
    }

    activeTokenizer = createTokenizer();
  }

  function isIgnoredBomByte(byte: number): boolean {
    if (bomState === 3) return false;
    if (bomState === 0) {
      if (byte === 0xef) {
        bomState = 1;
        return true;
      }
      bomState = 3;
      return false;
    }
    if (bomState === 1) {
      if (byte === 0xbb) {
        bomState = 2;
        return true;
      }
      bomState = 3;
      return false;
    }
    if (byte === 0xbf) {
      bomState = 3;
      return true;
    }
    bomState = 3;
    return false;
  }

  function write(chunk: Uint8Array) {
    if (parseError) return;
    let cursor = 0;

    while (cursor < chunk.length && !parseError) {
      if (lexerByteSkipping) {
        let i = cursor;
        while (i < chunk.length && !parseError) {
          const byte = chunk[i];
          if (lexerSkipKind === 'scalar') {
            if (isScalarDelimiter(byte)) {
              lexerTokenKind = 'none';
              lexerTokenBytes = 0;
              if (lexerItemActive && lexerItemType === 'scalar') endLexerItem();
              finishByteSkip();
              break;
            }
            lexerTokenBytes += 1;
            lexerItemBytes += 1;
            streamPos += 1;
            i += 1;
            continue;
          }
          const itemEnded = stepLexerByte(byte, true);
          if (parseError) {
            cursor = i + 1;
            return;
          }
          i += 1;
          if (itemEnded) {
            finishByteSkip();
            break;
          }
        }
        cursor = i;
        continue;
      }

      const segmentEnd = chunk.length;
      let i = cursor;
      let boundary: 'none' | 'item' | 'token' = 'none';

      while (i < segmentEnd) {
        const byte = chunk[i];
        if (isIgnoredBomByte(byte)) {
          streamPos += 1;
          i += 1;
          continue;
        }
        if (lexerItemActive && lexerItemBytes + 1 > MAX_SINGLE_ITEM_BYTES) {
          boundary = 'item';
          break;
        }
        if (!lexerItemActive && lexerTokenKind !== 'none') {
          const extendsToken = lexerTokenKind === 'string' ? true : !isScalarDelimiter(byte);
          if (extendsToken && lexerTokenBytes + 1 > MAX_SINGLE_ITEM_BYTES) {
            boundary = 'token';
            break;
          }
        }
        const itemStartsBefore = lexerItemStarts;
        const itemActiveBefore = lexerItemActive;
        stepLexerByte(byte, false);
        i += 1;
        // End the tokenizer slice on item open/close (both ASCII delimiters) so
        // per-item byte accounting never mixes bytes from adjacent items or splits
        // inside a multi-byte UTF-8 character.
        if (lexerItemStarts !== itemStartsBefore || (itemActiveBefore && !lexerItemActive)) break;
      }

      if (boundary === 'item') {
        beginByteSkip();
        cursor = i;
        continue;
      }
      if (boundary === 'token') {
        activeTokenizer = null;
        itemParser = null;
        setParseError(`JSON token exceeds maximum of ${MAX_SINGLE_ITEM_BYTES} bytes`);
        return;
      }

      if (i > cursor) {
        if (itemParser !== null && activeItemRawBytes + (i - cursor) > MAX_SINGLE_ITEM_BYTES) {
          if (lexerItemActive) {
            beginByteSkip();
            cursor = i;
            continue;
          }
          activeTokenizer = null;
          itemParser = null;
          setParseError('Oversized malformed item');
          return;
        }
        if (!activeTokenizer) activeTokenizer = createTokenizer();
        const slice = chunk.subarray(cursor, i);
        let slicePos = 0;
        while (slicePos < slice.length && !parseError) {
          let subEnd = Math.min(slicePos + MAX_SINGLE_ITEM_BYTES, slice.length);
          // Align any cap split to a UTF-8 character boundary.
          while (
            subEnd > slicePos + 1 &&
            subEnd < slice.length &&
            (slice[subEnd] & 0xc0) === 0x80
          ) {
            subEnd -= 1;
          }
          const sub = slice.subarray(slicePos, subEnd);
          const parserBefore = itemParser;
          tokenEmittedInWrite = false;
          activeTokenizer.write(sub);
          if (parseError) return;
          if (!tokenEmittedInWrite) {
            bytesSinceLastToken += sub.length;
            if (bytesSinceLastToken > MAX_SINGLE_ITEM_BYTES) {
              activeTokenizer = null;
              itemParser = null;
              setParseError(`JSON token exceeds maximum of ${MAX_SINGLE_ITEM_BYTES} bytes`);
              return;
            }
          }
          if (itemParser !== null && parserBefore !== null && itemParser === parserBefore) {
            activeItemRawBytes += sub.length;
            if (activeItemRawBytes > MAX_SINGLE_ITEM_BYTES) {
              if (lexerItemActive) {
                beginByteSkip();
                break;
              }
              activeTokenizer = null;
              itemParser = null;
              setParseError('Oversized malformed item');
              return;
            }
          }
          slicePos = subEnd;
        }
        cursor = i;
      }
    }
  }

  function end() {
    if (parseError) return;
    if (lexerByteSkipping) {
      setParseError('Tokenizer ended in the middle of a token (state: skipped item)');
      return;
    }
    activeTokenizer?.end();
  }

  return {
    tokenizer: { write, end },
    pending,
    getParseError: () => parseError,
    getDataArray: () => dataArray,
    hasUniqueDataArray: () => rootDataMembers === 1 && dataArray === 'present',
    getSkippedItemCount: () => skippedItemCount,
    getOversizedItemCount: () => oversizedItemCount,
    isComplete: () =>
      parseError === null &&
      (options.validateStructure || options.observeStructure
        ? !structureInvalid && rootState === 'complete' && containers.length === 0
        : true) &&
      depth === 0 &&
      itemParser === null &&
      !skippingItem &&
      !lexerItemActive &&
      !lexerByteSkipping &&
      lexerStack.length === 0 &&
      !lexerInString,
  };
}
