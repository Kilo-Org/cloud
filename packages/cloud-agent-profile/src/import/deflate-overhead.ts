type DeflateBlock = {
  inputBits: number;
  outputBytes: number;
};

class BitReader {
  private byteIndex = 0;
  private bitIndex = 0;

  constructor(private readonly bytes: Uint8Array) {}

  get bitPosition(): number {
    return this.byteIndex * 8 + this.bitIndex;
  }

  readBit(): number {
    if (this.byteIndex >= this.bytes.length) throw new Error('Unexpected end of deflate stream');
    const bit = ((this.bytes[this.byteIndex] ?? 0) >> this.bitIndex) & 1;
    this.bitIndex += 1;
    if (this.bitIndex === 8) {
      this.bitIndex = 0;
      this.byteIndex += 1;
    }
    return bit;
  }

  readBits(count: number): number {
    let value = 0;
    for (let index = 0; index < count; index += 1) {
      value |= this.readBit() << index;
    }
    return value;
  }

  alignToByte(): void {
    if (this.bitIndex !== 0) {
      this.bitIndex = 0;
      this.byteIndex += 1;
    }
  }

  skipBytes(count: number): void {
    if (count < 0 || this.byteIndex + count > this.bytes.length) {
      throw new Error('Unexpected end of deflate stream');
    }
    this.bitIndex = 0;
    this.byteIndex += count;
  }

  hasTrailingBytes(): boolean {
    return this.byteIndex < this.bytes.length;
  }
}

type HuffmanTree = {
  maxLength: number;
  counts: Uint16Array;
  firstCode: Uint16Array;
  firstSymbol: Uint16Array;
  symbols: Uint16Array;
};

export class DeflateOutputLimitError extends Error {
  constructor() {
    super('Deflate output exceeds the declared size');
    this.name = 'DeflateOutputLimitError';
  }
}

function buildHuffmanTree(lengths: Uint8Array, maxLengthAllowed: number): HuffmanTree | null {
  const counts = new Uint16Array(maxLengthAllowed + 1);
  let maxLength = 0;

  for (let symbol = 0; symbol < lengths.length; symbol += 1) {
    const length = lengths[symbol] ?? 0;
    if (length > maxLengthAllowed) throw new Error('Invalid deflate Huffman code length');
    if (length === 0) continue;
    counts[length] += 1;
    if (length > maxLength) maxLength = length;
  }
  if (maxLength === 0) return null;

  const firstCode = new Uint16Array(maxLength + 1);
  const firstSymbol = new Uint16Array(maxLength + 1);
  let code = 0;
  let symbolIndex = 0;
  for (let length = 1; length <= maxLength; length += 1) {
    code = (code + (counts[length - 1] ?? 0)) << 1;
    const count = counts[length] ?? 0;
    if (code + count > 1 << length) {
      throw new Error('Oversubscribed deflate Huffman tree');
    }
    firstCode[length] = code;
    firstSymbol[length] = symbolIndex;
    symbolIndex += count;
  }

  const symbols = new Uint16Array(symbolIndex);
  const nextSymbol = firstSymbol.slice();
  for (let symbol = 0; symbol < lengths.length; symbol += 1) {
    const length = lengths[symbol] ?? 0;
    if (length === 0) continue;
    const position = nextSymbol[length] ?? 0;
    symbols[position] = symbol;
    nextSymbol[length] = position + 1;
  }

  return { maxLength, counts, firstCode, firstSymbol, symbols };
}

function decodeSymbol(reader: BitReader, tree: HuffmanTree): number {
  let code = 0;
  for (let length = 1; length <= tree.maxLength; length += 1) {
    code = (code << 1) | reader.readBit();
    const offset = code - (tree.firstCode[length] ?? 0);
    const count = tree.counts[length] ?? 0;
    if (offset >= 0 && offset < count) {
      return tree.symbols[(tree.firstSymbol[length] ?? 0) + offset] ?? 0;
    }
  }
  throw new Error('Invalid deflate Huffman code');
}

function requireHuffmanTree(tree: HuffmanTree | null, message: string): HuffmanTree {
  if (!tree) throw new Error(message);
  return tree;
}

const FIXED_LITERAL_LENGTH_LENGTHS = new Uint8Array(288);
for (let symbol = 0; symbol < 144; symbol += 1) FIXED_LITERAL_LENGTH_LENGTHS[symbol] = 8;
for (let symbol = 144; symbol < 256; symbol += 1) FIXED_LITERAL_LENGTH_LENGTHS[symbol] = 9;
for (let symbol = 256; symbol < 280; symbol += 1) FIXED_LITERAL_LENGTH_LENGTHS[symbol] = 7;
for (let symbol = 280; symbol < 288; symbol += 1) FIXED_LITERAL_LENGTH_LENGTHS[symbol] = 8;
const FIXED_DISTANCE_LENGTHS = new Uint8Array(32).fill(5);
const FIXED_LITERAL_LENGTH_TREE = requireHuffmanTree(
  buildHuffmanTree(FIXED_LITERAL_LENGTH_LENGTHS, 15),
  'Fixed deflate literal/length tree is unavailable'
);
const FIXED_DISTANCE_TREE = requireHuffmanTree(
  buildHuffmanTree(FIXED_DISTANCE_LENGTHS, 15),
  'Fixed deflate distance tree is unavailable'
);

const CODE_LENGTH_ORDER = [
  16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15,
] as const;
const LENGTH_BASE = [
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131,
  163, 195, 227, 258,
] as const;
const LENGTH_EXTRA_BITS = [
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
] as const;
const DISTANCE_EXTRA_BITS = [
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13,
] as const;

function buildDynamicTrees(reader: BitReader): {
  literalLengthTree: HuffmanTree;
  distanceTree: HuffmanTree | null;
} {
  const literalLengthCount = reader.readBits(5) + 257;
  if (literalLengthCount > 286) throw new Error('Invalid deflate literal/length code count');
  const distanceCount = reader.readBits(5) + 1;
  const codeLengthCount = reader.readBits(4) + 4;

  const codeLengthLengths = new Uint8Array(19);
  for (let index = 0; index < codeLengthCount; index += 1) {
    codeLengthLengths[CODE_LENGTH_ORDER[index] ?? 0] = reader.readBits(3);
  }
  const codeLengthTree = buildHuffmanTree(codeLengthLengths, 7);
  if (!codeLengthTree) throw new Error('Invalid deflate code length tree');

  const total = literalLengthCount + distanceCount;
  const lengths = new Uint8Array(total);
  let index = 0;
  while (index < total) {
    const symbol = decodeSymbol(reader, codeLengthTree);
    if (symbol <= 15) {
      lengths[index] = symbol;
      index += 1;
    } else if (symbol === 16) {
      if (index === 0) throw new Error('Invalid deflate repeat code');
      const repeat = reader.readBits(2) + 3;
      if (index + repeat > total) throw new Error('Invalid deflate code length repeat');
      const previous = lengths[index - 1] ?? 0;
      for (let count = 0; count < repeat; count += 1) {
        lengths[index] = previous;
        index += 1;
      }
    } else if (symbol === 17) {
      const repeat = reader.readBits(3) + 3;
      if (index + repeat > total) throw new Error('Invalid deflate code length repeat');
      index += repeat;
    } else if (symbol === 18) {
      const repeat = reader.readBits(7) + 11;
      if (index + repeat > total) throw new Error('Invalid deflate code length repeat');
      index += repeat;
    } else {
      throw new Error('Invalid deflate code length symbol');
    }
  }

  const literalLengthTree = buildHuffmanTree(lengths.subarray(0, literalLengthCount), 15);
  if (!literalLengthTree) throw new Error('Invalid deflate literal/length tree');
  const distanceTree = buildHuffmanTree(lengths.subarray(literalLengthCount), 15);
  return { literalLengthTree, distanceTree };
}

/**
 * Walks the DEFLATE bitstream one block at a time, reporting the input bits and
 * output bytes attributable to each block. Budget checks can then apply to each
 * decoded block instead of an arbitrary input chunk.
 */
export function* visitDeflateBlocks(
  compressed: Uint8Array,
  options: { maxOutputBytes?: number } = {}
): Generator<DeflateBlock> {
  const maxOutputBytes = options.maxOutputBytes ?? Number.POSITIVE_INFINITY;
  const reader = new BitReader(compressed);
  let final = false;
  let decodedBytes = 0;

  while (!final) {
    const blockStart = reader.bitPosition;
    final = reader.readBits(1) === 1;
    const blockType = reader.readBits(2);
    let outputBytes = 0;

    if (blockType === 0) {
      reader.alignToByte();
      const length = reader.readBits(16);
      const complement = reader.readBits(16);
      if ((length ^ 0xffff) !== complement) {
        throw new Error('Invalid deflate stored block length');
      }
      if (decodedBytes + length > maxOutputBytes) throw new DeflateOutputLimitError();
      reader.skipBytes(length);
      outputBytes = length;
    } else if (blockType === 1 || blockType === 2) {
      const trees =
        blockType === 1
          ? { literalLengthTree: FIXED_LITERAL_LENGTH_TREE, distanceTree: FIXED_DISTANCE_TREE }
          : buildDynamicTrees(reader);

      for (;;) {
        const symbol = decodeSymbol(reader, trees.literalLengthTree);
        if (symbol < 256) {
          outputBytes += 1;
          if (decodedBytes + outputBytes > maxOutputBytes) throw new DeflateOutputLimitError();
          continue;
        }
        if (symbol === 256) break;
        if (symbol > 285) throw new Error('Invalid deflate length symbol');

        const lengthIndex = symbol - 257;
        const length =
          (LENGTH_BASE[lengthIndex] ?? 0) + reader.readBits(LENGTH_EXTRA_BITS[lengthIndex] ?? 0);
        if (!trees.distanceTree) throw new Error('Missing deflate distance tree');
        const distanceSymbol = decodeSymbol(reader, trees.distanceTree);
        if (distanceSymbol > 29) throw new Error('Invalid deflate distance symbol');
        reader.readBits(DISTANCE_EXTRA_BITS[distanceSymbol] ?? 0);
        outputBytes += length;
        if (decodedBytes + outputBytes > maxOutputBytes) throw new DeflateOutputLimitError();
      }
    } else {
      throw new Error('Invalid deflate block type');
    }

    decodedBytes += outputBytes;
    yield { inputBits: reader.bitPosition - blockStart, outputBytes };
  }

  reader.alignToByte();
  if (reader.hasTrailingBytes()) {
    throw new Error('Unexpected trailing data after deflate stream');
  }
}
