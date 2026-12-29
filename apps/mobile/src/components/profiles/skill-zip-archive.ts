/* eslint-disable max-lines -- bounded ZIP mechanics and skill-bundle validation stay in one pure module for the archive contract */
/* eslint-disable no-bitwise -- ZIP header flags and UTF-8 continuation bytes are bitfields */
/* oxlint-disable unicorn/number-literal-case -- oxfmt writes lowercase hex */
/**
 * Bounded skill-bundle ZIP decoding and validation for the mobile Profile
 * Skills screen. Mirrors the web skill archive contract while staying
 * self-contained for React Native: the archive mechanics are bounded here and
 * the skill-file rules reuse `@kilocode/app-shared/agent-profile`.
 */
import {
  MAX_SKILL_COMPANION_FILE_SIZE,
  MAX_SKILL_COMPANION_FILES,
  MAX_SKILL_COMPANION_FILES_TOTAL,
  MAX_SKILL_COMPANION_PATH_LENGTH,
  MAX_SKILL_DESCRIPTION_LENGTH,
  MAX_SKILL_MARKDOWN_LENGTH,
  MAX_SKILL_NAME_LENGTH,
  parseSkillFrontmatter,
  SKILL_NAME_PATTERN,
  skillCompanionFileIssues,
} from '@kilocode/app-shared/agent-profile';
import { Inflate } from 'fflate';

import { foldForSearch } from '@/i18n/fold-for-search';

/** The largest archive a skill import accepts, measured both before and during reading. */
export const MAX_SKILL_ZIP_BYTES = 5 * 1024 * 1024;
/** Total central-directory members allowed in one archive, before junk filtering. */
export const MAX_SKILL_ZIP_ENTRIES = 1000;
/** Expanded size allowed for one archive entry. */
export const MAX_SKILL_ENTRY_EXPANDED_BYTES = 1024 * 1024;
/** Aggregate expanded size allowed for one archive. */
export const MAX_SKILL_ARCHIVE_EXPANDED_BYTES = 32 * 1024 * 1024;

const INFLATE_INPUT_CHUNK_BYTES = 512;
const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;

export type SkillZipErrorCode =
  | 'not-zip'
  | 'too-large'
  | 'invalid-archive'
  | 'empty-archive'
  | 'too-many-entries'
  | 'expansion-limit'
  | 'duplicate-entry'
  | 'invalid-text'
  | 'missing-skill-md'
  | 'duplicate-skill-md'
  | 'empty-skill-md'
  | 'skill-md-too-large'
  | 'description-too-long'
  | 'invalid-companion-file';

export class SkillZipError extends Error {
  readonly code: SkillZipErrorCode;

  constructor(code: SkillZipErrorCode, message: string) {
    super(message);
    this.name = 'SkillZipError';
    this.code = code;
  }
}

function skillZipError(code: SkillZipErrorCode, message: string): SkillZipError {
  return new SkillZipError(code, message);
}

/** The parts of a picked file the extractor reads, so unit tests need no native module. */
type SkillZipReadable = Readonly<{
  open(): {
    readBytes(length: number): Promise<Uint8Array>;
    close(): void;
  };
}>;

type ExtractSkillZipInput = Readonly<{
  name: string;
  size?: number;
  file: SkillZipReadable;
}>;

/** A validated skill bundle, ready for `agentProfiles.createCustomSkill`. */
type ExtractedSkillBundle = Readonly<{
  rawMarkdown: string;
  files?: Record<string, string>;
  frontmatterName?: string;
  frontmatterDescription?: string;
}>;

/**
 * Read the picked zip within the byte budget before decoding. A reported
 * picker size only short-circuits an obvious overflow; the bounded read is the
 * authority, so an under-reported size can never put more than one byte past
 * the cap in memory.
 */
async function readZipBytes(file: SkillZipReadable, size: number | undefined): Promise<Uint8Array> {
  if (size !== undefined && size > MAX_SKILL_ZIP_BYTES) {
    throw skillZipError('too-large', 'Zip file is larger than 5 MB');
  }
  const handle = file.open();
  try {
    const bytes = await handle.readBytes(MAX_SKILL_ZIP_BYTES + 1);
    if (bytes.byteLength > MAX_SKILL_ZIP_BYTES) {
      throw skillZipError('too-large', 'Zip file is larger than 5 MB');
    }
    return bytes;
  } finally {
    handle.close();
  }
}

/**
 * Strict UTF-8 validation by hand: Hermes' TextDecoder does not reliably honor
 * `fatal: true`, so invalid sequences are checked before decoding.
 */
function isValidUtf8(bytes: Uint8Array): boolean {
  let index = 0;
  while (index < bytes.length) {
    const first = bytes[index] ?? 0;
    if (first <= 0x7f) {
      index += 1;
    } else if (first >= 0xc2 && first <= 0xdf) {
      const second = bytes[index + 1];
      if (second === undefined || (second & 0xc0) !== 0x80) {
        return false;
      }
      index += 2;
    } else if (first >= 0xe0 && first <= 0xef) {
      const second = bytes[index + 1];
      const third = bytes[index + 2];
      if (
        second === undefined ||
        third === undefined ||
        (second & 0xc0) !== 0x80 ||
        (third & 0xc0) !== 0x80
      ) {
        return false;
      }
      if (first === 0xe0 && second < 0xa0) {
        return false;
      }
      if (first === 0xed && second >= 0xa0) {
        return false;
      }
      index += 3;
    } else if (first >= 0xf0 && first <= 0xf4) {
      const second = bytes[index + 1];
      const third = bytes[index + 2];
      const fourth = bytes[index + 3];
      if (
        second === undefined ||
        third === undefined ||
        fourth === undefined ||
        (second & 0xc0) !== 0x80 ||
        (third & 0xc0) !== 0x80 ||
        (fourth & 0xc0) !== 0x80
      ) {
        return false;
      }
      if (first === 0xf0 && second < 0x90) {
        return false;
      }
      if (first === 0xf4 && second >= 0x90) {
        return false;
      }
      index += 4;
    } else {
      return false;
    }
  }
  return true;
}

const utf8Decoder = new TextDecoder('utf-8', { fatal: false, ignoreBOM: false });

function decodeUtf8Strict(bytes: Uint8Array, what: string): string {
  if (!isValidUtf8(bytes)) {
    throw skillZipError('invalid-text', `${what} is not valid UTF-8 text`);
  }
  return utf8Decoder.decode(bytes);
}

type NormalizedEntryPath =
  | { kind: 'file'; path: string }
  | { kind: 'directory' }
  | { kind: 'invalid'; reason: string };

function normalizeEntryPath(rawName: string): NormalizedEntryPath {
  const slashed = rawName.replaceAll('\\', '/');
  if (slashed.endsWith('/')) {
    return { kind: 'directory' };
  }
  if (slashed.includes('\0')) {
    return { kind: 'invalid', reason: 'contains a null byte' };
  }

  let path = slashed;
  while (path.startsWith('./')) {
    path = path.slice(2);
  }
  if (path.startsWith('/')) {
    return { kind: 'invalid', reason: 'is absolute' };
  }

  const segments = path.split('/');
  if (segments.some(segment => segment === '' || segment === '.' || segment === '..')) {
    return { kind: 'invalid', reason: 'contains an empty or relative segment' };
  }
  return { kind: 'file', path };
}

const EXCLUDED_DIRECTORY_NAMES = ['node_modules', '.git', '__macosx'] as const;
const EXCLUDED_METADATA_NAMES = ['.ds_store', 'thumbs.db', 'desktop.ini'] as const;

function isJunkPath(path: string): boolean {
  const segments = path.split('/');
  const baseName = segments.at(-1) ?? '';
  const lowerBase = foldForSearch(baseName);
  if (lowerBase.startsWith('._')) {
    return true;
  }
  if (EXCLUDED_METADATA_NAMES.some(name => name === lowerBase)) {
    return true;
  }
  return segments.some(segment =>
    EXCLUDED_DIRECTORY_NAMES.some(name => name === foldForSearch(segment))
  );
}

/** Strip the sole outer wrapper directory, matching the marketplace's `--strip-components=1`. */
function soleTopLevelDirectory(paths: string[]): string | null {
  if (paths.length === 0) {
    return null;
  }
  const topLevelNames = new Set(paths.map(path => path.split('/')[0]));
  if (topLevelNames.size !== 1) {
    return null;
  }
  if (!paths.every(path => path.includes('/'))) {
    return null;
  }
  return [...topLevelNames][0] ?? null;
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

function readCentralDirectory(zipBytes: Uint8Array): CentralDirectory {
  const view = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
  const length = zipBytes.byteLength;
  if (length < 22) {
    throw skillZipError('invalid-archive', 'ZIP archive is truncated');
  }

  const minEocdOffset = Math.max(0, length - 22 - 0xffff);
  let eocdOffset = -1;
  for (let offset = length - 22; offset >= minEocdOffset; offset -= 1) {
    if (
      view.getUint32(offset, true) === EOCD_SIGNATURE &&
      offset + 22 + view.getUint16(offset + 20, true) === length
    ) {
      eocdOffset = offset;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw skillZipError('invalid-archive', 'ZIP end of central directory record is missing');
  }

  const diskNumber = view.getUint16(eocdOffset + 4, true);
  const centralDisk = view.getUint16(eocdOffset + 6, true);
  const entriesOnDisk = view.getUint16(eocdOffset + 8, true);
  const totalEntries = view.getUint16(eocdOffset + 10, true);
  const centralSize = view.getUint32(eocdOffset + 12, true);
  const centralOffset = view.getUint32(eocdOffset + 16, true);

  if (diskNumber !== 0 || centralDisk !== 0 || entriesOnDisk !== totalEntries) {
    throw skillZipError('invalid-archive', 'Multi-disk ZIP archives are not supported');
  }
  if (totalEntries === 0xffff || centralSize === 0xffffffff || centralOffset === 0xffffffff) {
    throw skillZipError('invalid-archive', 'ZIP64 archives are not supported');
  }
  if (totalEntries > MAX_SKILL_ZIP_ENTRIES) {
    throw skillZipError(
      'too-many-entries',
      `Archive contains more than ${MAX_SKILL_ZIP_ENTRIES} entries`
    );
  }
  if (centralOffset > eocdOffset || centralSize > eocdOffset - centralOffset) {
    throw skillZipError('invalid-archive', 'ZIP central directory is out of bounds');
  }

  const centralEnd = centralOffset + centralSize;
  const entries: CentralDirectoryEntry[] = [];
  let cursor = centralOffset;
  for (let index = 0; index < totalEntries; index += 1) {
    if (cursor + 46 > centralEnd) {
      throw skillZipError('invalid-archive', 'ZIP central directory entry is truncated');
    }
    if (view.getUint32(cursor, true) !== CENTRAL_SIGNATURE) {
      throw skillZipError('invalid-archive', 'ZIP central directory entry is invalid');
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
      throw skillZipError('invalid-archive', 'ZIP64 entries are not supported');
    }

    const next = cursor + 46 + nameLength + extraLength + commentLength;
    if (next > centralEnd) {
      throw skillZipError('invalid-archive', 'ZIP central directory entry is truncated');
    }
    const nameBytes = zipBytes.subarray(cursor + 46, cursor + 46 + nameLength);
    const rawName = decodeUtf8Strict(nameBytes, 'Archive entry name');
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
  if (cursor !== centralEnd) {
    throw skillZipError('invalid-archive', 'ZIP central directory size does not match');
  }
  return { entries, offset: centralOffset };
}

function validateCentralDirectoryEntries(zipBytes: Uint8Array, central: CentralDirectory): void {
  const view = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
  for (const entry of central.entries) {
    if ((entry.flags & 0x0001) !== 0) {
      throw skillZipError('invalid-archive', 'Encrypted ZIP entries are not supported');
    }
    if (entry.compression !== 0 && entry.compression !== 8) {
      throw skillZipError(
        'invalid-archive',
        `Unsupported ZIP compression method ${entry.compression}`
      );
    }

    const localOffset = entry.localHeaderOffset;
    if (localOffset + 30 > central.offset) {
      throw skillZipError('invalid-archive', 'ZIP local file header is out of bounds');
    }
    if (view.getUint32(localOffset, true) !== LOCAL_SIGNATURE) {
      throw skillZipError('invalid-archive', 'ZIP local file header signature is invalid');
    }
    if ((view.getUint16(localOffset + 6, true) & 0x0001) !== 0) {
      throw skillZipError('invalid-archive', 'Encrypted ZIP entries are not supported');
    }
    if (view.getUint16(localOffset + 8, true) !== entry.compression) {
      throw skillZipError('invalid-archive', 'ZIP local file header compression does not match');
    }

    const localNameLength = view.getUint16(localOffset + 26, true);
    const localExtraLength = view.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const dataEnd = dataStart + entry.compressedSize;
    if (dataStart > central.offset || dataEnd > central.offset) {
      throw skillZipError('invalid-archive', 'ZIP entry payload is out of bounds');
    }
    entry.dataStart = dataStart;
    entry.dataEnd = dataEnd;
  }

  const ranges = central.entries
    .map(entry => ({ start: entry.localHeaderOffset, end: entry.dataEnd }))
    .sort((left, right) => left.start - right.start);
  let previousEnd = -1;
  for (const range of ranges) {
    if (range.start < previousEnd) {
      throw skillZipError('invalid-archive', 'ZIP entries overlap');
    }
    if (range.end > previousEnd) {
      previousEnd = range.end;
    }
  }
}

function inflateEntry(
  zipBytes: Uint8Array,
  item: { path: string; entry: CentralDirectoryEntry },
  actualExpandedTotal: number
): Uint8Array {
  const { path, entry } = item;
  const remainingArchiveBytes = MAX_SKILL_ARCHIVE_EXPANDED_BYTES - actualExpandedTotal;
  const maxOutputBytes = Math.min(
    entry.originalSize,
    MAX_SKILL_ENTRY_EXPANDED_BYTES,
    remainingArchiveBytes
  );
  if (entry.originalSize > MAX_SKILL_ENTRY_EXPANDED_BYTES || remainingArchiveBytes <= 0) {
    throw skillZipError('expansion-limit', 'Archive expands beyond the skill import limits');
  }
  const output = new Uint8Array(entry.originalSize);
  let outputLength = 0;

  const inflate = new Inflate({}, chunk => {
    if (chunk.length === 0) {
      return;
    }
    const nextLength = outputLength + chunk.length;
    if (nextLength > maxOutputBytes) {
      if (nextLength > remainingArchiveBytes) {
        throw skillZipError('expansion-limit', 'Archive expands beyond the skill import limits');
      }
      throw skillZipError('invalid-archive', `${path} expands beyond its declared size`);
    }
    output.set(chunk, outputLength);
    outputLength = nextLength;
  });

  try {
    let cursor = entry.dataStart;
    do {
      const end = Math.min(cursor + INFLATE_INPUT_CHUNK_BYTES, entry.dataEnd);
      inflate.push(zipBytes.subarray(cursor, end), end === entry.dataEnd);
      cursor = end;
    } while (cursor < entry.dataEnd);
  } catch (error) {
    if (error instanceof SkillZipError) {
      throw error;
    }
    throw skillZipError('invalid-archive', 'Failed to decompress a ZIP entry');
  }

  if (outputLength !== entry.originalSize) {
    throw skillZipError('invalid-archive', `${path} does not match its declared size`);
  }
  return output;
}

type DecodedArchiveEntry = { path: string; content: string };

function decodeSkillBundleEntries(zipBytes: Uint8Array): DecodedArchiveEntry[] {
  if (zipBytes.byteLength > MAX_SKILL_ZIP_BYTES) {
    throw skillZipError('too-large', 'Zip file is larger than 5 MB');
  }

  const central = readCentralDirectory(zipBytes);
  validateCentralDirectoryEntries(zipBytes, central);

  const seenPaths = new Set<string>();
  const inventory: { path: string; entry: CentralDirectoryEntry }[] = [];
  let expandedTotal = 0;

  for (const entry of central.entries) {
    const normalized = normalizeEntryPath(entry.rawName);
    if (normalized.kind === 'invalid') {
      throw skillZipError('invalid-archive', `Archive entry path ${normalized.reason}`);
    }
    if (normalized.kind === 'file' && !isJunkPath(normalized.path)) {
      const path = normalized.path;
      if (seenPaths.has(path)) {
        throw skillZipError('duplicate-entry', `Archive contains more than one entry for ${path}`);
      }
      seenPaths.add(path);

      if (entry.compression === 0 && entry.compressedSize !== entry.originalSize) {
        throw skillZipError('invalid-archive', `${path} declares inconsistent stored sizes`);
      }
      const allocationBytes = entry.compression === 0 ? entry.compressedSize : entry.originalSize;

      if (allocationBytes > MAX_SKILL_ENTRY_EXPANDED_BYTES) {
        throw skillZipError(
          'expansion-limit',
          `${path} expands beyond the per-entry expansion limit`
        );
      }

      expandedTotal += allocationBytes;
      if (expandedTotal > MAX_SKILL_ARCHIVE_EXPANDED_BYTES) {
        throw skillZipError('expansion-limit', 'Archive expands beyond the skill import limits');
      }

      inventory.push({ path, entry });
    }
  }

  const decoded: DecodedArchiveEntry[] = [];
  let actualExpandedTotal = 0;
  for (const item of inventory) {
    const bytes =
      item.entry.compression === 0
        ? zipBytes.slice(item.entry.dataStart, item.entry.dataEnd)
        : inflateEntry(zipBytes, item, actualExpandedTotal);
    actualExpandedTotal += bytes.byteLength;
    decoded.push({ path: item.path, content: decodeUtf8Strict(bytes, item.path) });
  }

  const root = soleTopLevelDirectory(decoded.map(entry => entry.path));
  if (root === null) {
    return decoded;
  }
  return decoded.map(entry => ({
    path: entry.path.startsWith(`${root}/`) ? entry.path.slice(root.length + 1) : entry.path,
    content: entry.content,
  }));
}

/**
 * Decode an already-read skill zip. Every archive issue is fatal so a bundle
 * never imports with missing or dropped companion files.
 */
export function extractSkillZipBytes(zipBytes: Uint8Array): ExtractedSkillBundle {
  const entries = decodeSkillBundleEntries(zipBytes);
  if (entries.length === 0) {
    throw skillZipError('empty-archive', 'The .zip file has no skill files');
  }

  let skillMd: string | null = null;
  const companionEntries: [string, string][] = [];

  for (const entry of entries) {
    if (foldForSearch(entry.path) === 'skill.md') {
      if (skillMd !== null) {
        throw skillZipError('duplicate-skill-md', 'The .zip must contain only one SKILL.md');
      }
      if (entry.content.length > MAX_SKILL_MARKDOWN_LENGTH) {
        throw skillZipError('skill-md-too-large', 'SKILL.md is larger than 100 KB');
      }
      if (entry.content.trim().length === 0) {
        throw skillZipError('empty-skill-md', 'SKILL.md is empty');
      }
      skillMd = entry.content;
    } else {
      companionEntries.push([entry.path, entry.content]);
    }
  }

  if (skillMd === null) {
    throw skillZipError('missing-skill-md', 'The .zip must contain SKILL.md at its root');
  }

  // Object.fromEntries defines own properties, so a path named `__proto__`
  // survives instead of hitting the prototype setter and escaping validation.
  const files: Record<string, string> = Object.fromEntries(companionEntries);
  if (companionEntries.length > 0) {
    skillCompanionFileIssues(
      files,
      {
        maxFiles: MAX_SKILL_COMPANION_FILES,
        maxFileSize: MAX_SKILL_COMPANION_FILE_SIZE,
        maxTotalSize: MAX_SKILL_COMPANION_FILES_TOTAL,
        pathLength: {
          max: MAX_SKILL_COMPANION_PATH_LENGTH,
          tooLong: path => `Rejected file path "${path}"`,
        },
        tooManyFiles: `Skill may have at most ${MAX_SKILL_COMPANION_FILES} companion files`,
        pathInvalidCharacters: path => `File "${path}" contains disallowed characters`,
        pathRejected: path => `Rejected file path "${path}"`,
        manifestInFiles: 'SKILL.md must be supplied as rawMarkdown, not in files',
        duplicatePath: path => `Skill file path duplicates another companion file: ${path}`,
        fileTooLarge: path =>
          `File "${path}" is larger than ${MAX_SKILL_COMPANION_FILE_SIZE} bytes`,
        totalTooLarge: total =>
          `Companion files total ${total} bytes, over ${MAX_SKILL_COMPANION_FILES_TOTAL}`,
      },
      message => {
        throw skillZipError('invalid-companion-file', message);
      }
    );
  }

  const frontmatter = parseSkillFrontmatter(skillMd);
  const description = frontmatter.description ?? undefined;
  if (description !== undefined && description.length > MAX_SKILL_DESCRIPTION_LENGTH) {
    throw skillZipError('description-too-long', 'The skill description is too long');
  }

  return {
    rawMarkdown: skillMd,
    ...(companionEntries.length === 0 ? {} : { files }),
    ...(frontmatter.name === null ? {} : { frontmatterName: frontmatter.name }),
    ...(description === undefined ? {} : { frontmatterDescription: description }),
  };
}

/**
 * Validate the picked filename and size, read at most `MAX_SKILL_ZIP_BYTES + 1`
 * bytes, and decode the skill bundle.
 */
export async function extractSkillZip(input: ExtractSkillZipInput): Promise<ExtractedSkillBundle> {
  if (!foldForSearch(input.name).endsWith('.zip')) {
    throw skillZipError('not-zip', 'Expected a .zip file');
  }
  const bytes = await readZipBytes(input.file, input.size);
  return extractSkillZipBytes(bytes);
}

function slugifySkillSource(value: string): string {
  const folded = foldForSearch(value)
    .replaceAll(/[^a-z0-9-]+/g, '-')
    .replaceAll(/^-+|-+$/g, '')
    .replaceAll(/-{2,}/g, '-')
    .slice(0, MAX_SKILL_NAME_LENGTH)
    .replaceAll(/-+$/g, '');
  return SKILL_NAME_PATTERN.test(folded) ? folded : '';
}

/** Derive a valid skill slug from frontmatter name, or the zip filename stem, or `skill`. */
export function skillBaseName(frontmatterName: string | undefined, zipFileName: string): string {
  const fromFrontmatter = slugifySkillSource(frontmatterName ?? '');
  if (fromFrontmatter !== '') {
    return fromFrontmatter;
  }
  const fromFileName = slugifySkillSource(zipFileName.replace(/\.zip$/i, ''));
  return fromFileName === '' ? 'skill' : fromFileName;
}

/**
 * Make the slug unique against the profile's existing skill names with a
 * numeric suffix, keeping every candidate inside the server name bound.
 */
export function uniqueSkillName(base: string, taken: ReadonlySet<string>): string {
  if (!taken.has(base)) {
    return base;
  }
  for (let suffixNumber = 2; suffixNumber < 10_000; suffixNumber += 1) {
    const suffix = `-${suffixNumber}`;
    const prefix = base
      .slice(0, Math.max(0, MAX_SKILL_NAME_LENGTH - suffix.length))
      .replaceAll(/-+$/g, '');
    const candidate = `${prefix}${suffix}`;
    if (prefix.length > 0 && !taken.has(candidate)) {
      return candidate;
    }
  }
  return base;
}
