import { Tokenizer, TokenParser, TokenType } from '@streamparser/json';

import { MAX_SINGLE_ITEM_BYTES } from '../util/ingest-limits';

export const MAX_JSON_NESTING_DEPTH = 64;

// Feed the tokenizer in bounded slices so an item's raw byte budget is enforced
// between slices instead of waiting for `@streamparser/json` to emit a token.
// The tokenizer buffers a JSON string until its closing quote, so without this
// guard an oversized single string would grow the isolate heap until OOM.
const WRITE_SLICE_BYTES = 8 * 1024;

type ItemExtractorOptions = {
  logErrors?: boolean;
  logOversizedItems?: boolean;
  validateStructure?: boolean;
  observeStructure?: boolean;
};

type ContainerState =
  | { type: 'object'; state: 'key_or_end' | 'key' | 'colon' | 'value' | 'comma_or_end' }
  | { type: 'array'; state: 'value_or_end' | 'value' | 'comma_or_end' };

const QUOTATION_MARK = 0x22;
const REVERSE_SOLIDUS = 0x5c;
const LEFT_BRACE = 0x7b;
const RIGHT_BRACE = 0x7d;
const LEFT_BRACKET = 0x5b;
const RIGHT_BRACKET = 0x5d;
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
  let itemStartOffset = 0;
  let skippingItem = false;
  let itemParser: TokenParser | null = null;

  // Raw byte guard for the open item. While an item is active we scan its bytes
  // lexically so we know string/escape state and nesting at any byte boundary;
  // if it crosses MAX_SINGLE_ITEM_BYTES we discard the tokenizer mid-token and
  // consume the rest of the item with the byte scanner, never buffering its
  // oversized string.
  let activeTokenizer: Tokenizer | null = null;
  let tokenOffsetBase = 0;
  let streamPos = 0;
  let itemStartAbsolute = 0;
  let itemContainerBaseline = 0;
  const itemScanStack: number[] = [];
  let itemScanInString = false;
  let itemScanEscape = false;
  let itemScanUnicode = 0;
  let byteSkippingItem = false;
  let bomChecked = false;
  const leadingBytes: number[] = [];

  function startItemParser() {
    itemParser = new TokenParser({ paths: ['$'], keepStack: false });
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

  function resetItemScanState() {
    itemScanStack.length = 0;
    itemScanInString = false;
    itemScanEscape = false;
    itemScanUnicode = 0;
  }

  /**
   * Advance the byte-level lexical scan over `bytes[start..]`. With
   * `validate` true, malformed string escapes, control bytes, nested depth,
   * and mismatched closing delimiters fail like the tokenizer would. Returns
   * `ended: true` once the item's opening `{` has been balanced closed.
   */
  function scanItemBytes(
    bytes: Uint8Array,
    start: number,
    validate: boolean
  ): { cursor: number; ended: boolean } {
    let index = start;
    for (; index < bytes.length; index += 1) {
      const byte = bytes[index];

      if (itemScanInString) {
        if (itemScanUnicode > 0) {
          if (validate && !isHexDigit(byte)) {
            setParseError('Invalid unicode escape in JSON string');
            return { cursor: index + 1, ended: false };
          }
          itemScanUnicode -= 1;
          continue;
        }
        if (itemScanEscape) {
          itemScanEscape = false;
          if (byte === LATIN_SMALL_LETTER_U) {
            itemScanUnicode = 4;
            continue;
          }
          if (validate && !isSimpleEscape(byte)) {
            setParseError('Invalid escape sequence in JSON string');
            return { cursor: index + 1, ended: false };
          }
          continue;
        }
        if (byte === REVERSE_SOLIDUS) {
          itemScanEscape = true;
          continue;
        }
        if (byte === QUOTATION_MARK) {
          itemScanInString = false;
          continue;
        }
        if (validate && byte < 0x20) {
          setParseError('Unescaped control character in JSON string');
          return { cursor: index + 1, ended: false };
        }
        continue;
      }

      if (byte === QUOTATION_MARK) {
        itemScanInString = true;
        continue;
      }
      if (byte === LEFT_BRACE || byte === LEFT_BRACKET) {
        // Two outer containers (root object and $.data array) plus the current
        // item's open stack must stay below the tokenizer's nesting ceiling.
        if (validate && 2 + itemScanStack.length >= MAX_JSON_NESTING_DEPTH) {
          structureInvalid = true;
          setParseError(`JSON nesting depth exceeds maximum of ${MAX_JSON_NESTING_DEPTH}`);
          return { cursor: index + 1, ended: false };
        }
        itemScanStack.push(byte === LEFT_BRACE ? RIGHT_BRACE : RIGHT_BRACKET);
        continue;
      }
      if (byte === RIGHT_BRACE || byte === RIGHT_BRACKET) {
        const expected = itemScanStack.pop();
        if (validate && expected !== byte) {
          setParseError('Unexpected JSON closing token');
          return { cursor: index + 1, ended: false };
        }
        if (itemScanStack.length === 0) {
          return { cursor: index + 1, ended: true };
        }
      }
    }
    return { cursor: index, ended: false };
  }

  function beginByteSkip() {
    skippedItemCount += 1;
    oversizedItemCount += 1;
    if (options.logOversizedItems !== false) {
      console.warn('Skipping oversized item in queue consumer (byte budget exceeded)', {
        r2Key,
        bytesConsumed: streamPos - itemStartAbsolute,
        maxBytes: MAX_SINGLE_ITEM_BYTES,
      });
    }
    byteSkippingItem = true;
    skippingItem = true;
    itemParser = null;
    // Discard the tokenizer that may be holding an unterminated string buffer.
    activeTokenizer = null;
  }

  function finishByteSkip() {
    byteSkippingItem = false;
    skippingItem = false;
    itemParser = null;
    depth = 2;
    if (containers.length > itemContainerBaseline) containers.length = itemContainerBaseline;
    resetItemScanState();
    activeTokenizer = createTokenizerAt(streamPos);
  }

  function handleToken({ token, value, offset }: Parameters<Tokenizer['onToken']>[0]) {
    if (parseError) return;
    if (structureInvalid && options.validateStructure) return;

    const isOpen = token === TokenType.LEFT_BRACE || token === TokenType.LEFT_BRACKET;
    const isClose = token === TokenType.RIGHT_BRACE || token === TokenType.RIGHT_BRACKET;

    if (isOpen && depth >= MAX_JSON_NESTING_DEPTH) {
      structureInvalid = true;
      itemParser = null;
      setParseError(`JSON nesting depth exceeds maximum of ${MAX_JSON_NESTING_DEPTH}`);
      return;
    }

    if (isClose && depth <= 0) {
      structureInvalid = true;
      itemParser = null;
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
      if (offset - itemStartOffset > MAX_SINGLE_ITEM_BYTES) {
        skippedItemCount += 1;
        oversizedItemCount += 1;
        if (options.logOversizedItems !== false) {
          console.warn('Skipping oversized item in queue consumer (byte budget exceeded)', {
            r2Key,
            bytesConsumed: offset - itemStartOffset,
            maxBytes: MAX_SINGLE_ITEM_BYTES,
          });
        }
        skippingItem = true;
        itemParser = null;
        if (isOpen) depth++;
        if (isClose) depth--;
        if (depth === 2) skippingItem = false;
        return;
      }

      itemParser?.write({ token, value });
      if (isOpen) depth++;
      if (isClose) {
        depth--;
        if (depth === 2) itemParser = null;
      }
      return;
    }

    if (isOpen) {
      const opensDataArray =
        depth === 1 && token === TokenType.LEFT_BRACKET && pendingKey === 'data';
      if (foundDataArray && depth === 2 && token === TokenType.LEFT_BRACKET) {
        skippedItemCount += 1;
        skippingItem = true;
        depth++;
        return;
      }
      if (depth === 1 && pendingKey === 'data') {
        dataArray = opensDataArray ? 'present' : 'wrong_type';
      }
      depth++;

      if (foundDataArray && depth === 3 && token === TokenType.LEFT_BRACE) {
        itemStartOffset = offset;
        itemStartAbsolute = tokenOffsetBase + offset;
        itemContainerBaseline =
          !structureInvalid && (options.validateStructure || options.observeStructure)
            ? Math.max(0, containers.length - 1)
            : containers.length;
        resetItemScanState();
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

    if (foundDataArray && depth === 2 && token !== TokenType.COMMA && token !== TokenType.COLON) {
      skippedItemCount += 1;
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

  function createTokenizerAt(offsetBase: number): Tokenizer {
    tokenOffsetBase = offsetBase;
    const tokenizer = new Tokenizer({ stringBufferSize: 64 * 1024 });
    tokenizer.onToken = handleToken;
    tokenizer.onError = handleTokenizerError;
    return tokenizer;
  }

  activeTokenizer = createTokenizerAt(0);

  function write(chunk: Uint8Array) {
    if (parseError) return;
    if (!bomChecked) {
      const needed = 3 - leadingBytes.length;
      for (let i = 0; i < chunk.length && i < needed; i += 1) leadingBytes.push(chunk[i]);
      if (leadingBytes.length === 3) {
        bomChecked = true;
        if (leadingBytes[0] === 0xef && leadingBytes[1] === 0xbb && leadingBytes[2] === 0xbf) {
          // The tokenizer skips the BOM without incrementing its offset; map its
          // relative token offsets back to absolute stream bytes.
          tokenOffsetBase += 3;
        }
      }
    }
    let cursor = 0;

    while (cursor < chunk.length) {
      if (parseError) return;

      if (byteSkippingItem) {
        const { cursor: nextCursor, ended } = scanItemBytes(chunk, cursor, true);
        streamPos += nextCursor - cursor;
        cursor = nextCursor;
        if (parseError) return;
        if (ended) finishByteSkip();
        continue;
      }

      const insideActiveItem = itemParser !== null && !skippingItem;
      let limit = Math.min(chunk.length - cursor, WRITE_SLICE_BYTES);
      if (insideActiveItem) {
        const used = streamPos - itemStartAbsolute;
        const remaining = MAX_SINGLE_ITEM_BYTES - used;
        if (remaining <= 0) {
          beginByteSkip();
          continue;
        }
        if (limit > remaining) limit = remaining;
      }

      if (!activeTokenizer) activeTokenizer = createTokenizerAt(streamPos);
      const sliceStart = streamPos;
      const slice = chunk.subarray(cursor, cursor + limit);
      activeTokenizer.write(slice);
      if (parseError) return;
      streamPos += limit;
      cursor += limit;

      // Keep the byte-level lexical state current for the open item. If the
      // item started inside this slice, scan from its opening `{`; otherwise
      // scan the whole slice.
      if (itemParser !== null && !skippingItem) {
        const startInSlice = itemStartAbsolute > sliceStart ? itemStartAbsolute - sliceStart : 0;
        if (startInSlice < limit) scanItemBytes(slice, startInSlice, false);
      }
    }
  }

  function end() {
    if (parseError) return;
    if (byteSkippingItem) {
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
      !skippingItem,
  };
}
