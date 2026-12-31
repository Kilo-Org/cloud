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

export type FrontmatterHeader = {
  /** Exact header text from the opening through the closing delimiter line. */
  key: string;
  blockStart: number;
  blockEnd: number;
  /** Index where the markdown body starts, after the closing delimiter line. */
  bodyStart: number;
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

type FrontmatterHeaderSearch =
  | { status: 'none' }
  | { status: 'unterminated'; delimiter: FrontmatterDelimiter }
  | { status: 'ok'; delimiter: FrontmatterDelimiter; header: FrontmatterHeader };

function searchFrontmatterHeader(markdown: string): FrontmatterHeaderSearch {
  const firstLineEnd = markdown.indexOf('\n');
  if (firstLineEnd === -1) return { status: 'none' };

  const delimiter = delimiterOf(markdown.slice(0, firstLineEnd));
  if (delimiter === null) return { status: 'none' };

  let lineStart = firstLineEnd + 1;
  while (lineStart <= markdown.length) {
    const lineEnd = markdown.indexOf('\n', lineStart);
    const end = lineEnd === -1 ? markdown.length : lineEnd;
    if (delimiterOf(markdown.slice(lineStart, end)) === delimiter) {
      return {
        status: 'ok',
        delimiter,
        header: {
          key: markdown.slice(0, end),
          blockStart: firstLineEnd + 1,
          blockEnd: lineStart - 1,
          bodyStart: lineEnd === -1 ? markdown.length : lineEnd + 1,
        },
      };
    }
    if (lineEnd === -1) break;
    lineStart = lineEnd + 1;
  }

  return { status: 'unterminated', delimiter };
}

/**
 * Locate a closed frontmatter header without slicing or scanning the markdown
 * body that follows it.
 */
export function locateFrontmatterHeader(markdown: string): FrontmatterHeader | null {
  const found = searchFrontmatterHeader(markdown);
  return found.status === 'ok' ? found.header : null;
}

/**
 * Locate the frontmatter block of a markdown document. The closing line must
 * carry the same delimiter as the opening line.
 */
export function locateFrontmatterBlock(markdown: string): FrontmatterBlock {
  const found = searchFrontmatterHeader(markdown);
  if (found.status === 'none') return { status: 'none' };
  if (found.status === 'unterminated') {
    return { status: 'unterminated', delimiter: found.delimiter };
  }
  const { header } = found;
  return {
    status: 'ok',
    delimiter: found.delimiter,
    block: markdown.slice(header.blockStart, header.blockEnd),
    body: markdown.slice(header.bodyStart),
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

/**
 * Extract YAML frontmatter `name` and `description` from SKILL.md.
 * Supports both --- and +++ delimiters.
 */
export function parseSkillFrontmatter(rawMarkdown: string): {
  name: string | null;
  description: string | null;
} {
  const located = locateFrontmatterBlock(rawMarkdown);
  if (located.status !== 'ok') {
    return { name: null, description: null };
  }

  const block = located.block;
  const name = getFrontmatterValue(block, 'name');
  const description = getFrontmatterValue(block, 'description');
  const stripQuotes = (v: string): string => {
    const trimmed = v.trim();
    if (
      (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'"))
    ) {
      return trimmed.slice(1, -1);
    }
    return trimmed;
  };
  return {
    name: name === null ? null : stripQuotes(name),
    description: description === null ? null : stripQuotes(description),
  };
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
