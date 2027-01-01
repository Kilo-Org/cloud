import { Inflate } from 'fflate';
import {
  isExcludedArchiveDirectoryName,
  isExcludedArchiveMetadataName,
} from './archive-exclusions';
import { CONFIG_FILE_NAMES } from './config-file';
import { IMPORT_CATEGORY_DIRECTORY_NAMES } from './directory-names';
import {
  MAX_IMPORT_ARCHIVE_ENTRIES,
  MAX_IMPORT_ARCHIVE_EXPANDED_BYTES,
  MAX_IMPORT_ENTRY_EXPANDED_BYTES,
  MAX_IMPORT_ZIP_BYTES,
} from './limits';
import type { ImportIssue } from './types';

/** One decoded archive entry: path relative to the config root, plus text content. */
export type ArchiveEntry = {
  path: string;
  content: string;
};

export type DecodedConfigArchive = {
  entries: ArchiveEntry[];
  issues: ImportIssue[];
};

export type ImportArchiveErrorCode =
  | 'invalid-archive'
  | 'archive-too-large'
  | 'archive-entry-count-exceeded'
  | 'archive-expansion-limit-exceeded'
  | 'duplicate-entry';

export class ImportArchiveError extends Error {
  readonly code: ImportArchiveErrorCode;

  constructor(code: ImportArchiveErrorCode, message: string) {
    super(message);
    this.name = 'ImportArchiveError';
    this.code = code;
  }
}

function archiveIssue(
  severity: ImportIssue['severity'],
  code: ImportIssue['code'],
  path: string | null,
  message: string
): ImportIssue {
  return { severity, code, category: 'archive', path, field: null, message };
}

type NormalizedEntryPath =
  | { kind: 'file'; path: string }
  | { kind: 'directory' }
  | { kind: 'invalid'; reason: string };

function normalizeEntryPath(rawName: string): NormalizedEntryPath {
  const slashed = rawName.replaceAll('\\', '/');
  if (slashed.endsWith('/')) return { kind: 'directory' };
  if (slashed.includes('\0')) return { kind: 'invalid', reason: 'contains a null byte' };

  let path = slashed;
  while (path.startsWith('./')) path = path.slice(2);
  if (path.startsWith('/')) return { kind: 'invalid', reason: 'is absolute' };

  const segments = path.split('/');
  if (segments.some(segment => segment === '' || segment === '.' || segment === '..')) {
    return { kind: 'invalid', reason: 'contains an empty or relative segment' };
  }

  return { kind: 'file', path };
}

function isJunkPath(path: string): boolean {
  const segments = path.split('/');
  const baseName = segments[segments.length - 1] ?? '';
  if (isExcludedArchiveMetadataName(baseName)) return true;
  return segments.some(segment => isExcludedArchiveDirectoryName(segment));
}

/**
 * The sole top-level directory of `paths`, and only when every path is nested
 * inside it.
 */
function soleTopLevelDirectory(paths: string[]): string | null {
  if (paths.length === 0) return null;
  const topLevelNames = new Set(paths.map(path => path.split('/')[0]));
  if (topLevelNames.size !== 1) return null;
  if (!paths.every(path => path.includes('/'))) return null;
  return [...topLevelNames][0];
}

/**
 * Strip a single outer wrapper directory. A sole top-level directory is only
 * stripped when it is not a known config directory name, not a config file
 * name, and contains at least one nested entry — so an archive rooted at
 * `agent/` or `skills/` (an unwrapped single category) keeps its path.
 */
export function resolveConfigRoot(paths: string[]): string | null {
  const top = soleTopLevelDirectory(paths);
  if (top === null) return null;

  const lower = top.toLowerCase();
  if (IMPORT_CATEGORY_DIRECTORY_NAMES.has(lower) || CONFIG_FILE_NAMES.has(lower)) return null;
  return top;
}

/**
 * Strip the sole outer wrapper of a skill bundle. Any single top-level
 * directory is stripped, matching the skill marketplace's
 * `tar --strip-components=1` contract, so a bundle zipped as `my-skill/SKILL.md`
 * or `commands/SKILL.md` is read from its root. An archive already rooted at
 * `SKILL.md` keeps its paths, and mixed roots are left alone.
 */
export function resolveSkillBundleRoot(paths: string[]): string | null {
  return soleTopLevelDirectory(paths);
}

type CentralDirectoryEntry = {
  rawName: string;
  flags: number;
  compression: number;
  compressedSize: number;
  originalSize: number;
  localHeaderOffset: number;
  dataStart: number;
  dataEnd: number;
};

type CentralDirectory = {
  entries: CentralDirectoryEntry[];
  offset: number;
};

const nameDecoder = new TextDecoder('utf-8', { fatal: false, ignoreBOM: false });
const INFLATE_INPUT_CHUNK_BYTES = 8192;

function invalidArchive(message: string): ImportArchiveError {
  return new ImportArchiveError('invalid-archive', message);
}

function readCentralDirectory(zipBytes: Uint8Array): CentralDirectory {
  const view = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
  const length = zipBytes.byteLength;
  if (length < 22) throw invalidArchive('ZIP archive is truncated');

  const minEocdOffset = Math.max(0, length - 22 - 0xffff);
  let eocdOffset = -1;
  for (let offset = length - 22; offset >= minEocdOffset; offset -= 1) {
    if (view.getUint32(offset, true) !== 0x06054b50) continue;
    if (offset + 22 + view.getUint16(offset + 20, true) === length) {
      eocdOffset = offset;
      break;
    }
  }
  if (eocdOffset < 0) throw invalidArchive('ZIP end of central directory record is missing');

  const diskNumber = view.getUint16(eocdOffset + 4, true);
  const centralDisk = view.getUint16(eocdOffset + 6, true);
  const entriesOnDisk = view.getUint16(eocdOffset + 8, true);
  const totalEntries = view.getUint16(eocdOffset + 10, true);
  const centralSize = view.getUint32(eocdOffset + 12, true);
  const centralOffset = view.getUint32(eocdOffset + 16, true);

  if (diskNumber !== 0 || centralDisk !== 0 || entriesOnDisk !== totalEntries) {
    throw invalidArchive('Multi-disk ZIP archives are not supported');
  }
  if (totalEntries === 0xffff || centralSize === 0xffffffff || centralOffset === 0xffffffff) {
    throw invalidArchive('ZIP64 archives are not supported');
  }
  if (totalEntries > MAX_IMPORT_ARCHIVE_ENTRIES) {
    throw new ImportArchiveError(
      'archive-entry-count-exceeded',
      `Archive contains more than ${MAX_IMPORT_ARCHIVE_ENTRIES} entries`
    );
  }
  if (centralOffset > eocdOffset || centralSize > eocdOffset - centralOffset) {
    throw invalidArchive('ZIP central directory is out of bounds');
  }

  const centralEnd = centralOffset + centralSize;
  const entries: CentralDirectoryEntry[] = [];
  let cursor = centralOffset;
  for (let index = 0; index < totalEntries; index += 1) {
    if (cursor + 46 > centralEnd) {
      throw invalidArchive('ZIP central directory entry is truncated');
    }
    if (view.getUint32(cursor, true) !== 0x02014b50) {
      throw invalidArchive('ZIP central directory entry is invalid');
    }

    const flags = view.getUint16(cursor + 8, true);
    const compression = view.getUint16(cursor + 10, true);
    const compressedSize = view.getUint32(cursor + 20, true);
    const originalSize = view.getUint32(cursor + 24, true);
    const nameLength = view.getUint16(cursor + 28, true);
    const extraLength = view.getUint16(cursor + 30, true);
    const commentLength = view.getUint16(cursor + 32, true);
    const localHeaderOffset = view.getUint32(cursor + 42, true);
    if (
      compressedSize === 0xffffffff ||
      originalSize === 0xffffffff ||
      localHeaderOffset === 0xffffffff
    ) {
      throw invalidArchive('ZIP64 entries are not supported');
    }

    const next = cursor + 46 + nameLength + extraLength + commentLength;
    if (next > centralEnd) throw invalidArchive('ZIP central directory entry is truncated');
    const rawName = nameDecoder.decode(zipBytes.subarray(cursor + 46, cursor + 46 + nameLength));
    entries.push({
      rawName,
      flags,
      compression,
      compressedSize,
      originalSize,
      localHeaderOffset,
      dataStart: 0,
      dataEnd: 0,
    });
    cursor = next;
  }
  if (cursor !== centralEnd) throw invalidArchive('ZIP central directory size does not match');

  return { entries, offset: centralOffset };
}

function validateCentralDirectoryEntries(zipBytes: Uint8Array, central: CentralDirectory): void {
  const view = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
  for (const entry of central.entries) {
    if ((entry.flags & 0x0001) !== 0) {
      throw invalidArchive('Encrypted ZIP entries are not supported');
    }
    if (entry.compression !== 0 && entry.compression !== 8) {
      throw invalidArchive(`Unsupported ZIP compression method ${entry.compression}`);
    }

    const localOffset = entry.localHeaderOffset;
    if (localOffset + 30 > central.offset) {
      throw invalidArchive('ZIP local file header is out of bounds');
    }
    if (view.getUint32(localOffset, true) !== 0x04034b50) {
      throw invalidArchive('ZIP local file header signature is invalid');
    }
    if ((view.getUint16(localOffset + 6, true) & 0x0001) !== 0) {
      throw invalidArchive('Encrypted ZIP entries are not supported');
    }
    if (view.getUint16(localOffset + 8, true) !== entry.compression) {
      throw invalidArchive('ZIP local file header compression does not match');
    }

    const localNameLength = view.getUint16(localOffset + 26, true);
    const localExtraLength = view.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const dataEnd = dataStart + entry.compressedSize;
    if (dataStart > central.offset || dataEnd > central.offset) {
      throw invalidArchive('ZIP entry payload is out of bounds');
    }
    entry.dataStart = dataStart;
    entry.dataEnd = dataEnd;
  }

  const ranges = central.entries
    .map(entry => ({ start: entry.localHeaderOffset, end: entry.dataEnd }))
    .sort((left, right) => left.start - right.start);
  let previousEnd = -1;
  for (const range of ranges) {
    if (range.start < previousEnd) throw invalidArchive('ZIP entries overlap');
    if (range.end > previousEnd) previousEnd = range.end;
  }
}

type DecodedEntryText = {
  byteLength: number;
  /** Decoded text, or `null` when the entry is not valid UTF-8. */
  content: string | null;
};

function decodeStoredEntry(zipBytes: Uint8Array, entry: CentralDirectoryEntry): DecodedEntryText {
  const bytes = zipBytes.subarray(entry.dataStart, entry.dataEnd);
  try {
    const content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes);
    return { byteLength: bytes.byteLength, content };
  } catch {
    return { byteLength: bytes.byteLength, content: null };
  }
}

function inflateEntry(
  zipBytes: Uint8Array,
  path: string,
  entry: CentralDirectoryEntry,
  actualExpandedTotal: number
): DecodedEntryText {
  const maxOutputBytes = Math.min(
    entry.originalSize,
    MAX_IMPORT_ENTRY_EXPANDED_BYTES,
    MAX_IMPORT_ARCHIVE_EXPANDED_BYTES - actualExpandedTotal
  );
  let outputLength = 0;
  let decoderFailed = false;
  const chunks: string[] = [];
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });

  const inflate = new Inflate({}, chunk => {
    if (chunk.length === 0) return;
    const nextLength = outputLength + chunk.length;
    if (nextLength > maxOutputBytes) {
      throw invalidArchive(`${path} expands beyond its declared size`);
    }
    outputLength = nextLength;
    if (decoderFailed) return;
    try {
      chunks.push(decoder.decode(chunk, { stream: true }));
    } catch {
      decoderFailed = true;
      chunks.length = 0;
    }
  });

  try {
    let cursor = entry.dataStart;
    do {
      const end = Math.min(cursor + INFLATE_INPUT_CHUNK_BYTES, entry.dataEnd);
      inflate.push(zipBytes.subarray(cursor, end), end === entry.dataEnd);
      cursor = end;
    } while (cursor < entry.dataEnd);
  } catch (error) {
    if (error instanceof ImportArchiveError) throw error;
    throw invalidArchive('Failed to decompress a ZIP entry');
  }

  if (outputLength !== entry.originalSize) {
    throw invalidArchive(`${path} does not match its declared size`);
  }
  if (decoderFailed) {
    return { byteLength: outputLength, content: null };
  }
  try {
    chunks.push(decoder.decode());
    return { byteLength: outputLength, content: chunks.join('') };
  } catch {
    return { byteLength: outputLength, content: null };
  }
}

function decodeArchive(
  zipBytes: Uint8Array,
  resolveRoot: (paths: string[]) => string | null
): DecodedConfigArchive {
  if (zipBytes.byteLength > MAX_IMPORT_ZIP_BYTES) {
    throw new ImportArchiveError(
      'archive-too-large',
      `Archive exceeds ${MAX_IMPORT_ZIP_BYTES} bytes`
    );
  }

  const central = readCentralDirectory(zipBytes);
  validateCentralDirectoryEntries(zipBytes, central);

  const issues: ImportIssue[] = [];
  const seenPaths = new Set<string>();
  const inventory: Array<{ path: string; entry: CentralDirectoryEntry }> = [];
  let expandedTotal = 0;

  for (const entry of central.entries) {
    const normalized = normalizeEntryPath(entry.rawName);
    if (normalized.kind === 'directory') continue;
    if (normalized.kind === 'invalid') {
      issues.push(
        archiveIssue(
          'warning',
          'invalid-entry-path',
          entry.rawName,
          `Skipped ${entry.rawName}: ${normalized.reason}`
        )
      );
      continue;
    }

    const path = normalized.path;
    if (isJunkPath(path)) continue;

    // Detect duplicates from the ordered entry inventory before decoding.
    if (seenPaths.has(path)) {
      throw new ImportArchiveError(
        'duplicate-entry',
        `Archive contains more than one entry for ${path}`
      );
    }
    seenPaths.add(path);

    // Stored members are copied using their compressed size, so a member whose
    // declared sizes differ would allocate more than originalSize.
    if (entry.compression === 0 && entry.compressedSize !== entry.originalSize) {
      throw invalidArchive(`${path} declares inconsistent stored sizes`);
    }
    const allocationBytes = entry.compression === 0 ? entry.compressedSize : entry.originalSize;

    if (allocationBytes > MAX_IMPORT_ENTRY_EXPANDED_BYTES) {
      issues.push(
        archiveIssue(
          'error',
          'entry-too-large',
          path,
          `${path} expands to ${allocationBytes} bytes, over the per-entry expansion limit`
        )
      );
      continue;
    }

    expandedTotal += allocationBytes;
    if (expandedTotal > MAX_IMPORT_ARCHIVE_EXPANDED_BYTES) {
      throw new ImportArchiveError(
        'archive-expansion-limit-exceeded',
        `Archive expands beyond ${MAX_IMPORT_ARCHIVE_EXPANDED_BYTES} bytes`
      );
    }

    inventory.push({ path, entry });
  }

  const decoded: ArchiveEntry[] = [];
  let actualExpandedTotal = 0;
  for (const item of inventory) {
    const result =
      item.entry.compression === 0
        ? decodeStoredEntry(zipBytes, item.entry)
        : inflateEntry(zipBytes, item.path, item.entry, actualExpandedTotal);
    actualExpandedTotal += result.byteLength;
    if (result.content === null) {
      issues.push(
        archiveIssue(
          'warning',
          'unreadable-entry',
          item.path,
          `${item.path} is not valid UTF-8 text`
        )
      );
    } else {
      decoded.push({ path: item.path, content: result.content });
    }
  }

  const root = resolveRoot(decoded.map(entry => entry.path));
  if (!root) return { entries: decoded, issues };

  // Issue paths use the same root as entry paths, so callers can match them.
  const unwrap = (path: string) =>
    path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path;
  return {
    entries: decoded.map(entry => ({ path: unwrap(entry.path), content: entry.content })),
    issues: issues.map(issue => (issue.path ? { ...issue, path: unwrap(issue.path) } : issue)),
  };
}

/** Decode a config directory archive, keeping an unwrapped single-category root. */
export function decodeConfigArchive(zipBytes: Uint8Array): DecodedConfigArchive {
  return decodeArchive(zipBytes, resolveConfigRoot);
}

/** Decode a skill bundle archive, stripping its sole outer wrapper directory. */
export function decodeSkillBundleArchive(zipBytes: Uint8Array): DecodedConfigArchive {
  return decodeArchive(zipBytes, resolveSkillBundleRoot);
}
