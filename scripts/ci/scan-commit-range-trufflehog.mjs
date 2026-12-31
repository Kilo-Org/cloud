#!/usr/bin/env node
/**
 * Fast commit-range secret scanner for TruffleHog on large monorepos.
 *
 * `trufflehog git file://.` clones the entire local repository (including
 * Blacksmith's ~2.5 GB git-mirror alternates) into /tmp before walking a few
 * commits (~78s overhead per job). Instead, this script extracts added lines
 * (stripping leading `+` diff prefixes and ignoring `-` deletions, matching
 * TruffleHog's `pkg/gitparse`), binary blobs, and commit metadata across
 * `base..head` into a temp directory preserving exact repository-relative paths
 * so anchored `^...$` patterns in `.github/trufflehog-exclude-paths.txt` match
 * identically, then runs `trufflehog filesystem .` (~1-3s total).
 */
import { execFileSync, spawnSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';

// The pull request workflow runs this script with only Node and the
// TruffleHog binary installed, so the root devDependency is optional at
// runtime. Fall back to a conservative lexer when it is unavailable.
let parseSync = null;
try {
  ({ parseSync } = await import('oxc-parser'));
} catch (error) {
  if (error?.code !== 'ERR_MODULE_NOT_FOUND') throw error;
  parseSync = null;
}

function parseArgs(argv) {
  const args = {
    base: '',
    head: 'HEAD',
    excludePaths: '.github/trufflehog-exclude-paths.txt',
    results: 'verified,unknown',
    noVerification: false,
    trufflehogBin: 'trufflehog',
    repoDir: process.cwd(),
  };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === '--base') args.base = argv[++i] ?? '';
    else if (flag === '--head') args.head = argv[++i] ?? 'HEAD';
    else if (flag === '--exclude-paths') args.excludePaths = argv[++i] ?? '';
    else if (flag === '--results') args.results = argv[++i] ?? 'verified,unknown';
    else if (flag === '--no-verification') args.noVerification = true;
    else if (flag === '--trufflehog-bin') args.trufflehogBin = argv[++i] ?? 'trufflehog';
    else if (flag === '--repo') args.repoDir = argv[++i] ?? process.cwd();
    else throw new Error(`Unknown argument: ${flag}`);
  }
  if (!args.base) throw new Error('--base is required');
  return args;
}

function git(repoDir, args, encoding = 'utf8') {
  return execFileSync('git', ['-C', repoDir, ...args], {
    encoding,
    maxBuffer: 256 * 1024 * 1024,
  });
}

function readBaseBlob(repoDir, baseSha, relPath) {
  const result = spawnSync('git', ['-C', repoDir, 'cat-file', 'blob', `${baseSha}:${relPath}`], {
    maxBuffer: 256 * 1024 * 1024,
  });
  if (result.error || result.signal != null || result.status !== 0) return null;
  return result.stdout;
}

const GENERATED_SNAPSHOT_PATH_RE = /^packages\/db\/src\/migrations\/meta\/(\d+)_snapshot\.json$/;

/**
 * Reads the base blob whose findings a path may already carry. A newly added
 * Drizzle migration snapshot copies the whole schema, so its pre-existing schema
 * identifiers also exist in the newest snapshot that existed at base. Falling
 * back to that snapshot lets the exact-tuple suppression below ignore only
 * findings that stay unchanged while any finding new to the snapshot still
 * fails the scan.
 */
function readBaseSuppressionBlob(repoDir, baseSha, relPath) {
  const content = readBaseBlob(repoDir, baseSha, relPath);
  if (content !== null) return content;
  const match = GENERATED_SNAPSHOT_PATH_RE.exec(relPath);
  if (!match) return null;
  const snapshotIdx = Number(match[1]);
  const dir = relPath.slice(0, relPath.lastIndexOf('/'));
  const listing = spawnSync('git', ['-C', repoDir, 'ls-tree', '--name-only', `${baseSha}:${dir}`], {
    encoding: 'utf8',
  });
  if (listing.error || listing.status !== 0) return null;
  const entries = listing.stdout.split('\n').filter(Boolean);
  let previousName = null;
  let previousIdx = -1;
  for (const name of entries) {
    const entry = /^(\d+)_snapshot\.json$/.exec(name);
    if (!entry) continue;
    const idx = Number(entry[1]);
    if (idx >= snapshotIdx || idx <= previousIdx) continue;
    previousIdx = idx;
    previousName = name;
  }
  if (previousName === null) return null;
  return readBaseBlob(repoDir, baseSha, `${dir}/${previousName}`);
}

function normalizeFindingPath(finding) {
  const relPath = finding?.SourceMetadata?.Data?.Filesystem?.file;
  if (typeof relPath !== 'string') return null;
  const normalized = relPath.replace(/^\.\//u, '');
  if (
    normalized === COMMIT_METADATA_FILE ||
    normalized.length === 0 ||
    normalized.startsWith('/') ||
    normalized.includes('\0') ||
    normalized.includes('\\') ||
    normalized.split('/').includes('..')
  ) {
    return null;
  }
  return normalized;
}

function findingKey(finding) {
  if (typeof finding?.Raw !== 'string' || finding.Raw.length === 0) return null;
  if (finding.RawV2 !== undefined && finding.RawV2 !== null && typeof finding.RawV2 !== 'string') {
    return null;
  }
  const detector =
    typeof finding.DetectorName === 'string' && finding.DetectorName.length > 0
      ? finding.DetectorName
      : typeof finding.DetectorType === 'number'
        ? String(finding.DetectorType)
        : '';
  if (detector.length === 0) return null;
  const decoder = typeof finding.DecoderName === 'string' ? finding.DecoderName : '';
  const rawV2 = typeof finding.RawV2 === 'string' ? finding.RawV2 : '';
  return JSON.stringify([detector, decoder, finding.Raw, rawV2]);
}

/**
 * Loads base-blob findings for every uncached path in `relPaths` with a single
 * staged tree and one filesystem scan, then records each path's set in `cache`.
 * Paths that are missing or non-blob at base keep an empty set, except new
 * generated schema snapshots that inherit the latest base snapshot's content.
 */
function loadBaseFindings(args, baseSha, relPaths, cache) {
  const pending = [];
  for (const relPath of relPaths) {
    if (cache.has(relPath)) continue;
    pending.push(relPath);
    cache.set(relPath, new Set());
  }
  if (pending.length === 0) return;

  const baseDir = mkdtempSync(join(tmpdir(), 'th-base-'));
  try {
    const resolvedBase = resolve(baseDir);
    const stagedPaths = new Set();
    for (const relPath of pending) {
      const target = join(baseDir, relPath);
      if (!resolve(target).startsWith(`${resolvedBase}${sep}`)) continue;
      if (hasPathCollision(baseDir, relPath)) continue;
      const content = readBaseSuppressionBlob(args.repoDir, baseSha, relPath);
      if (content === null) continue;
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content);
      stagedPaths.add(relPath);
    }
    if (stagedPaths.size === 0) return;

    const thArgs = ['filesystem', '.', '--no-update', '--no-verification', '--json'];
    if (args.excludePaths) {
      thArgs.push(`--exclude-paths=${resolve(args.repoDir, args.excludePaths)}`);
    }
    const result = spawnSync(args.trufflehogBin, thArgs, {
      cwd: baseDir,
      encoding: 'utf8',
      maxBuffer: 256 * 1024 * 1024,
    });
    if (result.error || result.signal != null || result.status !== 0) return;
    for (const line of (result.stdout ?? '').split('\n')) {
      const trimmed = line.trim();
      if (trimmed.length === 0) continue;
      let parsed;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        continue;
      }
      const relPath = normalizeFindingPath(parsed);
      if (relPath === null || !stagedPaths.has(relPath)) continue;
      const key = findingKey(parsed);
      if (key !== null) cache.get(relPath).add(key);
    }
  } finally {
    rmSync(baseDir, { recursive: true, force: true });
  }
}

/**
 * Legacy keyword-scoped detectors can report pre-existing identifiers again
 * when a commit touches lines in that file. An unverified finding is only
 * suppressed when scanning the base blob of the same path with TruffleHog
 * produces the exact same detector, decoder, Raw, and RawV2 tuple. Verified
 * results, commit metadata, multi-part findings whose RawV2 differs from base,
 * and paths absent (or non-blob) at base are never suppressed, apart from new
 * generated schema snapshots whose unchanged content comes from the previous
 * snapshot that existed at base.
 */
function findingAlreadyInBase(finding, baseFindingsCache) {
  if (finding?.Verified !== false) return false;
  const relPath = normalizeFindingPath(finding);
  if (relPath === null) return false;
  const key = findingKey(finding);
  if (key === null) return false;
  return baseFindingsCache.get(relPath)?.has(key) === true;
}

function runTrufflehogFilesystem(
  scanDir,
  args,
  baseSha,
  baseFindingsCache,
  sourceCommits,
  sourceContentCache
) {
  const thArgs = ['filesystem', '.', '--no-update', '--fail', '--json'];
  if (args.noVerification) {
    thArgs.push('--no-verification');
  } else {
    thArgs.push(`--results=${args.results}`);
  }
  if (args.excludePaths) {
    thArgs.push(`--exclude-paths=${resolve(args.repoDir, args.excludePaths)}`);
  }
  const result = spawnSync(args.trufflehogBin, thArgs, {
    cwd: scanDir,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.stderr) process.stderr.write(result.stderr);
  const status = result.signal != null ? 1 : (result.status ?? 1);
  const scanCompleted = result.signal == null && (status === 0 || status === 183);
  const lines = (result.stdout ?? '')
    .split('\n')
    .map(line => line.trim())
    .filter(line => line.length > 0);
  if (lines.length === 0) return status;
  const entries = lines.map(line => {
    try {
      return { line, finding: JSON.parse(line) };
    } catch {
      return { line, finding: null };
    }
  });
  if (scanCompleted) {
    const neededPaths = new Set();
    for (const { finding } of entries) {
      if (finding === null || finding.Verified === true) continue;
      const relPath = normalizeFindingPath(finding);
      if (relPath === null || findingKey(finding) === null) continue;
      if (!baseFindingsCache.has(relPath)) neededPaths.add(relPath);
    }
    if (neededPaths.size > 0) {
      loadBaseFindings(args, baseSha, neededPaths, baseFindingsCache);
    }
  }
  const readSourceContents = relPath => {
    const commits = sourceCommits.get(relPath);
    if (commits === undefined || commits.size === 0) return null;
    const contents = [];
    for (const commit of commits) {
      const cacheKey = `${commit}:${relPath}`;
      let content;
      if (sourceContentCache.has(cacheKey)) {
        content = sourceContentCache.get(cacheKey);
      } else {
        try {
          content = git(args.repoDir, ['show', cacheKey]);
        } catch {
          content = null;
        }
        sourceContentCache.set(cacheKey, content);
      }
      if (content === null) return null;
      contents.push(content);
    }
    return contents;
  };
  let unsuppressed = 0;
  for (const { line, finding } of entries) {
    if (
      finding !== null &&
      scanCompleted &&
      (findingAlreadyInBase(finding, baseFindingsCache) ||
        isUnverifiedGitLabSourceIdentifier(finding, scanDir, readSourceContents) ||
        isUnverifiedGitLabSnapshotIdentifier(finding, readSourceContents))
    ) {
      continue;
    }
    process.stdout.write(`${line}\n`);
    unsuppressed++;
  }
  if (unsuppressed === 0) {
    return scanCompleted ? 0 : status;
  }
  return status === 0 ? 1 : status;
}

/**
 * Extracts only added hunk lines from unified diff output, stripping the
 * leading `+` marker and ignoring diff headers and removed (`-`) lines so
 * multi-line detectors (PEM private keys, GCP service-account JSON) match
 * identically to `trufflehog git` and secret removals do not false-positive.
 */
export function extractAddedDiffLines(unifiedDiff) {
  const lines = unifiedDiff.split('\n');
  const added = [];
  let inHunk = false;
  for (const line of lines) {
    if (line.startsWith('@@ ')) {
      inHunk = true;
      continue;
    }
    if (line.startsWith('diff --git ')) {
      inHunk = false;
      continue;
    }
    if (!inHunk) continue;
    if (line.startsWith('+')) {
      added.push(line.slice(1));
    }
  }
  return added.length > 0 ? `${added.join('\n')}\n` : '';
}

const SOURCE_CODE_PATH_RE = /\.(?:[cm]?[jt]sx?)$/iu;
const IDENTIFIER_CHAR_RE = /[A-Za-z0-9_$]/u;
const CAMEL_CASE_IDENTIFIER_RE = /^(?:[A-Z][a-z]+|[a-z]+)(?:[A-Z][a-z]+)+$/u;

function boundedTokenAt(text, index, token) {
  const before = index === 0 ? undefined : text[index - 1];
  const after = index + token.length >= text.length ? undefined : text[index + token.length];
  const boundary = char => char === undefined || !IDENTIFIER_CHAR_RE.test(char);
  return boundary(before) && boundary(after);
}

function isNonCodeNode(node) {
  if (node.type === 'TemplateElement' || node.type === 'JSXText' || node.type === 'RegExpLiteral') {
    return true;
  }
  return (
    node.type === 'Literal' &&
    (typeof node.value === 'string' || (node.regex !== null && node.regex !== undefined))
  );
}

function collectNonCodeSpans(program, comments) {
  const spans = comments.map(({ start, end }) => ({ start, end }));
  const stack = [program];
  while (stack.length > 0) {
    const node = stack.pop();
    if (node === null || typeof node !== 'object') continue;
    if (Array.isArray(node)) {
      for (const child of node) stack.push(child);
      continue;
    }
    if (typeof node.type === 'string' && isNonCodeNode(node)) {
      if (typeof node.start === 'number' && typeof node.end === 'number') {
        spans.push({ start: node.start, end: node.end });
      }
    }
    for (const key of Object.keys(node)) {
      if (key === 'type' || key === 'start' || key === 'end') continue;
      const value = node[key];
      if (value !== null && typeof value === 'object') {
        stack.push(value);
      }
    }
  }
  spans.sort((left, right) => left.start - right.start || left.end - right.end);
  const merged = [];
  for (const span of spans) {
    const last = merged[merged.length - 1];
    if (last !== undefined && span.start <= last.end) {
      last.end = Math.max(last.end, span.end);
    } else {
      merged.push({ ...span });
    }
  }
  return merged;
}

const REGEX_PREFIX_KEYWORDS = new Set([
  'await',
  'case',
  'default',
  'delete',
  'do',
  'else',
  'in',
  'instanceof',
  'new',
  'of',
  'return',
  'throw',
  'typeof',
  'void',
  'yield',
]);

const CONTROL_PAREN_KEYWORDS = new Set(['catch', 'for', 'if', 'switch', 'while', 'with']);

const EXPRESSION_BRACE_PREV = new Set([
  '{',
  '=',
  '(',
  '[',
  ',',
  ':',
  '?',
  '!',
  '~',
  '+',
  '-',
  '*',
  '/',
  '%',
  '&',
  '|',
  '^',
  '<',
  '>',
  'return',
  'yield',
  'await',
  'throw',
  'case',
  'new',
  'typeof',
  'void',
  'delete',
  'in',
  'instanceof',
  'of',
  '...',
]);

const JSX_SOURCE_PATH_RE = /\.(?:[cm]?jsx|tsx)$/iu;

/**
 * Lexes JavaScript/TypeScript source into non-code spans without requiring the
 * parser dependency. Line comments, block comments, strings, regex literals,
 * template text, and JSX text are non-code; `${...}` template expressions,
 * `{...}` JSX expressions, and nested templates are scanned as code.
 * Returns null when the source cannot be classified unambiguously so the
 * caller fails closed instead of exempting a potential secret.
 */
function collectLexicalNonCodeSpans(content, filename = '') {
  const spans = [];
  const length = content.length;
  const jsxEnabled = JSX_SOURCE_PATH_RE.test(filename);
  let index = 0;
  let regexAllowed = true;
  let lastToken = '';
  let ambiguous = false;
  const braceStack = [];
  const parenStack = [];

  const pushSpan = (start, end) => {
    if (end > start) spans.push({ start, end });
  };

  function scanString(quote) {
    const start = index;
    index += 1;
    let closed = false;
    while (index < length) {
      const ch = content[index];
      if (ch === '\\') {
        index += 2;
        continue;
      }
      if (ch === quote) {
        index += 1;
        closed = true;
        break;
      }
      if (ch === '\n' || ch === '\r') break;
      index += 1;
    }
    if (!closed) ambiguous = true;
    pushSpan(start, index);
    regexAllowed = false;
    lastToken = 'value';
  }

  function scanTagString(quote) {
    const start = index;
    index += 1;
    let closed = false;
    while (index < length) {
      if (content[index] === quote) {
        index += 1;
        closed = true;
        break;
      }
      index += 1;
    }
    if (!closed) ambiguous = true;
    pushSpan(start, index);
  }

  function scanTemplate() {
    index += 1;
    let spanStart = index - 1;
    while (index < length) {
      const ch = content[index];
      if (ch === '\\') {
        index += 2;
        continue;
      }
      if (ch === '`') {
        index += 1;
        pushSpan(spanStart, index);
        regexAllowed = false;
        lastToken = 'value';
        return;
      }
      if (ch === '$' && content[index + 1] === '{') {
        pushSpan(spanStart, index);
        index += 2;
        regexAllowed = true;
        lastToken = '{';
        scanCode(true);
        regexAllowed = false;
        lastToken = 'value';
        spanStart = index;
        continue;
      }
      index += 1;
    }
    ambiguous = true;
    pushSpan(spanStart, index);
    regexAllowed = false;
    lastToken = 'value';
  }

  function scanJsxTag() {
    index += 1;
    const closing = content[index] === '/';
    if (closing) index += 1;
    if (content[index] === '>') {
      index += 1;
      return { closing, selfClosing: false, fragment: true };
    }
    const nameStart = index;
    while (index < length && /[A-Za-z0-9_$.:-]/u.test(content[index])) index += 1;
    if (index === nameStart) {
      ambiguous = true;
      return { closing, selfClosing: false, fragment: false };
    }
    while (index < length) {
      const ch = content[index];
      if (ch === '>') {
        index += 1;
        return { closing, selfClosing: false, fragment: false };
      }
      if (ch === '/' && content[index + 1] === '>') {
        index += 2;
        return { closing, selfClosing: true, fragment: false };
      }
      if (ch === '"' || ch === "'") {
        scanTagString(ch);
        continue;
      }
      if (ch === '{') {
        index += 1;
        regexAllowed = true;
        lastToken = '{';
        scanCode(true);
        regexAllowed = false;
        lastToken = 'value';
        continue;
      }
      if (ch === '<') {
        ambiguous = true;
        return { closing, selfClosing: false, fragment: false };
      }
      index += 1;
    }
    ambiguous = true;
    return { closing, selfClosing: false, fragment: false };
  }

  function scanJsxElement() {
    const opening = scanJsxTag();
    if (opening.closing) {
      ambiguous = true;
      return;
    }
    if (opening.selfClosing) return;
    while (index < length) {
      const ch = content[index];
      if (ch === '{') {
        index += 1;
        regexAllowed = true;
        lastToken = '{';
        scanCode(true);
        regexAllowed = false;
        lastToken = 'value';
        continue;
      }
      if (ch === '<') {
        if (content[index + 1] === '/') {
          const closing = scanJsxTag();
          if (!closing.closing) ambiguous = true;
          return;
        }
        scanJsxElement();
        continue;
      }
      const start = index;
      while (index < length && content[index] !== '<' && content[index] !== '{') index += 1;
      if (index === start) {
        index += 1;
        continue;
      }
      pushSpan(start, index);
    }
    ambiguous = true;
  }

  function scanCode(endOnBrace) {
    let depth = endOnBrace ? 1 : 0;
    while (index < length) {
      const ch = content[index];
      if (ch === '/' && content[index + 1] === '/') {
        const start = index;
        index += 2;
        while (index < length && content[index] !== '\n') index += 1;
        pushSpan(start, index);
        continue;
      }
      if (ch === '/' && content[index + 1] === '*') {
        const start = index;
        index += 2;
        let closed = false;
        while (index < length) {
          if (content[index] === '*' && content[index + 1] === '/') {
            index += 2;
            closed = true;
            break;
          }
          index += 1;
        }
        if (!closed) ambiguous = true;
        pushSpan(start, index);
        continue;
      }
      if (ch === '/') {
        if (regexAllowed) {
          const start = index;
          index += 1;
          let inClass = false;
          let closed = false;
          while (index < length) {
            const c = content[index];
            if (c === '\\') {
              index += 2;
              continue;
            }
            if (c === '\n' || c === '\r') break;
            if (c === '[') inClass = true;
            else if (c === ']') inClass = false;
            else if (c === '/' && !inClass) {
              // A closing slash immediately followed by `*` or `/` is almost
              // certainly a division operator before a comment, not a regex.
              if (content[index + 1] === '*' || content[index + 1] === '/') {
                ambiguous = true;
              }
              index += 1;
              closed = true;
              break;
            }
            index += 1;
          }
          if (!closed) ambiguous = true;
          while (index < length && /[A-Za-z]/u.test(content[index])) index += 1;
          pushSpan(start, index);
          regexAllowed = false;
          lastToken = 'value';
        } else {
          index += 1;
          regexAllowed = true;
          lastToken = '/';
        }
        continue;
      }
      if (ch === '"' || ch === "'") {
        scanString(ch);
        continue;
      }
      if (ch === '`') {
        scanTemplate();
        continue;
      }
      if (ch === '<' && jsxEnabled && regexAllowed) {
        const next = content[index + 1];
        if (next === '>' || (next !== undefined && /[A-Za-z_$]/u.test(next))) {
          scanJsxElement();
          regexAllowed = false;
          lastToken = 'value';
          continue;
        }
      }
      if (ch === '{') {
        const kind = EXPRESSION_BRACE_PREV.has(lastToken) ? 'object' : 'block';
        braceStack.push(kind);
        depth += 1;
        index += 1;
        regexAllowed = true;
        lastToken = '{';
        continue;
      }
      if (ch === '}') {
        index += 1;
        depth -= 1;
        if (endOnBrace && depth === 0) {
          regexAllowed = false;
          lastToken = 'value';
          return;
        }
        const kind = braceStack.pop();
        if (kind === undefined) {
          ambiguous = true;
          regexAllowed = false;
          lastToken = 'value';
        } else {
          regexAllowed = kind === 'block';
          lastToken = kind === 'block' ? 'block' : 'value';
        }
        continue;
      }
      if (ch === '(') {
        parenStack.push(CONTROL_PAREN_KEYWORDS.has(lastToken));
        index += 1;
        regexAllowed = true;
        lastToken = '(';
        continue;
      }
      if (ch === ')') {
        const isControlHeader = parenStack.pop();
        index += 1;
        if (isControlHeader === undefined) {
          ambiguous = true;
          regexAllowed = false;
          lastToken = 'value';
        } else {
          regexAllowed = isControlHeader;
          lastToken = ')';
        }
        continue;
      }
      if (ch === '!') {
        const prefix = regexAllowed;
        index += 1;
        regexAllowed = prefix;
        lastToken = prefix ? '!' : 'value';
        continue;
      }
      if ((ch === '+' || ch === '-') && content[index + 1] === ch) {
        const prefix = regexAllowed;
        index += 2;
        regexAllowed = prefix;
        lastToken = prefix ? 'prefix' : 'value';
        continue;
      }
      if (ch === '=' && content[index + 1] === '>') {
        index += 2;
        regexAllowed = true;
        lastToken = '=>';
        continue;
      }
      if (ch === '?' && content[index + 1] === '.') {
        index += 2;
        regexAllowed = false;
        lastToken = '.';
        continue;
      }
      if (ch === '.') {
        if (content[index + 1] === '.' && content[index + 2] === '.') {
          index += 3;
          regexAllowed = true;
          lastToken = '...';
          continue;
        }
        index += 1;
        regexAllowed = false;
        lastToken = '.';
        continue;
      }
      if (/[A-Za-z_$]/u.test(ch)) {
        const start = index;
        index += 1;
        while (index < length && /[A-Za-z0-9_$]/u.test(content[index])) index += 1;
        const word = content.slice(start, index);
        if (lastToken === '.') {
          regexAllowed = false;
          lastToken = 'value';
        } else if (word === 'await' && lastToken === 'for') {
          regexAllowed = false;
          lastToken = 'for';
        } else if (REGEX_PREFIX_KEYWORDS.has(word)) {
          regexAllowed = true;
          lastToken = word;
        } else if (CONTROL_PAREN_KEYWORDS.has(word)) {
          regexAllowed = false;
          lastToken = word;
        } else {
          regexAllowed = false;
          lastToken = 'value';
        }
        continue;
      }
      if (/[0-9]/u.test(ch)) {
        index += 1;
        while (index < length && /[0-9A-Za-z_.]/u.test(content[index])) index += 1;
        regexAllowed = false;
        lastToken = 'value';
        continue;
      }
      if (ch === ']') {
        index += 1;
        regexAllowed = false;
        lastToken = ch;
        continue;
      }
      if (/\s/u.test(ch)) {
        index += 1;
        continue;
      }
      if (
        ch === ';' &&
        ['=', '+', '-', '*', '/', '%', '&', '|', '^', '!', '~', '<', ',', ':', '?', '.'].includes(
          lastToken
        )
      ) {
        ambiguous = true;
      }
      index += 1;
      regexAllowed = true;
      lastToken = ch;
    }
  }

  scanCode(false);
  if (braceStack.length !== 0 || parenStack.length !== 0) ambiguous = true;
  // `>` before `;` is a valid TypeScript generic closer, so the semicolon
  // guard above intentionally does not treat it as a malformed operator.
  if (ambiguous) return null;
  spans.sort((left, right) => left.start - right.start || left.end - right.end);
  return spans;
}

function countTokenInSpans(content, token, spans) {
  let code = 0;
  let nonCode = 0;
  let spanIndex = 0;
  for (
    let index = content.indexOf(token);
    index !== -1;
    index = content.indexOf(token, index + 1)
  ) {
    if (!boundedTokenAt(content, index, token)) continue;
    while (spanIndex < spans.length && spans[spanIndex].end <= index) spanIndex++;
    const span = spans[spanIndex];
    if (span !== undefined && span.start <= index) {
      nonCode += 1;
    } else {
      code += 1;
    }
  }
  return { code, nonCode };
}

/**
 * Counts whole-token occurrences of `token` in JavaScript/TypeScript source
 * outside and inside comments or string/template/JSX/regex literals. The
 * legacy GitLab token shape is ambiguous with 20-character code identifiers,
 * so an unverified finding is only discarded when every match is a bare source
 * identifier rather than a literal or comment. Uses the Oxc parser when the
 * dependency is installed so regex literals, JSX text, and nested template
 * expressions cannot desynchronise the classification; unparseable source
 * returns null so the caller does not exempt the finding. Without Oxc, falls
 * back to the conservative lexer above.
 */
function classifyTokenOccurrences(content, token, filename) {
  if (parseSync === null) {
    const spans = collectLexicalNonCodeSpans(content, filename);
    return spans === null ? null : countTokenInSpans(content, token, spans);
  }
  const { program, comments, errors } = parseSync(filename, content);
  if (errors.length > 0) return null;
  return countTokenInSpans(content, token, collectNonCodeSpans(program, comments));
}

function isUnverifiedGitLabSourceIdentifier(finding, scanDir, readSources) {
  if (finding?.Verified !== false) return false;
  if (finding?.DecoderName !== 'PLAIN') return false;
  const detector =
    typeof finding?.DetectorName === 'string' ? finding.DetectorName.toLowerCase() : '';
  if (!detector.startsWith('gitlab')) return false;
  if (typeof finding?.Raw !== 'string' || !CAMEL_CASE_IDENTIFIER_RE.test(finding.Raw)) {
    return false;
  }
  const relPath = normalizeFindingPath(finding);
  if (relPath === null || !SOURCE_CODE_PATH_RE.test(relPath)) return false;
  const root = resolve(scanDir);
  const target = join(root, relPath);
  if (!target.startsWith(`${root}${sep}`)) return false;
  let targetStat;
  try {
    targetStat = lstatSync(target);
  } catch {
    return false;
  }
  if (!targetStat.isFile()) return false;
  const contents = readSources(relPath);
  if (contents === null || contents.length === 0) return false;
  let sawCode = false;
  for (const content of contents) {
    const counts = classifyTokenOccurrences(content, finding.Raw, relPath);
    if (counts === null || counts.nonCode > 0) return false;
    if (counts.code > 0) sawCode = true;
  }
  return sawCode;
}

const SNAKE_CASE_IDENTIFIER_RE = /^[a-z][a-z0-9_]*$/u;
const SNAPSHOT_IDENTIFIER_RE = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const SNAPSHOT_IDENTIFIER_CHAR_RE = /[A-Za-z0-9_]/u;

/**
 * Generated Drizzle schema snapshots contain long snake_case SQL identifiers.
 * TruffleHog splits files into chunks, so a chunk boundary can cut an
 * identifier such as `owned_by_organization_id` and make the legacy GitLab
 * detector report the prefix as a credential. An unverified plain finding is
 * only discarded for a generated snapshot when every occurrence of the raw
 * snake_case token is embedded in a larger identifier; standalone values and
 * identifiers with token punctuation still fail closed.
 */
function isUnverifiedGitLabSnapshotIdentifier(finding, readSources) {
  if (finding?.Verified !== false) return false;
  if (finding?.DecoderName !== 'PLAIN') return false;
  const detector =
    typeof finding?.DetectorName === 'string' ? finding.DetectorName.toLowerCase() : '';
  if (!detector.startsWith('gitlab')) return false;
  if (typeof finding?.Raw !== 'string' || !SNAKE_CASE_IDENTIFIER_RE.test(finding.Raw)) return false;
  const relPath = normalizeFindingPath(finding);
  if (relPath === null || !GENERATED_SNAPSHOT_PATH_RE.test(relPath)) return false;
  const contents = readSources(relPath);
  if (contents === null || contents.length === 0) return false;
  let sawEmbeddedIdentifier = false;
  for (const content of contents) {
    for (
      let index = content.indexOf(finding.Raw);
      index !== -1;
      index = content.indexOf(finding.Raw, index + finding.Raw.length)
    ) {
      let start = index;
      while (start > 0 && SNAPSHOT_IDENTIFIER_CHAR_RE.test(content[start - 1])) start -= 1;
      let end = index + finding.Raw.length;
      while (end < content.length && SNAPSHOT_IDENTIFIER_CHAR_RE.test(content[end])) end += 1;
      const identifier = content.slice(start, end);
      if (identifier === finding.Raw || !SNAPSHOT_IDENTIFIER_RE.test(identifier)) return false;
      sawEmbeddedIdentifier = true;
    }
  }
  return sawEmbeddedIdentifier;
}

/**
 * Returns true if creating a file at `targetPath` under `scanDir` would collide
 * with an existing directory at `targetPath` or an existing non-directory along
 * any ancestor segment (e.g., when one commit had file `foo` and another had
 * directory `foo/bar`).
 */
function hasPathCollision(scanDir, relPath) {
  const parts = relPath.split('/');
  let cur = scanDir;
  for (let i = 0; i < parts.length - 1; i++) {
    cur = join(cur, parts[i]);
    if (existsSync(cur) && !lstatSync(cur).isDirectory()) return true;
  }
  const full = join(cur, parts[parts.length - 1]);
  if (existsSync(full) && lstatSync(full).isDirectory()) return true;
  return false;
}

/**
 * Checks whether `commit:relPath` exists as a blob in git. Returns true if it
 * exists, false if the path was deleted in `commit`, and throws on unexpected
 * git/spawn errors so scanning fails closed.
 */
function blobExistsAtCommit(repoDir, commit, relPath) {
  const probe = spawnSync('git', ['-C', repoDir, 'cat-file', '-t', `${commit}:${relPath}`], {
    encoding: 'utf8',
  });
  if (probe.error) throw probe.error;
  if (probe.signal) {
    throw new Error(`git cat-file terminated by signal ${probe.signal} for ${commit}:${relPath}`);
  }
  if (probe.status === 0) {
    return probe.stdout.trim() === 'blob';
  }
  const stderr = (probe.stderr ?? '').trim();
  if (/does not exist|Not a valid object name|path .* exists on disk/i.test(stderr)) {
    return false;
  }
  throw new Error(`git cat-file failed (exit ${probe.status}) for ${commit}:${relPath}: ${stderr}`);
}

/**
 * Parses `git diff-tree --root --no-commit-id --numstat -r -z -m --first-parent <commit>`
 * output into `{ path, binary }` records.
 */
export function parseNumstatZ(raw) {
  const entries = [];
  let i = 0;
  while (i < raw.length) {
    const nul = raw.indexOf('\0', i);
    if (nul === -1) break;
    const entry = raw.slice(i, nul);
    i = nul + 1;
    if (!entry) continue;
    const firstTab = entry.indexOf('\t');
    const secondTab = entry.indexOf('\t', firstTab + 1);
    if (firstTab === -1 || secondTab === -1) continue;
    const added = entry.slice(0, firstTab);
    const removed = entry.slice(firstTab + 1, secondTab);
    const path = entry.slice(secondTab + 1);
    if (!path) continue;
    entries.push({ path, binary: added === '-' && removed === '-' });
  }
  return entries;
}

const INITIAL_DEEPEN_DEPTH = 64;

function readShallowBoundaries(repoDir) {
  const shallowFile = git(repoDir, [
    'rev-parse',
    '--path-format=absolute',
    '--git-path',
    'shallow',
  ]).trim();
  if (!existsSync(shallowFile)) return new Set();
  return new Set(readFileSync(shallowFile, 'utf8').split('\n').filter(Boolean));
}

function sameCommitSet(left, right) {
  return left.size === right.size && [...left].every(commit => right.has(commit));
}

function rootCommits(repoDir, rev) {
  return git(repoDir, ['rev-list', '--max-parents=0', rev]).trim().split('\n').filter(Boolean);
}

/**
 * Returns true when every commit in `commits` descends from `ancestor`.
 * Callers only check commits reachable from `headSha`, so any commit missing
 * from the ancestry path could be an ancestor of a shallow boundary commit.
 */
function ancestorOfEveryCommit(repoDir, ancestor, headSha, commits) {
  const descendants = new Set(
    git(repoDir, ['rev-list', '--ancestry-path', `${ancestor}..${headSha}`])
      .trim()
      .split('\n')
      .filter(Boolean)
  );
  return commits.every(commit => descendants.has(commit));
}

function rangeNeedsDeepening(repoDir, baseSha, headSha, commits, cutOff) {
  if (cutOff.size === 0) return false;
  if (commits.some(commit => cutOff.has(commit))) return true;
  if (commits.length === 0) return false;
  const baseBoundaries = rootCommits(repoDir, baseSha).filter(commit => cutOff.has(commit));
  if (baseBoundaries.length === 0) return false;
  // A shallow boundary on the base path hides its parents. If any range commit
  // does not descend from that boundary, it may actually be one of those hidden
  // ancestors of base and must be excluded by deepening the base history.
  return baseBoundaries.some(
    boundary => !ancestorOfEveryCommit(repoDir, boundary, headSha, commits)
  );
}

/**
 * In a shallow clone, git reports a cut-off commit as a root commit, so its diff
 * is the whole repository. If the range holds one, or a shallow base hides the
 * fork point, deepen both endpoints in bounded steps until the range is complete,
 * without old file contents: git loads the few old blobs the range needs.
 */
function ensureCompleteRange(repoDir, baseSha, headSha, commits) {
  let cutOff = readShallowBoundaries(repoDir);
  if (!rangeNeedsDeepening(repoDir, baseSha, headSha, commits, cutOff)) return commits;
  const endpoints = baseSha === headSha ? [headSha] : [baseSha, headSha];
  let depth = INITIAL_DEEPEN_DEPTH;
  for (;;) {
    git(repoDir, [
      'fetch',
      `--deepen=${depth}`,
      '--filter=blob:none',
      '--no-tags',
      '--quiet',
      'origin',
      ...endpoints,
    ]);
    depth *= 2;
    const nextCutOff = readShallowBoundaries(repoDir);
    const nextCommits = listCommits(repoDir, baseSha, headSha);
    if (!rangeNeedsDeepening(repoDir, baseSha, headSha, nextCommits, nextCutOff)) {
      return nextCommits;
    }
    if (sameCommitSet(nextCutOff, cutOff)) {
      throw new Error('shallow history stopped deepening before reaching the scan range');
    }
    cutOff = nextCutOff;
  }
}

function listCommits(repoDir, baseSha, headSha) {
  return git(repoDir, ['rev-list', '--reverse', `${baseSha}..${headSha}`])
    .trim()
    .split('\n')
    .filter(Boolean);
}

const COMMIT_METADATA_FILE = '.trufflehog-commit-metadata.txt';

export function scanCommitRange(args) {
  const baseSha = git(args.repoDir, ['rev-parse', args.base]).trim();
  const headSha = git(args.repoDir, ['rev-parse', args.head]).trim();
  if (baseSha === headSha) {
    console.log('Base equals head; nothing to scan.');
    return 0;
  }

  const commits = ensureCompleteRange(
    args.repoDir,
    baseSha,
    headSha,
    listCommits(args.repoDir, baseSha, headSha)
  );

  if (commits.length === 0) {
    console.log('No commits in range; nothing to scan.');
    return 0;
  }

  const workRoot = mkdtempSync(join(tmpdir(), 'th-range-'));
  let scanDir = join(workRoot, 'batch-0');
  let batchIndex = 0;
  let stagedCount = 0;
  const binaryPathsInBatch = new Set();
  const baseFindingsCache = new Map();
  const sourceCommits = new Map();
  const sourceContentCache = new Map();

  const flushBatch = () => {
    const status =
      stagedCount === 0
        ? 0
        : runTrufflehogFilesystem(
            scanDir,
            args,
            baseSha,
            baseFindingsCache,
            sourceCommits,
            sourceContentCache
          );
    rmSync(scanDir, { recursive: true, force: true });
    stagedCount = 0;
    binaryPathsInBatch.clear();
    sourceCommits.clear();
    sourceContentCache.clear();
    batchIndex++;
    scanDir = join(workRoot, `batch-${batchIndex}`);
    return status;
  };

  try {
    mkdirSync(scanDir, { recursive: true });
    for (const commit of commits) {
      // Stage commit author, committer, message, and notes so secrets in
      // commit metadata (including `--allow-empty` commits) are scanned.
      const metadata = git(args.repoDir, [
        'show',
        '-s',
        '--format=%an <%ae>%n%cn <%ce>%n%B%n%N',
        commit,
      ]);
      if (metadata.trim().length > 0) {
        appendFileSync(join(scanDir, COMMIT_METADATA_FILE), `${metadata}\n`);
        stagedCount++;
      }

      const raw = git(args.repoDir, [
        'diff-tree',
        '--root',
        '--no-renames',
        '--no-commit-id',
        '--numstat',
        '-r',
        '-z',
        '-m',
        '--first-parent',
        commit,
      ]);
      const files = parseNumstatZ(raw);
      for (const { path: relPath, binary } of files) {
        let target = join(scanDir, relPath);
        const needsFlush =
          hasPathCollision(scanDir, relPath) ||
          (existsSync(target) && (binary || binaryPathsInBatch.has(relPath)));
        if (needsFlush) {
          const status = flushBatch();
          if (status !== 0) return status;
          mkdirSync(scanDir, { recursive: true });
          target = join(scanDir, relPath);
        }
        if (binary) {
          if (blobExistsAtCommit(args.repoDir, commit, relPath)) {
            const bytes = git(args.repoDir, ['show', `${commit}:${relPath}`], null);
            mkdirSync(dirname(target), { recursive: true });
            writeFileSync(target, bytes);
            binaryPathsInBatch.add(relPath);
            stagedCount++;
          }
        } else {
          const patch = git(args.repoDir, [
            'show',
            '--format=',
            '--unified=0',
            '-m',
            '--first-parent',
            commit,
            '--',
            `:(literal)${relPath}`,
          ]);
          const addedText = extractAddedDiffLines(patch);
          if (addedText.length > 0) {
            mkdirSync(dirname(target), { recursive: true });
            appendFileSync(target, addedText);
            if (SOURCE_CODE_PATH_RE.test(relPath) || GENERATED_SNAPSHOT_PATH_RE.test(relPath)) {
              let commits = sourceCommits.get(relPath);
              if (commits === undefined) {
                commits = new Set();
                sourceCommits.set(relPath, commits);
              }
              commits.add(commit);
            }
            stagedCount++;
          }
        }
      }
    }
    return flushBatch();
  } finally {
    rmSync(workRoot, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const args = parseArgs(process.argv.slice(2));
  process.exit(scanCommitRange(args));
}
