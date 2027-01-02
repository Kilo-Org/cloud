import { Deflate } from 'fflate';
import { describe, expect, test, vi } from 'vitest';
import {
  decodeConfigArchive,
  decodeSkillBundleArchive,
  EXCLUDED_ARCHIVE_DIRECTORIES,
  EXCLUDED_ARCHIVE_METADATA_PATTERNS,
  EXCLUDED_ARCHIVE_ROOT_FILES,
  ImportArchiveError,
  isExcludedArchiveDirectoryName,
  isExcludedArchiveMetadataName,
  resolveConfigRoot,
  resolveSkillBundleRoot,
  type ImportArchiveErrorCode,
} from './index';
import { visitDeflateBlocks } from './deflate-overhead';
import {
  MAX_IMPORT_ARCHIVE_ENTRIES,
  MAX_IMPORT_ARCHIVE_EXPANDED_BYTES,
  MAX_IMPORT_ENCODED_LENGTH,
  MAX_IMPORT_ENTRY_EXPANDED_BYTES,
  MAX_IMPORT_ZIP_BYTES,
  isImportArchiveWithinLimit,
  isImportEncodedWithinLimit,
} from './limits';
import { buildStoredZip, buildZip } from './test-fixtures';

function expectArchiveError(run: () => unknown, code: ImportArchiveErrorCode): void {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(ImportArchiveError);
    expect((error as ImportArchiveError).code).toBe(code);
    return;
  }
  throw new Error(`Expected ImportArchiveError with code ${code}`);
}

class DeflateBitWriter {
  private readonly bytes: number[] = [];
  private buffer = 0;
  private bitCount = 0;

  writeBits(value: number, count: number): void {
    for (let index = 0; index < count; index += 1) {
      this.buffer |= ((value >>> index) & 1) << this.bitCount;
      this.bitCount += 1;
      if (this.bitCount === 8) {
        this.bytes.push(this.buffer);
        this.buffer = 0;
        this.bitCount = 0;
      }
    }
  }

  writeHuffman(code: number, length: number): void {
    for (let index = length - 1; index >= 0; index -= 1) {
      this.writeBits((code >>> index) & 1, 1);
    }
  }

  finish(): Uint8Array {
    if (this.bitCount !== 0) {
      this.bytes.push(this.buffer);
      this.buffer = 0;
      this.bitCount = 0;
    }
    return Uint8Array.from(this.bytes);
  }

  alignToByte(): void {
    if (this.bitCount !== 0) {
      this.bytes.push(this.buffer);
      this.buffer = 0;
      this.bitCount = 0;
    }
  }
}

function writeEmptyStoredBlock(writer: DeflateBitWriter, final: boolean): void {
  writer.writeBits(final ? 1 : 0, 1);
  writer.writeBits(0, 2);
  writer.alignToByte();
  writer.writeBits(0, 16);
  writer.writeBits(0xffff, 16);
}

function writeEmptyStoredBlocks(writer: DeflateBitWriter, count: number): void {
  for (let index = 0; index < count; index += 1) {
    writeEmptyStoredBlock(writer, index === count - 1);
  }
}

function writeStoredBlock(writer: DeflateBitWriter, length: number, final: boolean): void {
  writer.writeBits(final ? 1 : 0, 1);
  writer.writeBits(0, 2);
  writer.alignToByte();
  writer.writeBits(length, 16);
  writer.writeBits(~length & 0xffff, 16);
  for (let index = 0; index < length; index += 1) {
    writer.writeBits(0, 8);
  }
}

function writeFixedBlockHeader(writer: DeflateBitWriter, final: boolean): void {
  writer.writeBits(final ? 1 : 0, 1);
  writer.writeBits(1, 2);
}

function writeFixedLiteralA(writer: DeflateBitWriter): void {
  // Fixed Huffman code for 0x61 ('a'): 48 + 0x61.
  writer.writeHuffman(0x91, 8);
}

function writeFixedLength258(writer: DeflateBitWriter): void {
  // Fixed Huffman code for length code 285 (258 bytes) with distance code 0 (1 byte).
  writer.writeHuffman(197, 8);
  writer.writeHuffman(0, 5);
}

function writeFixedEndOfBlock(writer: DeflateBitWriter): void {
  writer.writeHuffman(0, 7);
}

function writeEmptyFixedBlocks(writer: DeflateBitWriter, count: number): void {
  for (let index = 0; index < count; index += 1) {
    writeFixedBlockHeader(writer, index === count - 1);
    writeFixedEndOfBlock(writer);
  }
}

const HIGH_RATIO_PREFIX_BYTES = 1 + 20 * 258;

function writeHighRatioPrefix(writer: DeflateBitWriter): void {
  writeFixedBlockHeader(writer, false);
  writeFixedLiteralA(writer);
  for (let index = 0; index < 20; index += 1) {
    writeFixedLength258(writer);
  }
  writeFixedEndOfBlock(writer);
}

function buildCanonicalCodes(lengths: number[]): number[] {
  const maxLength = Math.max(...lengths);
  const counts = new Uint16Array(maxLength + 1);
  for (const length of lengths) {
    if (length > 0) counts[length] = (counts[length] ?? 0) + 1;
  }
  const nextCode = new Uint16Array(maxLength + 1);
  let code = 0;
  for (let length = 1; length <= maxLength; length += 1) {
    code = (code + (counts[length - 1] ?? 0)) << 1;
    nextCode[length] = code;
  }
  return lengths.map(length => {
    if (length === 0) return 0;
    const assigned = nextCode[length] ?? 0;
    nextCode[length] = assigned + 1;
    return assigned;
  });
}

function writeDynamicLiteralBlock(
  writer: DeflateBitWriter,
  literalSymbol: number,
  count: number,
  final: boolean
): void {
  const literalLengthLengths: number[] = new Array(258).fill(8);
  literalLengthLengths[257] = 9;
  literalLengthLengths[literalSymbol] = 10;
  literalLengthLengths[256] = 10;
  const distanceLengths = [0];
  const allLengths = [...literalLengthLengths, ...distanceLengths];

  const codeLengthAlphabetOrder = [16, 17, 18, 0, 8, 7, 9, 6, 10];
  const codeLengthLengthsBySymbol = new Array(19).fill(0);
  for (const symbol of [0, 8, 9, 10]) {
    codeLengthLengthsBySymbol[symbol] = 2;
  }
  const codeLengthCodes = buildCanonicalCodes(codeLengthLengthsBySymbol);

  writer.writeBits(final ? 1 : 0, 1);
  writer.writeBits(2, 2);
  writer.writeBits(1, 5);
  writer.writeBits(0, 5);
  writer.writeBits(5, 4);
  for (const symbol of codeLengthAlphabetOrder) {
    writer.writeBits(codeLengthLengthsBySymbol[symbol] ?? 0, 3);
  }
  for (const length of allLengths) {
    writer.writeHuffman(codeLengthCodes[length] ?? 0, 2);
  }

  const literalLengthCodes = buildCanonicalCodes(literalLengthLengths);
  for (let index = 0; index < count; index += 1) {
    writer.writeHuffman(literalLengthCodes[literalSymbol] ?? 0, 10);
  }
  writer.writeHuffman(literalLengthCodes[256] ?? 0, 10);
}

type DeflatedZipEntry = {
  path: string;
  compressed: Uint8Array;
  originalSize: number;
};

function deflateRaw(data: Uint8Array): Uint8Array {
  const deflator = new Deflate();
  const chunks: Uint8Array[] = [];
  deflator.ondata = chunk => {
    chunks.push(chunk);
  };
  deflator.push(data, true);
  const output = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.length;
  }
  return output;
}

function buildDeflatedZip(entries: DeflatedZipEntry[]): Uint8Array {
  const encoder = new TextEncoder();
  const localChunks: Uint8Array[] = [];
  const centralChunks: Uint8Array[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.path);
    const local = new Uint8Array(30 + nameBytes.length + entry.compressed.length);
    const localView = new DataView(local.buffer);
    localView.setUint32(0, 0x04034b50, true);
    localView.setUint16(4, 20, true);
    localView.setUint16(6, 0, true);
    localView.setUint16(8, 8, true);
    localView.setUint32(18, entry.compressed.length, true);
    localView.setUint32(22, entry.originalSize, true);
    localView.setUint16(26, nameBytes.length, true);
    local.set(nameBytes, 30);
    local.set(entry.compressed, 30 + nameBytes.length);
    localChunks.push(local);

    const central = new Uint8Array(46 + nameBytes.length);
    const centralView = new DataView(central.buffer);
    centralView.setUint32(0, 0x02014b50, true);
    centralView.setUint16(4, 20, true);
    centralView.setUint16(6, 20, true);
    centralView.setUint16(10, 8, true);
    centralView.setUint32(20, entry.compressed.length, true);
    centralView.setUint32(24, entry.originalSize, true);
    centralView.setUint16(28, nameBytes.length, true);
    centralView.setUint32(42, offset, true);
    central.set(nameBytes, 46);
    centralChunks.push(central);

    offset += local.length;
  }

  const centralSize = centralChunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const eocd = new Uint8Array(22);
  const eocdView = new DataView(eocd.buffer);
  eocdView.setUint32(0, 0x06054b50, true);
  eocdView.setUint16(8, entries.length, true);
  eocdView.setUint16(10, entries.length, true);
  eocdView.setUint32(12, centralSize, true);
  eocdView.setUint32(16, offset, true);

  const output = new Uint8Array(offset + centralSize + eocd.length);
  let cursor = 0;
  for (const chunk of [...localChunks, ...centralChunks, eocd]) {
    output.set(chunk, cursor);
    cursor += chunk.length;
  }
  return output;
}

describe('resolveConfigRoot', () => {
  test('strips an unrecognized outer wrapper directory', () => {
    expect(resolveConfigRoot(['my-config/agent/reviewer.md'])).toBe('my-config');
    expect(resolveConfigRoot(['.kilo/command/fix.md', '.kilo/skills/deploy/SKILL.md'])).toBe(
      '.kilo'
    );
  });

  test('keeps a sole top-level directory that is a known config directory name', () => {
    expect(resolveConfigRoot(['agent/reviewer.md'])).toBeNull();
    expect(resolveConfigRoot(['agents/reviewer.md', 'commands/fix.md'])).toBeNull();
    expect(resolveConfigRoot(['skills/deploy/SKILL.md'])).toBeNull();
    expect(resolveConfigRoot(['instructions/style.md'])).toBeNull();
  });

  test('keeps a bare config file and mixed roots', () => {
    expect(resolveConfigRoot(['kilo.jsonc'])).toBeNull();
    expect(resolveConfigRoot(['kilo.json', 'agent/reviewer.md'])).toBeNull();
  });
});

describe('resolveSkillBundleRoot', () => {
  test('strips a sole top-level directory even when it is a config directory name', () => {
    expect(resolveSkillBundleRoot(['commands/SKILL.md'])).toBe('commands');
    expect(resolveSkillBundleRoot(['skills/deploy/SKILL.md'])).toBe('skills');
    expect(resolveSkillBundleRoot(['my-skill/SKILL.md'])).toBe('my-skill');
  });

  test('keeps a bundle already rooted at SKILL.md', () => {
    expect(resolveSkillBundleRoot(['SKILL.md'])).toBeNull();
    expect(resolveSkillBundleRoot(['SKILL.md', 'helper.txt'])).toBeNull();
  });

  test('keeps mixed roots with a stray root file', () => {
    expect(resolveSkillBundleRoot(['my-skill/SKILL.md', 'README.md'])).toBeNull();
  });
});

describe('decodeConfigArchive', () => {
  test('decodes entries and strips a wrapper directory', () => {
    const decoded = decodeConfigArchive(
      buildZip({ 'my-config/agent/reviewer.md': 'Review.', 'my-config/kilo.jsonc': '{}' })
    );
    expect(decoded.entries.map(entry => entry.path).sort()).toEqual([
      'agent/reviewer.md',
      'kilo.jsonc',
    ]);
    expect(decoded.issues).toEqual([]);
  });

  test('does not strip a wrapper that also names a top-level file', () => {
    const zip = buildZip({ foo: 'Root file', 'foo/bar.md': 'Nested file' });
    for (const decode of [decodeConfigArchive, decodeSkillBundleArchive]) {
      expect(
        decode(zip)
          .entries.map(entry => entry.path)
          .sort()
      ).toEqual(['foo', 'foo/bar.md']);
    }
  });

  test('rejects a deflated member whose declared expanded size is too small', () => {
    const zip = buildZip({
      'instructions/big.md': 'x'.repeat(MAX_IMPORT_ENTRY_EXPANDED_BYTES + 1),
    });
    const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
    const centralOffset = view.getUint32(zip.byteLength - 6, true);
    expect(view.getUint32(centralOffset, true)).toBe(0x02014b50);
    expect(view.getUint16(centralOffset + 10, true)).toBe(8);
    view.setUint32(centralOffset + 24, 1, true);

    expectArchiveError(() => decodeConfigArchive(zip), 'invalid-archive');
  });

  test('rejects a deflated member made of zero-output blocks', () => {
    const storedWriter = new DeflateBitWriter();
    writeEmptyStoredBlocks(storedWriter, 500);
    const fixedWriter = new DeflateBitWriter();
    writeEmptyFixedBlocks(fixedWriter, 2000);

    for (const compressed of [storedWriter.finish(), fixedWriter.finish()]) {
      const zip = buildDeflatedZip([{ path: 'agent/empty.md', compressed, originalSize: 1000 }]);
      try {
        decodeConfigArchive(zip);
      } catch (error) {
        expect(error).toBeInstanceOf(ImportArchiveError);
        expect((error as ImportArchiveError).code).toBe('invalid-archive');
        expect((error as ImportArchiveError).message).toBe(
          'agent/empty.md consumes excessive input without output'
        );
        continue;
      }
      throw new Error('Expected excessive zero-output input error');
    }
  });

  test('rejects a single Huffman block that expands past its declared size', () => {
    const writer = new DeflateBitWriter();
    writeFixedBlockHeader(writer, true);
    writeFixedLiteralA(writer);
    for (let index = 0; index < 1000; index += 1) {
      writeFixedLength258(writer);
    }
    writeFixedEndOfBlock(writer);
    const compressed = writer.finish();
    expect(compressed.byteLength).toBeLessThanOrEqual(2048 + Math.ceil((1000 * 5) / 4));
    const zip = buildDeflatedZip([{ path: 'agent/oversized.md', compressed, originalSize: 1000 }]);

    try {
      decodeConfigArchive(zip);
    } catch (error) {
      expect(error).toBeInstanceOf(ImportArchiveError);
      expect((error as ImportArchiveError).code).toBe('invalid-archive');
      expect((error as ImportArchiveError).message).toBe(
        'agent/oversized.md exceeds its declared size'
      );
      return;
    }
    throw new Error('Expected declared-size expansion error');
  });

  test('rejects a single stored block that expands past its declared size', () => {
    const writer = new DeflateBitWriter();
    writeStoredBlock(writer, 1000, true);
    const compressed = writer.finish();
    expect(compressed.byteLength).toBeLessThanOrEqual(2048 + Math.ceil((500 * 5) / 4));
    const zip = buildDeflatedZip([
      { path: 'agent/stored-oversized.md', compressed, originalSize: 500 },
    ]);

    try {
      decodeConfigArchive(zip);
    } catch (error) {
      expect(error).toBeInstanceOf(ImportArchiveError);
      expect((error as ImportArchiveError).code).toBe('invalid-archive');
      expect((error as ImportArchiveError).message).toBe(
        'agent/stored-oversized.md exceeds its declared size'
      );
      return;
    }
    throw new Error('Expected declared-size expansion error');
  });

  test('rejects dynamic headers declaring more than 286 literal/length codes', () => {
    const writer = new DeflateBitWriter();
    writer.writeBits(1, 1);
    writer.writeBits(2, 2);
    writer.writeBits(287 - 257, 5);

    expect(() => Array.from(visitDeflateBlocks(writer.finish()))).toThrow(
      'Invalid deflate literal/length code count'
    );
  });

  test('rejects oversubscribed Huffman trees during the block pre-scan', () => {
    const writer = new DeflateBitWriter();
    writer.writeBits(1, 1);
    writer.writeBits(2, 2);
    writer.writeBits(0, 5);
    writer.writeBits(0, 5);
    writer.writeBits(0, 4);
    for (const length of [1, 1, 1, 0]) {
      writer.writeBits(length, 3);
    }

    expect(() => Array.from(visitDeflateBlocks(writer.finish()))).toThrow(
      'Oversubscribed deflate Huffman tree'
    );
  });

  test('rejects trailing bytes after a valid final deflate block', () => {
    const writer = new DeflateBitWriter();
    writeStoredBlock(writer, 1000, true);
    const deflated = writer.finish();
    const trailingBytes = 2200;
    const compressed = new Uint8Array(deflated.length + trailingBytes);
    compressed.set(deflated);
    expect(compressed.byteLength).toBeLessThanOrEqual(2048 + Math.ceil((1000 * 5) / 4));
    const zip = buildDeflatedZip([
      { path: 'agent/trailing-bytes.md', compressed, originalSize: 1000 },
    ]);

    expectArchiveError(() => decodeConfigArchive(zip), 'invalid-archive');
  });

  test('rejects trailing zero-output blocks after valid output', () => {
    const writer = new DeflateBitWriter();
    writeHighRatioPrefix(writer);
    writeEmptyStoredBlocks(writer, 650);
    const zip = buildDeflatedZip([
      {
        path: 'agent/trailing.md',
        compressed: writer.finish(),
        originalSize: HIGH_RATIO_PREFIX_BYTES,
      },
    ]);

    try {
      decodeConfigArchive(zip);
    } catch (error) {
      expect(error).toBeInstanceOf(ImportArchiveError);
      expect((error as ImportArchiveError).code).toBe('invalid-archive');
      expect((error as ImportArchiveError).message).toBe(
        'agent/trailing.md consumes excessive input without output'
      );
      return;
    }
    throw new Error('Expected excessive zero-output input error');
  });

  test('rejects excessive block overhead after compressible output', () => {
    const writer = new DeflateBitWriter();
    writeHighRatioPrefix(writer);
    const literalBlocks = 3000;
    for (let index = 0; index < literalBlocks; index += 1) {
      writeFixedBlockHeader(writer, index === literalBlocks - 1);
      writeFixedLiteralA(writer);
      writeFixedEndOfBlock(writer);
    }
    const compressed = writer.finish();
    const originalSize = HIGH_RATIO_PREFIX_BYTES + literalBlocks;
    expect(compressed.byteLength).toBeLessThanOrEqual(2048 + Math.ceil((originalSize * 5) / 4));
    const zip = buildDeflatedZip([{ path: 'agent/overhead.md', compressed, originalSize }]);

    expectArchiveError(() => decodeConfigArchive(zip), 'invalid-archive');
  });

  test('rejects repeated overhead runs interspersed with compressible output', () => {
    const writer = new DeflateBitWriter();
    const cycles = 12;
    const overheadBlocks = 212;
    for (let cycle = 0; cycle < cycles; cycle += 1) {
      for (let block = 0; block < overheadBlocks; block += 1) {
        writeFixedBlockHeader(writer, false);
        writeFixedLiteralA(writer);
        writeFixedEndOfBlock(writer);
      }
      writeHighRatioPrefix(writer);
    }
    writeFixedBlockHeader(writer, true);
    writeFixedEndOfBlock(writer);
    const compressed = writer.finish();
    const originalSize = cycles * (overheadBlocks + HIGH_RATIO_PREFIX_BYTES);
    const zip = buildDeflatedZip([{ path: 'agent/repeated.md', compressed, originalSize }]);

    try {
      decodeConfigArchive(zip);
    } catch (error) {
      expect(error).toBeInstanceOf(ImportArchiveError);
      expect((error as ImportArchiveError).code).toBe('invalid-archive');
      expect((error as ImportArchiveError).message).toBe(
        'agent/repeated.md has excessive compressed input overhead'
      );
      return;
    }
    throw new Error('Expected excessive compressed input overhead error');
  });

  test('rejects balanced overhead cycles whose excess is offset by output', () => {
    const writer = new DeflateBitWriter();
    const cycles = 12;
    const overheadBlocks = 172;
    const storedBytes = 210;
    for (let cycle = 0; cycle < cycles; cycle += 1) {
      for (let block = 0; block < overheadBlocks; block += 1) {
        writeFixedBlockHeader(writer, false);
        writeFixedLiteralA(writer);
        writeFixedEndOfBlock(writer);
      }
      writeStoredBlock(writer, storedBytes, false);
    }
    writeFixedBlockHeader(writer, true);
    writeFixedEndOfBlock(writer);
    const compressed = writer.finish();
    const originalSize = cycles * (overheadBlocks + storedBytes);
    const zip = buildDeflatedZip([{ path: 'agent/balanced.md', compressed, originalSize }]);

    try {
      decodeConfigArchive(zip);
    } catch (error) {
      expect(error).toBeInstanceOf(ImportArchiveError);
      expect((error as ImportArchiveError).code).toBe('invalid-archive');
      expect((error as ImportArchiveError).message).toBe(
        'agent/balanced.md has excessive compressed input overhead'
      );
      return;
    }
    throw new Error('Expected excessive compressed input overhead error');
  });

  test('accepts balanced overhead cycles within the entry budget', () => {
    const writer = new DeflateBitWriter();
    const cycles = 12;
    const overheadBlocks = 50;
    const storedBytes = 210;
    for (let cycle = 0; cycle < cycles; cycle += 1) {
      for (let block = 0; block < overheadBlocks; block += 1) {
        writeFixedBlockHeader(writer, false);
        writeFixedLiteralA(writer);
        writeFixedEndOfBlock(writer);
      }
      writeStoredBlock(writer, storedBytes, false);
    }
    writeFixedBlockHeader(writer, true);
    writeFixedEndOfBlock(writer);
    const compressed = writer.finish();
    const originalSize = cycles * (overheadBlocks + storedBytes);
    const zip = buildDeflatedZip([{ path: 'agent/balanced.md', compressed, originalSize }]);

    const decoded = decodeConfigArchive(zip);
    expect(decoded.entries[0]?.content.length).toBe(originalSize);
  });

  test('rejects repeated empty blocks paired with match output', () => {
    const writer = new DeflateBitWriter();
    writeHighRatioPrefix(writer);
    const cycles = 200;
    for (let cycle = 0; cycle < cycles; cycle += 1) {
      for (let block = 0; block < 10; block += 1) {
        writeFixedBlockHeader(writer, false);
        writeFixedEndOfBlock(writer);
      }
      writeFixedBlockHeader(writer, false);
      writeFixedLength258(writer);
      writeFixedEndOfBlock(writer);
    }
    writeFixedBlockHeader(writer, true);
    writeFixedEndOfBlock(writer);
    const compressed = writer.finish();
    const originalSize = HIGH_RATIO_PREFIX_BYTES + cycles * 258;
    const zip = buildDeflatedZip([{ path: 'agent/paired.md', compressed, originalSize }]);

    try {
      decodeConfigArchive(zip);
    } catch (error) {
      expect(error).toBeInstanceOf(ImportArchiveError);
      expect((error as ImportArchiveError).code).toBe('invalid-archive');
      expect((error as ImportArchiveError).message).toBe(
        'agent/paired.md has excessive compressed input overhead'
      );
      return;
    }
    throw new Error('Expected excessive compressed input overhead error');
  });

  test('decodes a long exact-ratio dynamic Huffman entry', () => {
    const writer = new DeflateBitWriter();
    const outputLength = 300_000;
    writeDynamicLiteralBlock(writer, 0x61, outputLength, true);
    const compressed = writer.finish();
    const zip = buildDeflatedZip([
      { path: 'agent/ratio.md', compressed, originalSize: outputLength },
    ]);

    const decoded = decodeConfigArchive(zip);
    expect(decoded.entries).toHaveLength(1);
    expect(decoded.entries[0]?.content).toBe('a'.repeat(outputLength));
  });

  test('decodes a legitimate multi-block dynamic Huffman entry', () => {
    const data = new Uint8Array(256 * 1024);
    let state = 123456789;
    for (let index = 0; index < data.length; index += 1) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      data[index] = index % 13 === 0 ? 33 + (state % 90) : 65 + (index % 26);
    }
    const deflator = new Deflate();
    const compressedChunks: Uint8Array[] = [];
    deflator.ondata = chunk => {
      compressedChunks.push(chunk);
    };
    const chunkSize = 32 * 1024;
    for (let offset = 0; offset < data.length; offset += chunkSize) {
      deflator.push(data.subarray(offset, offset + chunkSize), offset + chunkSize >= data.length);
    }
    const compressed = new Uint8Array(
      compressedChunks.reduce((sum, chunk) => sum + chunk.length, 0)
    );
    let writeOffset = 0;
    for (const chunk of compressedChunks) {
      compressed.set(chunk, writeOffset);
      writeOffset += chunk.length;
    }

    const decoded = decodeConfigArchive(
      buildDeflatedZip([{ path: 'agent/dynamic.md', compressed, originalSize: data.length }])
    );
    expect(decoded.entries).toHaveLength(1);
    expect(decoded.entries[0]?.path).toBe('agent/dynamic.md');
    expect(decoded.entries[0]?.content).toBe(new TextDecoder().decode(data));
  });

  test('rejects archive-wide zero-output block runs across entries', () => {
    const entries = Array.from({ length: 9 }, (_, index) => {
      const writer = new DeflateBitWriter();
      writeEmptyStoredBlocks(writer, 400);
      return {
        path: `agent/empty-${index}.md`,
        compressed: writer.finish(),
        originalSize: 0,
      };
    });

    try {
      decodeConfigArchive(buildDeflatedZip(entries));
    } catch (error) {
      expect(error).toBeInstanceOf(ImportArchiveError);
      expect((error as ImportArchiveError).code).toBe('invalid-archive');
      expect((error as ImportArchiveError).message).toBe(
        'Archive consumes excessive input without output'
      );
      return;
    }
    throw new Error('Expected archive-wide excessive zero-output input error');
  });

  test('rejects archive-wide excessive compressed input overhead across entries', () => {
    const entries = Array.from({ length: 10 }, (_, index) => {
      const writer = new DeflateBitWriter();
      const literalBlocks = 1900;
      for (let block = 0; block < literalBlocks; block += 1) {
        writeFixedBlockHeader(writer, false);
        writeFixedLiteralA(writer);
        writeFixedEndOfBlock(writer);
      }
      writeFixedBlockHeader(writer, true);
      writeFixedLiteralA(writer);
      for (let repeat = 0; repeat < 20; repeat += 1) {
        writeFixedLength258(writer);
      }
      writeFixedEndOfBlock(writer);
      return {
        path: `agent/overhead-${index}.md`,
        compressed: writer.finish(),
        originalSize: literalBlocks + 1 + 20 * 258,
      };
    });
    const zip = buildDeflatedZip(entries);

    try {
      decodeConfigArchive(zip);
    } catch (error) {
      expect(error).toBeInstanceOf(ImportArchiveError);
      expect((error as ImportArchiveError).code).toBe('invalid-archive');
      expect((error as ImportArchiveError).message).toBe(
        'Archive has excessive compressed input overhead'
      );
      return;
    }
    throw new Error('Expected archive-wide excessive compressed input overhead error');
  });

  test('decodes legitimate empty deflated members', () => {
    const decoded = decodeConfigArchive(
      buildDeflatedZip([
        {
          path: 'agent/empty-fixed.md',
          compressed: new Uint8Array([0x03, 0x00]),
          originalSize: 0,
        },
        {
          path: 'agent/empty-stored.md',
          compressed: new Uint8Array([0x01, 0x00, 0x00, 0xff, 0xff]),
          originalSize: 0,
        },
      ])
    );

    expect(decoded.entries).toEqual([
      { path: 'agent/empty-fixed.md', content: '' },
      { path: 'agent/empty-stored.md', content: '' },
    ]);
    expect(decoded.issues).toEqual([]);
  });

  test('decodes an entry name with invalid UTF-8 bytes without aborting', () => {
    const zip = buildStoredZip([{ path: 'a', content: 'x' }]);
    const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
    const centralOffset = view.getUint32(zip.byteLength - 6, true);
    const localOffset = view.getUint32(centralOffset + 42, true);
    zip[localOffset + 30] = 0xff;
    zip[centralOffset + 46] = 0xff;

    const decoded = decodeConfigArchive(zip);
    expect(decoded.entries).toEqual([{ path: '\uFFFD', content: 'x' }]);
  });

  test('keeps an unwrapped single-category archive at its root', () => {
    const decoded = decodeConfigArchive(buildZip({ 'agent/reviewer.md': 'Review.' }));
    expect(decoded.entries.map(entry => entry.path)).toEqual(['agent/reviewer.md']);
  });

  test('shares canonical archive exclusion definitions across consumers', () => {
    expect(EXCLUDED_ARCHIVE_DIRECTORIES).toEqual(['node_modules', '.git', '__MACOSX']);
    expect(EXCLUDED_ARCHIVE_METADATA_PATTERNS).toEqual([
      '.DS_Store',
      '._*',
      'Thumbs.db',
      'desktop.ini',
    ]);
    expect(EXCLUDED_ARCHIVE_ROOT_FILES).toContain('package.json');
    expect(EXCLUDED_ARCHIVE_ROOT_FILES).toContain('.bash-permission-migrated');
    expect(isExcludedArchiveDirectoryName('NODE_MODULES')).toBe(true);
    expect(isExcludedArchiveMetadataName('._SKILL.md')).toBe(true);
    expect(isExcludedArchiveMetadataName('THUMBS.DB')).toBe(true);
    expect(isExcludedArchiveDirectoryName('skills')).toBe(false);
  });

  test('skips junk entries and directory members', () => {
    const decoded = decodeConfigArchive(
      buildZip({
        'agent/reviewer.md': 'Review.',
        '__MACOSX/agent/._reviewer.md': 'junk',
        'node_modules/pkg/index.js': 'junk',
        '.git/HEAD': 'junk',
        '.DS_Store': 'junk',
        'agent/': '',
      })
    );
    expect(decoded.entries.map(entry => entry.path)).toEqual(['agent/reviewer.md']);
  });

  test('skips AppleDouble companion entries at any depth', () => {
    const decoded = decodeConfigArchive(
      buildZip({
        'agent/reviewer.md': 'Review.',
        'agent/._reviewer.md': 'junk',
        '._SKILL.md': 'junk',
      })
    );
    expect(decoded.entries.map(entry => entry.path)).toEqual(['agent/reviewer.md']);
  });

  test('decodes a skill bundle rooted under a reserved config directory name', () => {
    const decoded = decodeSkillBundleArchive(
      buildZip({ 'commands/SKILL.md': '# Skill', 'commands/helper.txt': 'Helper.' })
    );
    expect(decoded.entries.map(entry => entry.path).sort()).toEqual(['SKILL.md', 'helper.txt']);
  });

  test('keeps a skill bundle already rooted at SKILL.md', () => {
    const decoded = decodeSkillBundleArchive(buildZip({ 'SKILL.md': '# Skill' }));
    expect(decoded.entries.map(entry => entry.path)).toEqual(['SKILL.md']);
  });

  test('skips POSIX symlink entries with a warning instead of decoding the target path', () => {
    const decoded = decodeConfigArchive(
      buildStoredZip([
        {
          path: 'kilo-config/agent/reviewer.md',
          content: 'Review.',
          versionMadeBy: (3 << 8) | 20,
          externalFileAttributes: 0o100644 << 16,
        },
        {
          path: 'kilo-config/agent/secret.md',
          content: '/home/user/.config/secret',
          versionMadeBy: (3 << 8) | 20,
          externalFileAttributes: 0o120777 << 16,
        },
        {
          path: 'kilo-config/agent/darwin-link.md',
          content: '/home/user/secret',
          versionMadeBy: (19 << 8) | 20,
          externalFileAttributes: 0o120777 << 16,
        },
        {
          path: 'kilo-config/agent/windows-entry.md',
          content: 'Windows.',
          versionMadeBy: (0 << 8) | 20,
          externalFileAttributes: 0o120777 << 16,
        },
      ])
    );

    expect(decoded.entries).toEqual([
      { path: 'agent/reviewer.md', content: 'Review.' },
      { path: 'agent/windows-entry.md', content: 'Windows.' },
    ]);
    const symlinkIssues = decoded.issues.filter(
      issue => issue.code === 'invalid-entry-path' && issue.severity === 'warning'
    );
    expect(symlinkIssues.map(issue => issue.path).sort()).toEqual([
      'agent/darwin-link.md',
      'agent/secret.md',
    ]);
    for (const issue of symlinkIssues) {
      expect(issue.message).toContain('symbolic links are not supported');
    }
  });

  test('reports invalid entry paths as warnings instead of dropping them silently', () => {
    const decoded = decodeConfigArchive(
      buildZip({ 'agent/reviewer.md': 'Review.', '/etc/passwd': 'nope' })
    );
    expect(decoded.entries.map(entry => entry.path)).toEqual(['agent/reviewer.md']);
    const issue = decoded.issues.find(candidate => candidate.code === 'invalid-entry-path');
    expect(issue).toBeDefined();
    expect(issue?.severity).toBe('warning');
    expect(issue?.path).toBe('/etc/passwd');
  });

  test('reports non-UTF-8 entries as unreadable instead of dropping them silently', () => {
    const decoded = decodeConfigArchive(
      buildZip({
        'agent/reviewer.md': 'Review.',
        'agent/binary.bin': new Uint8Array([0xff, 0xfe, 0x00, 0x01]),
      })
    );
    expect(decoded.entries.map(entry => entry.path)).toEqual(['agent/reviewer.md']);
    const issue = decoded.issues.find(candidate => candidate.code === 'unreadable-entry');
    expect(issue?.severity).toBe('warning');
    expect(issue?.path).toBe('agent/binary.bin');
  });

  test('reports invalid UTF-8 in a deflated member and still decodes later entries', () => {
    const badBytes = new Uint8Array([0xff, 0xfe, 0x00, 0x01]);
    const goodBytes = new TextEncoder().encode('Good.');
    const zip = buildDeflatedZip([
      {
        path: 'agent/bad.bin',
        compressed: deflateRaw(badBytes),
        originalSize: badBytes.length,
      },
      {
        path: 'agent/good.md',
        compressed: deflateRaw(goodBytes),
        originalSize: goodBytes.length,
      },
    ]);

    const decoded = decodeConfigArchive(zip);
    expect(decoded.entries).toEqual([{ path: 'agent/good.md', content: 'Good.' }]);
    const issue = decoded.issues.find(candidate => candidate.code === 'unreadable-entry');
    expect(issue?.severity).toBe('warning');
    expect(issue?.path).toBe('agent/bad.bin');
  });

  test('strips a UTF-8 BOM from stored and deflated members', () => {
    for (const zip of [
      buildStoredZip([{ path: 'agent/bom.md', content: '\uFEFFHello' }]),
      buildZip({ 'agent/bom.md': '\uFEFFHello' }),
    ]) {
      const decoded = decodeConfigArchive(zip);
      expect(decoded.entries).toEqual([{ path: 'agent/bom.md', content: 'Hello' }]);
    }
  });

  test('decodes stored members from a subarray of the input archive without copying', () => {
    const content = 'Review.';
    const contentBytes = new TextEncoder().encode(content);
    const zip = buildStoredZip([{ path: 'agent/reviewer.md', content }]);
    const decodeSpy = vi.spyOn(TextDecoder.prototype, 'decode');
    try {
      const decoded = decodeConfigArchive(zip);
      expect(decoded.entries).toEqual([{ path: 'agent/reviewer.md', content }]);
      const memberCall = decodeSpy.mock.calls.find(call => {
        const input = call[0];
        return input instanceof Uint8Array && input.byteLength === contentBytes.byteLength;
      });
      expect(memberCall).toBeDefined();
      const input = memberCall?.[0] as Uint8Array;
      expect(input.buffer).toBe(zip.buffer);
      expect(input.byteOffset).toBeGreaterThan(0);
    } finally {
      decodeSpy.mockRestore();
    }
  });

  test('streams deflated members through bounded decoder and inflate chunks', () => {
    const alphabet = [
      'a',
      'b',
      'c',
      'd',
      'e',
      'f',
      'g',
      'h',
      'i',
      'j',
      'k',
      'l',
      'm',
      'n',
      'o',
      'p',
      'q',
      'r',
      's',
      't',
      'u',
      'v',
      'w',
      'x',
      'y',
      'z',
      'A',
      'B',
      'C',
      'D',
      'E',
      'F',
      'G',
      'H',
      'I',
      'J',
      'K',
      'L',
      'M',
      'N',
      'O',
      'P',
      'Q',
      'R',
      'S',
      'T',
      'U',
      '"',
      '\\',
      '\n',
      'é',
      '中',
      '😀',
    ];
    const chars: string[] = [];
    let state = 123456789;
    for (let index = 0; index < 80_000; index += 1) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      chars.push(alphabet[state % alphabet.length] ?? 'a');
    }
    const content = chars.join('');
    const contentByteLength = new TextEncoder().encode(content).byteLength;
    const zip = buildZip({ 'agent/large.md': content });

    const originalSubarray = Uint8Array.prototype.subarray;
    const inputSlices: Array<{ start: number; end: number }> = [];
    const subarraySpy = vi.spyOn(Uint8Array.prototype, 'subarray').mockImplementation(function (
      this: Uint8Array,
      start?: number,
      end?: number
    ) {
      if (this === zip) {
        inputSlices.push({ start: start ?? 0, end: end ?? zip.byteLength });
      }
      return originalSubarray.call(this, start, end);
    });
    const decodeSpy = vi.spyOn(TextDecoder.prototype, 'decode');
    try {
      const decoded = decodeConfigArchive(zip);
      expect(decoded.entries).toEqual([{ path: 'agent/large.md', content }]);
      const payloadSlice = inputSlices.reduce((longest, slice) =>
        slice.end - slice.start > longest.end - longest.start ? slice : longest
      );
      const payloadLength = payloadSlice.end - payloadSlice.start;
      expect(payloadLength).toBeGreaterThan(16 * 1024);
      const inflateSlices = inputSlices.filter(
        slice =>
          slice.start >= payloadSlice.start &&
          slice.end <= payloadSlice.end &&
          !(slice.start === payloadSlice.start && slice.end === payloadSlice.end)
      );
      const expectedChunkCount = Math.ceil(payloadLength / (16 * 1024));
      expect(expectedChunkCount).toBeGreaterThan(1);
      expect(inflateSlices).toEqual(
        Array.from({ length: expectedChunkCount }, (_, index) => {
          const start = payloadSlice.start + index * 16 * 1024;
          return {
            start,
            end: Math.min(start + 16 * 1024, payloadSlice.end),
          };
        })
      );
      expect(inputSlices.length).toBeLessThan(20);
      const streamCalls = decodeSpy.mock.calls.filter(
        call => (call[1] as { stream?: boolean } | undefined)?.stream === true
      );
      expect(streamCalls.length).toBeGreaterThan(1);
      for (const call of streamCalls) {
        const input = call[0];
        expect(input instanceof Uint8Array).toBe(true);
        expect((input as Uint8Array).byteLength).toBeLessThan(contentByteLength);
      }
    } finally {
      decodeSpy.mockRestore();
      subarraySpy.mockRestore();
    }
  });

  test('rejects an archive over the derived compressed cap', () => {
    expectArchiveError(
      () => decodeConfigArchive(new Uint8Array(MAX_IMPORT_ZIP_BYTES + 1)),
      'archive-too-large'
    );
  });

  test('accepts an archive at the compressed cap and fails as an invalid archive instead', () => {
    expect(isImportArchiveWithinLimit({ byteLength: MAX_IMPORT_ZIP_BYTES })).toBe(true);
    expect(isImportArchiveWithinLimit({ byteLength: MAX_IMPORT_ZIP_BYTES + 1 })).toBe(false);
    expectArchiveError(
      () => decodeConfigArchive(new Uint8Array(MAX_IMPORT_ZIP_BYTES)),
      'invalid-archive'
    );
  });

  test('enforces the encoded request-body budget before decoding', () => {
    expect(isImportEncodedWithinLimit('a'.repeat(MAX_IMPORT_ENCODED_LENGTH))).toBe(true);
    expect(isImportEncodedWithinLimit('a'.repeat(MAX_IMPORT_ENCODED_LENGTH + 1))).toBe(false);
  });

  test('rejects repeated ZIP member paths before building a keyed map', () => {
    const zip = buildStoredZip([
      { path: 'agent/reviewer.md', content: 'First.' },
      { path: 'agent/reviewer.md', content: 'Second.' },
    ]);
    expectArchiveError(() => decodeConfigArchive(zip), 'duplicate-entry');
  });

  test('reports an over-limit entry as an issue naming the entry', () => {
    const oversized = new Uint8Array(MAX_IMPORT_ENTRY_EXPANDED_BYTES + 1);
    const decoded = decodeConfigArchive(
      buildZip({ 'agent/reviewer.md': 'Review.', 'agent/huge.md': oversized })
    );
    expect(decoded.entries.map(entry => entry.path)).toEqual(['agent/reviewer.md']);
    const issue = decoded.issues.find(candidate => candidate.code === 'entry-too-large');
    expect(issue?.severity).toBe('error');
    expect(issue?.path).toBe('agent/huge.md');
    expect(issue?.message).toContain('agent/huge.md');
  });

  test('aborts when the entry count exceeds its limit', () => {
    const files: Record<string, string> = {};
    for (let index = 0; index < MAX_IMPORT_ARCHIVE_ENTRIES + 1; index += 1) {
      files[`agent/agent-${index}.md`] = 'Review.';
    }
    expectArchiveError(() => decodeConfigArchive(buildZip(files)), 'archive-entry-count-exceeded');
  });

  test('aborts on a highly compressible archive that passes the compressed cap but exceeds the aggregate cap', () => {
    const oneMiB = new Uint8Array(MAX_IMPORT_ENTRY_EXPANDED_BYTES);
    const files: Record<string, Uint8Array> = {};
    const entriesNeeded =
      Math.floor(MAX_IMPORT_ARCHIVE_EXPANDED_BYTES / MAX_IMPORT_ENTRY_EXPANDED_BYTES) + 1;
    for (let index = 0; index < entriesNeeded; index += 1) {
      files[`instructions/big-${index}.md`] = oneMiB;
    }
    const zip = buildZip(files);
    expect(zip.byteLength).toBeLessThan(MAX_IMPORT_ZIP_BYTES);
    expectArchiveError(() => decodeConfigArchive(zip), 'archive-expansion-limit-exceeded');
  });

  test('rejects a stored member whose declared sizes are inconsistent', () => {
    const zip = buildStoredZip([
      {
        path: 'agent/reviewer.md',
        content: 'Review.',
        declaredCompressedSize: 6,
        declaredOriginalSize: 7,
      },
    ]);
    expectArchiveError(() => decodeConfigArchive(zip), 'invalid-archive');
  });

  test('reports a consistently oversized stored member from its allocation size', () => {
    const oversized = MAX_IMPORT_ENTRY_EXPANDED_BYTES + 1;
    const zip = buildStoredZip([{ path: 'agent/huge.md', content: new Uint8Array(oversized) }]);
    const decoded = decodeConfigArchive(zip);
    const issue = decoded.issues.find(candidate => candidate.code === 'entry-too-large');
    expect(issue?.severity).toBe('error');
    expect(issue?.path).toBe('agent/huge.md');
  });

  test('rejects overlapping stored Central Directory offsets', () => {
    const zip = buildStoredZip([
      { path: 'agent/a.md', content: 'First' },
      { path: 'agent/b.md', content: 'Third', declaredOffset: 0 },
    ]);
    expectArchiveError(() => decodeConfigArchive(zip), 'invalid-archive');
  });

  test('rejects overlapping deflated Central Directory offsets', () => {
    const zip = buildZip({ 'agent/a.md': 'a'.repeat(1000), 'agent/b.md': 'b'.repeat(1000) });
    const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
    let eocdOffset = zip.byteLength - 22;
    while (eocdOffset >= 0 && view.getUint32(eocdOffset, true) !== 0x06054b50) {
      eocdOffset -= 1;
    }
    const centralOffset = view.getUint32(eocdOffset + 16, true);
    const firstEntryEnd =
      centralOffset +
      46 +
      view.getUint16(centralOffset + 28, true) +
      view.getUint16(centralOffset + 30, true) +
      view.getUint16(centralOffset + 32, true);
    const firstLocalOffset = view.getUint32(centralOffset + 42, true);
    expect(view.getUint16(centralOffset + 10, true)).toBe(8);
    expect(view.getUint16(firstEntryEnd + 10, true)).toBe(8);
    view.setUint32(firstEntryEnd + 42, firstLocalOffset, true);

    expectArchiveError(() => decodeConfigArchive(zip), 'invalid-archive');
  });

  test('counts directory and junk members against the entry limit before filtering', () => {
    const directories = Array.from({ length: MAX_IMPORT_ARCHIVE_ENTRIES + 1 }, (_, index) => ({
      path: `agent-${index}/`,
      content: '',
    }));
    expectArchiveError(
      () => decodeConfigArchive(buildStoredZip(directories)),
      'archive-entry-count-exceeded'
    );

    const junk: Record<string, string> = {};
    for (let index = 0; index < MAX_IMPORT_ARCHIVE_ENTRIES + 1; index += 1) {
      junk[`__MACOSX/junk-${index}.txt`] = 'junk';
    }
    expectArchiveError(() => decodeConfigArchive(buildZip(junk)), 'archive-entry-count-exceeded');
  });

  test('exposes typed archive error codes', () => {
    const code: ImportArchiveErrorCode = 'invalid-archive';
    expect(new ImportArchiveError(code, 'boom').code).toBe('invalid-archive');
  });
});
