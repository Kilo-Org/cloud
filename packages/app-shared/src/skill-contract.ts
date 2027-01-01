export const MAX_SKILL_MARKDOWN_LENGTH = 100_000;
export const MAX_SKILL_DESCRIPTION_LENGTH = 2000;
/** Companion-file limits for multi-file skills (SKILL.md itself is stored in raw_markdown). */
export const MAX_SKILL_COMPANION_FILES = 40;
export const MAX_SKILL_COMPANION_FILE_SIZE = 100_000;
export const MAX_SKILL_COMPANION_FILES_TOTAL = 500_000;
export const MAX_SKILL_COMPANION_PATH_LENGTH = 200;

export type FrontmatterDelimiter = '---' | '+++';

export type FrontmatterBlock =
  | { status: 'none' }
  | { status: 'unterminated'; delimiter: FrontmatterDelimiter }
  | { status: 'ok'; delimiter: FrontmatterDelimiter; block: string; body: string };

/** A closed frontmatter header, located without slicing the markdown body. */
export type FrontmatterHeader = {
  delimiter: FrontmatterDelimiter;
  /** Exact header text from the opening through the closing delimiter line. */
  key: string;
  block: string;
  blockStart: number;
  blockEnd: number;
};

type FrontmatterScan =
  | { status: 'none' }
  | { status: 'unterminated'; delimiter: FrontmatterDelimiter }
  | {
      status: 'ok';
      delimiter: FrontmatterDelimiter;
      firstLineEnd: number;
      lineStart: number;
      lineEnd: number;
      end: number;
    };

/** The delimiter a line carries, ignoring one trailing `\r` and trailing blanks. */
function delimiterOf(line: string): FrontmatterDelimiter | null {
  const end = line.endsWith('\r') ? line.length - 1 : line.length;
  if (end < 3) return null;
  const prefix = line.slice(0, 3);
  if (prefix !== '---' && prefix !== '+++') return null;
  for (let i = 3; i < end; i++) {
    const char = line.charCodeAt(i);
    if (char !== 0x20 && char !== 0x09) return null;
  }
  return prefix;
}

function scanFrontmatter(markdown: string): FrontmatterScan {
  const firstLineEnd = markdown.indexOf('\n');
  if (firstLineEnd === -1) return { status: 'none' };

  const delimiter = delimiterOf(markdown.slice(0, firstLineEnd));
  if (delimiter === null) return { status: 'none' };

  let lineStart = firstLineEnd + 1;
  while (lineStart <= markdown.length) {
    const lineEnd = markdown.indexOf('\n', lineStart);
    const end = lineEnd === -1 ? markdown.length : lineEnd;
    if (delimiterOf(markdown.slice(lineStart, end)) === delimiter) {
      return { status: 'ok', delimiter, firstLineEnd, lineStart, lineEnd, end };
    }
    if (lineEnd === -1) break;
    lineStart = lineEnd + 1;
  }

  return { status: 'unterminated', delimiter };
}

/**
 * Locate only a closed frontmatter header, stopping at its closing delimiter.
 * This never slices or scans the markdown body that follows the header.
 */
export function locateFrontmatterHeader(markdown: string): FrontmatterHeader | null {
  const scan = scanFrontmatter(markdown);
  if (scan.status !== 'ok') return null;
  const blockStart = scan.firstLineEnd + 1;
  const blockEnd = scan.lineStart - 1;
  return {
    delimiter: scan.delimiter,
    key: markdown.slice(0, scan.end),
    block: markdown.slice(blockStart, blockEnd),
    blockStart,
    blockEnd,
  };
}

/**
 * Locate the frontmatter block of a markdown document. The closing line must
 * carry the same delimiter as the opening line.
 */
export function locateFrontmatterBlock(markdown: string): FrontmatterBlock {
  const scan = scanFrontmatter(markdown);
  if (scan.status !== 'ok') return scan;
  return {
    status: 'ok',
    delimiter: scan.delimiter,
    block: markdown.slice(scan.firstLineEnd + 1, scan.lineStart - 1),
    body: scan.lineEnd === -1 ? '' : markdown.slice(scan.lineEnd + 1),
  };
}

function getFrontmatterValue(frontmatter: string, key: string): string | null {
  for (const rawLine of frontmatter.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (!line.startsWith(key)) {
      continue;
    }

    let index = key.length;
    while (line[index] === ' ' || line[index] === '\t') {
      index += 1;
    }
    if (line[index] !== ':') {
      continue;
    }

    index += 1;
    const valueStart = index;
    while (line[index] === ' ' || line[index] === '\t') {
      index += 1;
    }
    if (index >= line.length) {
      if (valueStart < line.length) {
        return '';
      }
      continue;
    }

    return line.slice(index);
  }

  return null;
}

function stripFrontmatterQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/** Parse `name` and `description` out of one frontmatter block. */
export function parseSkillFrontmatterBlock(frontmatter: string): {
  name: string | null;
  description: string | null;
} {
  const name = getFrontmatterValue(frontmatter, 'name');
  const description = getFrontmatterValue(frontmatter, 'description');
  return {
    name: name === null ? null : stripFrontmatterQuotes(name),
    description: description === null ? null : stripFrontmatterQuotes(description),
  };
}

/**
 * Extract YAML frontmatter `name` and `description` from SKILL.md.
 * Supports both --- and +++ delimiters.
 */
export function parseSkillFrontmatter(rawMarkdown: string): {
  name: string | null;
  description: string | null;
} {
  const header = locateFrontmatterHeader(rawMarkdown);
  if (header === null) {
    return { name: null, description: null };
  }
  return parseSkillFrontmatterBlock(header.block);
}

/** Limits and wording for one caller's companion-file rules. */
export type SkillCompanionFileSpec = {
  maxFiles: number;
  maxFileSize: number;
  maxTotalSize: number;
  /** Key-length rule. Omit where the schema enforces key length itself. */
  pathLength?: { max: number; tooLong: (path: string) => string };
  tooManyFiles: string;
  pathInvalidCharacters: (path: string) => string;
  pathRejected: (path: string) => string;
  manifestInFiles: string;
  duplicatePath: (path: string) => string;
  fileTooLarge: (path: string) => string;
  totalTooLarge: (total: number) => string;
};

const SKILL_FILE_PATH_PATTERN = /^[a-zA-Z0-9._\-/]+$/;
const SKILL_MANIFEST_FILE_NAME = 'skill.md';

/**
 * The one segmentation rule for a companion-file key, shared by validation and
 * the session projection: a relative POSIX path whose segments are all
 * non-empty and neither `.` nor `..`.
 */
export function skillCompanionFileSegments(path: string): string[] | null {
  const segments = path.split('/');
  return segments.some(segment => segment === '' || segment === '.' || segment === '..')
    ? null
    : segments;
}

/**
 * Companion files to deliver for a stored skill: entries outside the path rule
 * are dropped, and the first spelling wins when two keys share a case-folded
 * value.
 */
export function acceptedSkillCompanionFiles(files: Record<string, string>): Record<string, string> {
  const accepted: Array<[string, string]> = [];
  const seen = new Set<string>();
  for (const [path, content] of Object.entries(files)) {
    const segments = skillCompanionFileSegments(path);
    if (segments === null) continue;
    const joined = segments.join('/');
    const folded = joined.toLowerCase();
    if (folded === SKILL_MANIFEST_FILE_NAME || seen.has(folded)) continue;
    seen.add(folded);
    accepted.push([joined, content]);
  }
  return Object.fromEntries(accepted);
}

/**
 * Report companion-file violations for a skill's `files` map.
 *
 * The profile storage schema and the runtime mirror both call this, so a path
 * rule cannot reach only one side of the intersection that admits an imported
 * skill. Limits and wording stay the caller's: they differ per side and are
 * supplied through `spec`.
 */
export function skillCompanionFileIssues(
  files: Record<string, string>,
  spec: SkillCompanionFileSpec,
  addIssue: (message: string) => void
): void {
  const entries = Object.entries(files);
  if (entries.length > spec.maxFiles) {
    addIssue(spec.tooManyFiles);
  }

  const pathLength = spec.pathLength;
  const seen = new Set<string>();
  let total = 0;
  for (const [path, content] of entries) {
    if (pathLength && (path.length === 0 || path.length > pathLength.max)) {
      addIssue(pathLength.tooLong(path));
      return;
    }
    if (!SKILL_FILE_PATH_PATTERN.test(path)) {
      addIssue(spec.pathInvalidCharacters(path));
      return;
    }
    const segments = skillCompanionFileSegments(path);
    if (segments === null) {
      addIssue(spec.pathRejected(path));
      return;
    }
    if (path.includes('..')) {
      addIssue(spec.pathRejected(path));
      return;
    }
    const joined = segments.join('/');
    const folded = joined.toLowerCase();
    if (folded === SKILL_MANIFEST_FILE_NAME) {
      addIssue(spec.manifestInFiles);
      return;
    }
    if (seen.has(folded)) {
      addIssue(spec.duplicatePath(joined));
      return;
    }
    seen.add(folded);
    if (content.length > spec.maxFileSize) {
      addIssue(spec.fileTooLarge(joined));
      return;
    }
    total += content.length;
  }

  if (total > spec.maxTotalSize) {
    addIssue(spec.totalTooLarge(total));
  }
}
