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
const sharedUtf8Decoder = new TextDecoder();

function isRawRootKeyData(raw: number[]): boolean {
  // Fast zero-allocation path for unescaped `"data"`.
  if (
    raw.length === 6 &&
    raw[0] === 0x22 &&
    raw[1] === 0x64 &&
    raw[2] === 0x61 &&
    raw[3] === 0x74 &&
    raw[4] === 0x61 &&
    raw[5] === 0x22
  ) {
    return true;
  }
  // Only keys with escapes (e.g. `"\u0064ata"`, <= 26 bytes) can still decode to `"data"`.
  if (raw.length > 26 || !raw.includes(REVERSE_SOLIDUS)) return false;
  try {
    return JSON.parse(sharedUtf8Decoder.decode(new Uint8Array(raw))) === 'data';
  } catch {
    return false;
  }
}

function isValidUtf8(buf: Uint8Array): boolean {
  let i = 0;
  const len = buf.length;
  while (i < len) {
    const b0 = buf[i];
    if (b0 <= 0x7f) {
      i += 1;
      continue;
    }
    if (b0 >= 0xc2 && b0 <= 0xdf) {
      if (i + 1 >= len || (buf[i + 1] & 0xc0) !== 0x80) return false;
      i += 2;
      continue;
    }
    if (b0 >= 0xe0 && b0 <= 0xef) {
      if (i + 2 >= len) return false;
      const b1 = buf[i + 1];
      const b2 = buf[i + 2];
      if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80) return false;
      if (b0 === 0xe0 && b1 < 0xa0) return false; // overlong
      if (b0 === 0xed && b1 >= 0xa0) return false; // UTF-16 surrogate half
      i += 3;
      continue;
    }
    if (b0 >= 0xf0 && b0 <= 0xf4) {
      if (i + 3 >= len) return false;
      const b1 = buf[i + 1];
      const b2 = buf[i + 2];
      const b3 = buf[i + 3];
      if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80 || (b3 & 0xc0) !== 0x80) return false;
      if (b0 === 0xf0 && b1 < 0x90) return false; // overlong
      if (b0 === 0xf4 && b1 > 0x8f) return false; // > U+10FFFF
      i += 4;
      continue;
    }
    return false;
  }
  return true;
}

function leadingJsonWhitespaceLen(buf: Uint8Array): number {
  let i = 0;
  while (i < buf.length) {
    const b = buf[i];
    if (b !== 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d) break;
    i += 1;
  }
  return i;
}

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
  let lexerByteSkipping = false;
  let lexerSkipKind: LexItemType | null = null;
  // Exact 1-to-1 FIFO of whether each depth-1 `[` scanned by the byte lexer is
  // a tracked `$.data` array, consumed by handleToken on each depth-1 `[`.
  let lexerRootArrays: boolean[] = [];
  let lexerRootArrayHead = 0;
  let currentDataArrayTracked = false;
  let lexerItemMissingComma = false;
  // Streaming RFC 3629 UTF-8 state for skipped oversized-item bytes (including held utf8Tail).
  let skipUtf8Rem = 0;
  let skipUtf8Min = 0x80;
  let skipUtf8Max = 0xbf;

  function resetSkipUtf8() {
    skipUtf8Rem = 0;
    skipUtf8Min = 0x80;
    skipUtf8Max = 0xbf;
  }

  function stepSkipUtf8(byte: number): boolean {
    if (skipUtf8Rem > 0) {
      if (byte < skipUtf8Min || byte > skipUtf8Max) return false;
      skipUtf8Rem -= 1;
      skipUtf8Min = 0x80;
      skipUtf8Max = 0xbf;
      return true;
    }
    if (byte <= 0x7f) return true;
    if (byte >= 0xc2 && byte <= 0xdf) {
      skipUtf8Rem = 1;
      skipUtf8Min = 0x80;
      skipUtf8Max = 0xbf;
      return true;
    }
    if (byte >= 0xe0 && byte <= 0xef) {
      skipUtf8Rem = 2;
      skipUtf8Min = byte === 0xe0 ? 0xa0 : 0x80;
      skipUtf8Max = byte === 0xed ? 0x9f : 0xbf;
      return true;
    }
    if (byte >= 0xf0 && byte <= 0xf4) {
      skipUtf8Rem = 3;
      skipUtf8Min = byte === 0xf0 ? 0x90 : 0x80;
      skipUtf8Max = byte === 0xf4 ? 0x8f : 0xbf;
      return true;
    }
    return false;
  }
  // Lightweight JSON scalar grammar state for skipped oversized items (numbers + literals).
  type ScalarPhase =
    | 'none'
    | 'neg'
    | 'zero'
    | 'int'
    | 'dot'
    | 'frac'
    | 'exp_sign'
    | 'exp_digit'
    | 'exp'
    | 'lit'
    | 'invalid';
  let lexerScalarPhase: ScalarPhase = 'none';
  let lexerScalarLiteral: string | null = null;
  let lexerScalarLitPos = 0;
  let bytesSinceLastToken = 0;
  let tokenEmittedInWrite = false;
  const EMPTY_BYTES = new Uint8Array(0);
  let utf8Tail: Uint8Array = EMPTY_BYTES;

  let activeTokenizer: Tokenizer | null = null;

  function trailingIncompleteUtf8Len(buf: Uint8Array): number {
    const len = buf.length;
    if (len === 0) return 0;
    let cont = 0;
    while (cont < 3 && cont < len && (buf[len - 1 - cont] & 0xc0) === 0x80) {
      cont += 1;
    }
    if (cont >= len) return 0;
    const lead = buf[len - 1 - cont];
    let expected = 0;
    if (lead >= 0xc2 && lead <= 0xdf) expected = 2;
    else if (lead >= 0xe0 && lead <= 0xef) expected = 3;
    else if (lead >= 0xf0 && lead <= 0xf4) expected = 4;
    else return 0;
    const have = cont + 1;
    return have < expected ? have : 0;
  }

  function startScalarGrammar(byte: number) {
    lexerScalarLiteral = null;
    lexerScalarLitPos = 0;
    if (byte === 0x2d) {
      lexerScalarPhase = 'neg';
    } else if (byte === 0x30) {
      lexerScalarPhase = 'zero';
    } else if (byte >= 0x31 && byte <= 0x39) {
      lexerScalarPhase = 'int';
    } else if (byte === 0x74) {
      lexerScalarPhase = 'lit';
      lexerScalarLiteral = 'true';
      lexerScalarLitPos = 1;
    } else if (byte === 0x66) {
      lexerScalarPhase = 'lit';
      lexerScalarLiteral = 'false';
      lexerScalarLitPos = 1;
    } else if (byte === 0x6e) {
      lexerScalarPhase = 'lit';
      lexerScalarLiteral = 'null';
      lexerScalarLitPos = 1;
    } else {
      lexerScalarPhase = 'invalid';
    }
  }

  function stepScalarGrammar(byte: number) {
    const isDigit = byte >= 0x30 && byte <= 0x39;
    switch (lexerScalarPhase) {
      case 'neg':
        if (byte === 0x30) lexerScalarPhase = 'zero';
        else if (byte >= 0x31 && byte <= 0x39) lexerScalarPhase = 'int';
        else lexerScalarPhase = 'invalid';
        return;
      case 'zero':
        if (byte === 0x2e) lexerScalarPhase = 'dot';
        else if (byte === 0x65 || byte === 0x45) lexerScalarPhase = 'exp_sign';
        else lexerScalarPhase = 'invalid';
        return;
      case 'int':
        if (isDigit) return;
        if (byte === 0x2e) lexerScalarPhase = 'dot';
        else if (byte === 0x65 || byte === 0x45) lexerScalarPhase = 'exp_sign';
        else lexerScalarPhase = 'invalid';
        return;
      case 'dot':
        lexerScalarPhase = isDigit ? 'frac' : 'invalid';
        return;
      case 'frac':
        if (isDigit) return;
        if (byte === 0x65 || byte === 0x45) lexerScalarPhase = 'exp_sign';
        else lexerScalarPhase = 'invalid';
        return;
      case 'exp_sign':
        if (byte === 0x2b || byte === 0x2d) lexerScalarPhase = 'exp_digit';
        else if (isDigit) lexerScalarPhase = 'exp';
        else lexerScalarPhase = 'invalid';
        return;
      case 'exp_digit':
        lexerScalarPhase = isDigit ? 'exp' : 'invalid';
        return;
      case 'exp':
        if (!isDigit) lexerScalarPhase = 'invalid';
        return;
      case 'lit':
        if (
          lexerScalarLiteral &&
          lexerScalarLitPos < lexerScalarLiteral.length &&
          byte === lexerScalarLiteral.charCodeAt(lexerScalarLitPos)
        ) {
          lexerScalarLitPos += 1;
        } else {
          lexerScalarPhase = 'invalid';
        }
        return;
      default:
        lexerScalarPhase = 'invalid';
    }
  }

  function isScalarGrammarComplete(): boolean {
    if (
      lexerScalarPhase === 'zero' ||
      lexerScalarPhase === 'int' ||
      lexerScalarPhase === 'frac' ||
      lexerScalarPhase === 'exp'
    ) {
      return true;
    }
    if (lexerScalarPhase === 'lit' && lexerScalarLiteral !== null) {
      return lexerScalarLitPos === lexerScalarLiteral.length;
    }
    return false;
  }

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
              top.pendingKeyIsData = !lexerRootKeyOverflow && isRawRootKeyData(lexerRootKeyRaw);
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
        stepScalarGrammar(byte);
        if (validate && lexerScalarPhase === 'invalid') {
          setParseError('Invalid JSON scalar inside skipped oversized item');
          streamPos += 1;
          return false;
        }
        lexerTokenBytes += 1;
        if (lexerItemActive) lexerItemBytes += 1;
        streamPos += 1;
        return false;
      }
      if (validate && !isScalarGrammarComplete()) {
        setParseError('Incomplete JSON scalar inside skipped oversized item');
        streamPos += 1;
        return false;
      }
      lexerTokenKind = 'none';
      lexerTokenBytes = 0;
      lexerScalarPhase = 'none';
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
        if (validate && top.state === 'comma_or_end') {
          setParseError('Missing comma before string in data array');
          streamPos += 1;
          return false;
        }
        lexerItemMissingComma = top.state === 'comma_or_end';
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
      if (validate && top) {
        const validKey = top.kind === '{' && (top.state === 'key_or_end' || top.state === 'key');
        const validVal =
          (top.kind === '{' && top.state === 'value') ||
          (top.kind === '[' && (top.state === 'value_or_end' || top.state === 'value'));
        if (!validKey && !validVal) {
          setParseError('Unexpected string inside skipped oversized item');
          streamPos += 1;
          return false;
        }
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
      if (lexerStack.length >= MAX_JSON_NESTING_DEPTH) {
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
        if (validate && top.state === 'comma_or_end') {
          setParseError('Missing comma before container in data array');
          streamPos += 1;
          return false;
        }
        lexerItemMissingComma = top.state === 'comma_or_end';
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
      if (validate && top) {
        const validOpen =
          (top.kind === '{' && top.state === 'value') ||
          (top.kind === '[' && (top.state === 'value_or_end' || top.state === 'value'));
        if (!validOpen) {
          setParseError('Unexpected container inside skipped oversized item');
          streamPos += 1;
          return false;
        }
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
      if (lexerStack.length === 1 && byte === LEFT_BRACKET) {
        lexerRootArrays.push(isDataArray);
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
      if (lexerStack.length === 0) {
        if (validate) setParseError('Unexpected JSON closing token');
        return false;
      }
      const expectedKind = byte === RIGHT_BRACE ? '{' : '[';
      const popped = lexerStack.pop();
      if (!popped) {
        return false;
      }
      if (
        validate &&
        (popped.kind !== expectedKind ||
          popped.state === 'key' ||
          popped.state === 'colon' ||
          popped.state === 'value')
      ) {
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
      if (validate && (!top || top.state !== 'comma_or_end')) {
        setParseError('Unexpected comma inside skipped oversized item');
        streamPos += 1;
        return false;
      }
      if (itemWasActive) lexerItemBytes += 1;
      if (top && top.kind === '{' && top.state === 'comma_or_end') top.state = 'key';
      else if (top && top.kind === '[' && top.state === 'comma_or_end') top.state = 'value';
      streamPos += 1;
      return false;
    }

    if (byte === COLON) {
      if (validate && (!top || top.kind !== '{' || top.state !== 'colon')) {
        setParseError('Unexpected colon inside skipped oversized item');
        streamPos += 1;
        return false;
      }
      if (itemWasActive) lexerItemBytes += 1;
      if (top && top.kind === '{' && top.state === 'colon') top.state = 'value';
      streamPos += 1;
      return false;
    }

    // Scalar start (number/literal).
    startScalarGrammar(byte);
    if (validate) {
      const validPos =
        !top ||
        (top.kind === '{' && top.state === 'value') ||
        (top.kind === '[' && (top.state === 'value_or_end' || top.state === 'value'));
      if (!validPos || lexerScalarPhase === 'invalid') {
        setParseError('Invalid JSON token inside skipped oversized item');
        streamPos += 1;
        return false;
      }
    }
    if (
      top &&
      top.kind === '[' &&
      top.isDataArray &&
      (top.state === 'value_or_end' || top.state === 'value' || top.state === 'comma_or_end')
    ) {
      lexerItemMissingComma = top.state === 'comma_or_end';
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
      let rootArrayTracked = false;
      if (depth === 1 && token === TokenType.LEFT_BRACKET) {
        rootArrayTracked =
          lexerRootArrayHead < lexerRootArrays.length
            ? lexerRootArrays[lexerRootArrayHead++]
            : false;
        if (lexerRootArrayHead >= lexerRootArrays.length) {
          lexerRootArrays = [];
          lexerRootArrayHead = 0;
        }
      }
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
        if (!currentDataArrayTracked) {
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
        currentDataArrayTracked = rootArrayTracked;
        pendingKey = undefined;
        return;
      }

      pendingKey = undefined;
      return;
    }

    if (isClose) {
      if (foundDataArray && depth === 2) {
        foundDataArray = false;
        currentDataArrayTracked = false;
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
    utf8Tail = EMPTY_BYTES;
    const tokenizer = new Tokenizer({ stringBufferSize: 64 * 1024 });
    tokenizer.onToken = handleToken;
    tokenizer.onError = handleTokenizerError;
    return tokenizer;
  }

  function writeSliceToTokenizer(slice: Uint8Array) {
    if (slice.length === 0 || parseError) return;
    if (!activeTokenizer) activeTokenizer = createTokenizer();
    let combined = slice;
    if (utf8Tail.length > 0) {
      const merged = new Uint8Array(utf8Tail.length + slice.length);
      merged.set(utf8Tail, 0);
      merged.set(slice, utf8Tail.length);
      utf8Tail = EMPTY_BYTES;
      combined = merged;
    }
    const tailLen = trailingIncompleteUtf8Len(combined);
    let toWrite = combined;
    if (tailLen > 0) {
      utf8Tail = combined.slice(combined.length - tailLen);
      toWrite = combined.subarray(0, combined.length - tailLen);
    }
    if (toWrite.length === 0) return;
    if (!isValidUtf8(toWrite)) {
      activeTokenizer = null;
      itemParser = null;
      utf8Tail = EMPTY_BYTES;
      setParseError('Invalid UTF-8 byte sequence in JSON stream');
      return;
    }

    let slicePos = 0;
    while (slicePos < toWrite.length && !parseError) {
      let subEnd = Math.min(slicePos + MAX_SINGLE_ITEM_BYTES, toWrite.length);
      while (
        subEnd > slicePos + 1 &&
        subEnd < toWrite.length &&
        (toWrite[subEnd] & 0xc0) === 0x80
      ) {
        subEnd -= 1;
      }
      const sub = toWrite.subarray(slicePos, subEnd);
      const parserBefore = itemParser;
      tokenEmittedInWrite = false;
      activeTokenizer.write(sub);
      if (parseError) return;
      if (tokenEmittedInWrite) {
        const completedLiteral = lexerScalarPhase === 'lit' && isScalarGrammarComplete();
        bytesSinceLastToken =
          subEnd === toWrite.length && !completedLiteral
            ? Math.max(0, lexerTokenBytes - utf8Tail.length)
            : 0;
      } else if (bytesSinceLastToken === 0) {
        bytesSinceLastToken += sub.length - leadingJsonWhitespaceLen(sub);
      } else if (lexerInString || leadingJsonWhitespaceLen(sub) < sub.length) {
        bytesSinceLastToken += sub.length;
      }
      if (bytesSinceLastToken > MAX_SINGLE_ITEM_BYTES) {
        activeTokenizer = null;
        itemParser = null;
        setParseError(`JSON token exceeds maximum of ${MAX_SINGLE_ITEM_BYTES} bytes`);
        return;
      }
      if (itemParser !== null && parserBefore !== null && itemParser === parserBefore) {
        activeItemRawBytes += sub.length;
        if (activeItemRawBytes > MAX_SINGLE_ITEM_BYTES) {
          activeTokenizer = null;
          itemParser = null;
          setParseError('Oversized malformed item');
          return;
        }
      }
      slicePos = subEnd;
    }
  }

  activeTokenizer = createTokenizer();

  function beginByteSkip() {
    const type = lexerItemType;
    if (options.validateStructure && (lexerItemMissingComma || structureInvalid)) {
      activeTokenizer = null;
      itemParser = null;
      utf8Tail = EMPTY_BYTES;
      setParseError('Malformed JSON separator before oversized item');
      return;
    }
    if (type === 'scalar' && lexerScalarPhase === 'invalid') {
      activeTokenizer = null;
      itemParser = null;
      utf8Tail = EMPTY_BYTES;
      setParseError('Invalid JSON scalar inside skipped oversized item');
      return;
    }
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
    resetSkipUtf8();
    for (let k = 0; k < utf8Tail.length; k += 1) {
      if (!stepSkipUtf8(utf8Tail[k])) {
        activeTokenizer = null;
        itemParser = null;
        utf8Tail = EMPTY_BYTES;
        setParseError('Invalid UTF-8 byte sequence at oversized item boundary');
        return;
      }
    }
    const tokenizerSawItem = itemParser !== null || (type === 'array' && skippingItem);
    skippingItem = true;
    itemParser = null;
    activeTokenizer = null;
    utf8Tail = EMPTY_BYTES;
    lexerByteSkipping = true;
    lexerSkipKind = type;
    if (!tokenizerSawItem || type === 'string' || type === 'scalar') {
      // No item container was pushed by the tokenizer yet (either a bare
      // string/scalar or an item that exceeded the cap in its opening chunk);
      // keep the data-array container as the baseline.
      itemContainerBaseline = containers.length;
    }
  }

  function finishByteSkip() {
    if (skipUtf8Rem !== 0) {
      resetSkipUtf8();
      lexerByteSkipping = false;
      lexerSkipKind = null;
      skippingItem = false;
      itemParser = null;
      activeTokenizer = null;
      setParseError('Incomplete UTF-8 byte sequence inside skipped oversized item');
      return;
    }
    resetSkipUtf8();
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

    if (!structureInvalid && (options.validateStructure || options.observeStructure)) {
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
      setParseError('Invalid UTF-8 BOM sequence');
      return false;
    }
    if (byte === 0xbf) {
      bomState = 3;
      return true;
    }
    bomState = 3;
    setParseError('Invalid UTF-8 BOM sequence');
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
          if (!stepSkipUtf8(byte)) {
            setParseError('Invalid UTF-8 byte sequence inside skipped oversized item');
            cursor = i + 1;
            return;
          }
          if (lexerSkipKind === 'scalar') {
            if (isScalarDelimiter(byte)) {
              if (!isScalarGrammarComplete()) {
                setParseError('Incomplete JSON scalar inside skipped oversized item');
                cursor = i + 1;
                return;
              }
              lexerTokenKind = 'none';
              lexerTokenBytes = 0;
              lexerScalarPhase = 'none';
              if (lexerItemActive && lexerItemType === 'scalar') endLexerItem();
              finishByteSkip();
              break;
            }
            stepScalarGrammar(byte);
            if (lexerScalarPhase === 'invalid') {
              setParseError('Invalid JSON scalar inside skipped oversized item');
              cursor = i + 1;
              return;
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
          if (i - 1 === cursor) cursor = i;
          continue;
        }
        if (parseError) return;
        const extendsItem = !(lexerItemType === 'scalar' && isScalarDelimiter(byte));
        if (lexerItemActive && extendsItem && lexerItemBytes + 1 > MAX_SINGLE_ITEM_BYTES) {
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
        stepLexerByte(byte, Boolean(options.validateStructure));
        if (parseError) return;
        i += 1;
        // Flush before the per-chunk root-array FIFO grows large on crafted
        // `[[],...]` payloads, bounding memory to O(1) without quadratic copying.
        if (lexerRootArrays.length >= 4096) break;
      }

      if (boundary === 'item') {
        if (i > cursor) {
          // Flush preceding items and validate pre-cap bytes of the crossing item
          // through the tokenizer before discarding it for byte-skipping.
          writeSliceToTokenizer(chunk.subarray(cursor, i));
          if (parseError) return;
        }
        beginByteSkip();
        cursor = i;
        continue;
      }
      if (boundary === 'token') {
        activeTokenizer = null;
        itemParser = null;
        utf8Tail = EMPTY_BYTES;
        setParseError(`JSON token exceeds maximum of ${MAX_SINGLE_ITEM_BYTES} bytes`);
        return;
      }

      if (i > cursor) {
        writeSliceToTokenizer(chunk.subarray(cursor, i));
        if (parseError) return;
        cursor = i;
      }
    }
  }

  function end() {
    if (parseError) return;
    if (bomState === 1 || bomState === 2) {
      setParseError('Invalid UTF-8 BOM sequence');
      return;
    }
    if (lexerByteSkipping) {
      setParseError('Tokenizer ended in the middle of a token (state: skipped item)');
      return;
    }
    if (utf8Tail.length > 0) {
      utf8Tail = EMPTY_BYTES;
      setParseError('Incomplete UTF-8 byte sequence at end of JSON stream');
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
