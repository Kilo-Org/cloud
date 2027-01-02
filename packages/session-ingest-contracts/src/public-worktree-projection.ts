import {
  CLOUD_AGENT_PATH_ID_PREFIX_PATTERN,
  CLOUD_AGENT_WORKSPACE_KIND_PATTERN,
  LOWERCASE_UUID_PATTERN,
  WORKTREE_ID_PREFIX_PATTERN,
} from './cloud-agent-ids';

const WORKSPACE_NAME_PATTERN = /workspace/i;

const KNOWN_PATH_ROOT_PATTERN = new RegExp(
  String.raw`^\/` +
    WORKSPACE_NAME_PATTERN.source +
    String.raw`\/(?:(?:[^/]+\/){1,2}` +
    CLOUD_AGENT_WORKSPACE_KIND_PATTERN +
    String.raw`\/` +
    CLOUD_AGENT_PATH_ID_PREFIX_PATTERN +
    String.raw`[^/]+|app)(?=\/|$)`
);

export const PUBLIC_SHARED_WORKSPACE_DIRECTORY = '/cloud-agent/workspace';

export function projectKnownCloudAgentPath(
  path: string,
  publicDirectory: string
): string | undefined {
  const root = KNOWN_PATH_ROOT_PATTERN.exec(path)?.[0];
  if (!root || path.split('/').includes('..')) return undefined;
  return publicDirectory + path.slice(root.length);
}

const PRIVATE_WORKTREE_DIRECTORY_PATTERN = new RegExp(
  String.raw`^\/(?!` +
    WORKSPACE_NAME_PATTERN.source +
    String.raw`\/app\/).*\/worktrees\/${WORKTREE_ID_PREFIX_PATTERN}${LOWERCASE_UUID_PATTERN}$`,
  'i'
);
const PRIVATE_CLOUD_AGENT_DIRECTORY_PATTERN = new RegExp(
  String.raw`^\/` +
    WORKSPACE_NAME_PATTERN.source +
    String.raw`\/(?!app\/)(?:(?!\.\.?\/)[^/]+\/){1,2}(?:sessions\/(?!\.\.?$)[A-Za-z0-9._-]+|worktrees\/${WORKTREE_ID_PREFIX_PATTERN}(?!\.\.?$)[A-Za-z0-9._-]+)$`,
  'i'
);
const WORKTREE_MARKER_PATTERN = new RegExp(
  String.raw`\/worktrees\/${WORKTREE_ID_PREFIX_PATTERN}`,
  'i'
);
const SESSION_MARKER_PATTERN = /\/sessions\//i;
const BOTH_MARKERS_PATTERN = new RegExp(
  `${WORKTREE_MARKER_PATTERN.source}|${SESSION_MARKER_PATTERN.source}`,
  'i'
);

const WORKTREE_NAME_PATTERN = new RegExp(WORKTREE_ID_PREFIX_PATTERN, 'i');
const SESSION_NAME_PATTERN = /sessions/i;
const BOTH_NAMES_PATTERN = new RegExp(
  `${WORKTREE_NAME_PATTERN.source}|${SESSION_NAME_PATTERN.source}`,
  'i'
);
export const WORKSPACE_ROOT_SEPARATOR_SOURCE = String.raw`(?:\\?\/|\\u002f|%2f)`;
const WORKSPACE_ROOT_START_PATTERN = new RegExp(
  `${WORKSPACE_ROOT_SEPARATOR_SOURCE}${WORKSPACE_NAME_PATTERN.source}${WORKSPACE_ROOT_SEPARATOR_SOURCE}`,
  'gi'
);
const WORKSPACE_ROOT_PREFIX_PATTERN = new RegExp(
  String.raw`^\/${WORKSPACE_NAME_PATTERN.source}\/`,
  'i'
);
const POTENTIAL_WORKSPACE_MARKER_PATTERN = new RegExp(
  `${WORKSPACE_NAME_PATTERN.source}|${BOTH_NAMES_PATTERN.source}|%`,
  'i'
);

/**
 * Scans raw JSON text for private workspace root starts across plain, JSON-escaped,
 * unicode-escaped, and percent-encoded separators.
 */
export function scanRawWorkspaceRootStarts(
  text: string,
  visit: (start: number, end: number) => void
): void {
  WORKSPACE_ROOT_START_PATTERN.lastIndex = 0;
  let match = WORKSPACE_ROOT_START_PATTERN.exec(text);
  while (match !== null) {
    visit(match.index, match.index + match[0].length);
    match = WORKSPACE_ROOT_START_PATTERN.exec(text);
  }
  WORKSPACE_ROOT_START_PATTERN.lastIndex = 0;
}

/** Conservative check for text that may name a private workspace marker. */
export function hasPotentialPrivateWorkspaceMarker(text: string): boolean {
  return POTENTIAL_WORKSPACE_MARKER_PATTERN.test(text);
}

/** Whether a directory is rooted under `/workspace/`. */
export function isWorkspaceRootDirectory(directory: string): boolean {
  return WORKSPACE_ROOT_PREFIX_PATTERN.test(directory);
}
// Unified, strictly O(1)-bounded left boundary for embedded Cloud Agent roots
// (both UUID and non-UUID). Accepts prose/punctuation/diff/mention delimiters,
// non-ASCII/box-drawing characters, ANSI SGR escapes, git diff `a/`/`b/` prefixes,
// compiler flags (`-I`, `-isystem`, `--root`), local URI schemes (`file://`,
// `file://<host>`, `vscode://file`, Vite `http://localhost:<port>/@fs`), and
// repeated leading slashes (`//workspace/...`), while preserving local parent
// paths (`/Users/.../workspace/...`, `/mnt/workspace/...`, `C:/.../workspace/...`)
// and external URLs (`https://github.com/.../workspace/...`).
// Strictly O(1)-bounded negative boundary for prefixed minted UUID roots
// (`agent_<uuid>`, `workspace_<uuid>`, `worktree_<uuid>`, `ses_<uuid>`, `sess_<uuid>`).
// Excludes local POSIX mount/home parents (`/Users/...`, `/home/...`, `/mnt/...`,
// including spaces like `My Project`), Windows drive paths (`C:/...`), and external
// non-localhost HTTP(S) URLs (`https://github.com/...`), while redacting every other
// wrapper (`${ROOT}`, `)/`, `!/`, `i/`, `w/`, NUL, ANSI, `cursor://`, `vscode-remote://`,
// `ssh://`, `http://localhost/...`, `/@fs`, etc.).
const MINTED_UUID_NEGATIVE_BOUNDARY =
  String.raw`(?<!(?:(?<![/:])|file:\/\/)\/(?:Users|home|Volumes|mnt|media|opt|var|tmp|srv|etc|private|root)(?:\/(?:[A-Za-z0-9._ -]|[^\x00-\x7f]){1,64}){0,4}|(?<![A-Za-z0-9._+-])[A-Za-z]:[\\/](?!\/)[^\r\n"'` +
  '`' +
  String.raw`<>&?#]{0,128}|https?:\/\/(?!localhost(?::\d{1,5})?(?:\/|$)|127\.0\.0\.1(?::\d{1,5})?(?:\/|$))[A-Za-z0-9._:-]{1,128}(?:\/[A-Za-z0-9._/-]{0,128})?)`;
const EMBEDDED_LEFT_BOUNDARY =
  String.raw`(?<=^|[\s"'` +
  '`' +
  String.raw`<>&?#=,;:(\[{|*+\-@$]|[^\x00-\x7f]|(?:^|[\s"'` +
  '`' +
  String.raw`<>&?#=,;:(\[{|*+\-@])\/|(?:^|[\s"'])[ab]|(?:^|[\s"'])--?[A-Za-z][A-Za-z0-9_-]{0,15}|\$[A-Za-z_][A-Za-z0-9_]{0,31}|\x1b\[[0-9;]*m|file:\/\/[A-Za-z0-9._-]{0,64}|vscode:\/\/file|https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d{1,5})?\/@fs|\/\/)`;
const EMBEDDED_WORKSPACE_SEGMENTS =
  String.raw`\/` +
  WORKSPACE_NAME_PATTERN.source +
  String.raw`\/(?!app\/)(?:(?!\.\.?\/)[^/\s"'` +
  '`' +
  String.raw`<>&?#\\]+\/){1,2}`;
// Match internal dots without consuming trailing sentence punctuation.
const EMBEDDED_ID_TAIL = String.raw`[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*`;
const EMBEDDED_MINTED_UUID_BRANCH =
  MINTED_UUID_NEGATIVE_BOUNDARY +
  EMBEDDED_WORKSPACE_SEGMENTS +
  String.raw`(?:sessions\/${CLOUD_AGENT_PATH_ID_PREFIX_PATTERN}${LOWERCASE_UUID_PATTERN}|worktrees\/${WORKTREE_ID_PREFIX_PATTERN}${LOWERCASE_UUID_PATTERN})`;
const EMBEDDED_DELIMITED_BRANCH =
  EMBEDDED_LEFT_BOUNDARY +
  EMBEDDED_WORKSPACE_SEGMENTS +
  String.raw`(?:sessions\/(?:${CLOUD_AGENT_PATH_ID_PREFIX_PATTERN}${EMBEDDED_ID_TAIL}|${LOWERCASE_UUID_PATTERN})|worktrees\/${WORKTREE_ID_PREFIX_PATTERN}${EMBEDDED_ID_TAIL})`;
const EMBEDDED_CLOUD_AGENT_ROOT_PATTERN = new RegExp(
  `${EMBEDDED_MINTED_UUID_BRANCH}|${EMBEDDED_DELIMITED_BRANCH}`,
  'gi'
);
const NON_CANONICAL_SEPARATOR_PATTERN = /\/\.{0,2}\//;
// Ends at a URI delimiter too, so plain paths never swallow query or fragment suffixes.
const PATH_TOKEN_PATTERN = /\/[^\s"'`<>&?#]*/g;
// Keeps `scheme://authority` attached during non-canonical and percent-decoded normalization.
const SCHEME_OR_PATH_TOKEN_PATTERN =
  /(?:(?:file|vscode|https?):\/\/[^\s"'`<>&?#]*|\/[^\s"'`<>&?#]*)/gi;
const SCHEME_OR_ENCODED_PATH_TOKEN_PATTERN =
  /(?:(?:file|vscode|https?):\/\/[^\s"'`<>&?#]*|(?:\/|%2F)[^\s"'`<>&?#]*)/gi;
const SCHEME_AUTHORITY_PREFIX_PATTERN = /^(?:file|vscode|https?):\/\/[^/]*/i;
const ENCODED_PATH_PATTERN = /%[0-9a-f]{2}/i;
// Ends at a URI delimiter too, so one query parameter is one token.
const ENCODED_PATH_TOKEN_PATTERN = /(?:\/|%2F)[^\s"'`<>&?#]*/gi;

function safeDecodePercent(token: string): string {
  return token.replace(/(?:%[0-9a-f]{2})+/gi, sequence => {
    // Decode valid UTF-8 sequences and ASCII escapes (such as %2F next to %FF) while
    // keeping malformed bytes verbatim so invalid escapes cannot mask path separators.
    // The lead byte gives the expected sequence length, so malformed runs never throw.
    let decoded = '';
    for (let i = 0; i < sequence.length; i += 3) {
      const byte = Number.parseInt(sequence.slice(i + 1, i + 3), 16);
      if (byte <= 0x7f) {
        decoded += String.fromCharCode(byte);
        continue;
      }
      let length: number;
      let secondMin = 0x80;
      let secondMax = 0xbf;
      if (byte >= 0xc2 && byte <= 0xdf) {
        length = 2;
      } else if (byte >= 0xe0 && byte <= 0xef) {
        length = 3;
        if (byte === 0xe0) secondMin = 0xa0;
        else if (byte === 0xed) secondMax = 0x9f;
      } else if (byte >= 0xf0 && byte <= 0xf4) {
        length = 4;
        if (byte === 0xf0) secondMin = 0x90;
        else if (byte === 0xf4) secondMax = 0x8f;
      } else {
        decoded += sequence.slice(i, i + 3);
        continue;
      }
      if (i + length * 3 > sequence.length) {
        decoded += sequence.slice(i, i + 3);
        continue;
      }
      let codePoint = length === 2 ? byte & 0x1f : length === 3 ? byte & 0x0f : byte & 0x07;
      let valid = true;
      for (let offset = 1; offset < length; offset++) {
        const continuation = Number.parseInt(
          sequence.slice(i + offset * 3 + 1, i + offset * 3 + 3),
          16
        );
        if (
          continuation < (offset === 1 ? secondMin : 0x80) ||
          continuation > (offset === 1 ? secondMax : 0xbf)
        ) {
          valid = false;
          break;
        }
        codePoint = (codePoint << 6) | (continuation & 0x3f);
      }
      if (!valid) {
        decoded += sequence.slice(i, i + 3);
        continue;
      }
      decoded += String.fromCodePoint(codePoint);
      i += (length - 1) * 3;
    }
    return decoded;
  });
}

/** Whether text names a private workspace marker, including a percent-encoded spelling. */
function hasPrivateMarker(text: string, pattern: RegExp): boolean {
  if (pattern.test(text)) return true;
  return text.includes('%') && pattern.test(safeDecodePercent(text));
}

const RAW_SUFFIX_PATTERN = new RegExp(
  `(?:${WORKTREE_ID_PREFIX_PATTERN}[A-Za-z0-9._-]+|sessions\\/[A-Za-z0-9._-]+)((?:\\/[^/]*)*)$`,
  'i'
);
const UNSAFE_RAW_SUFFIX_PATTERN = /(?:^|\/)(?:\.\.?)(?:\/|$)|%2e|%2f/i;

function replacePathToken(
  token: string,
  shouldRedact: (text: string) => boolean,
  replace: (canonical: string) => string,
  skipCanonical = false
): string {
  if (!shouldRedact(token)) return token;
  const prefix = SCHEME_AUTHORITY_PREFIX_PATTERN.exec(token)?.[0] ?? '';
  const canonical = prefix + canonicalPath(token.slice(prefix.length));
  if (skipCanonical && canonical === token) return token;
  const replaced = replace(canonical);
  return replaced === canonical ? token : replaced;
}

function replaceEncodedPathToken(token: string, replace: (canonical: string) => string): string {
  const prefix = SCHEME_AUTHORITY_PREFIX_PATTERN.exec(token)?.[0] ?? '';
  const pathPart = token.slice(prefix.length);
  const isMixed = prefix.length > 0 || pathPart.includes('/');
  const canonical = prefix + canonicalPath(safeDecodePercent(pathPart));
  const replaced = replace(canonical);
  if (replaced === canonical) return token;
  if (!isMixed) return replaced.replace(/[^\p{Cs}]+/gu, run => encodeURIComponent(run));
  // Preserve original percent-encoding on a clean suffix after the matched workspace segment.
  const rawSuffix = RAW_SUFFIX_PATTERN.exec(pathPart)?.[1];
  if (rawSuffix && !UNSAFE_RAW_SUFFIX_PATTERN.test(rawSuffix)) {
    const decodedSuffix = safeDecodePercent(rawSuffix);
    if (replaced.endsWith(decodedSuffix))
      return replaced.slice(0, replaced.length - decodedSuffix.length) + rawSuffix;
  }
  return replaced;
}

/** Resolves `//`, `/./` and `/../` in one path. Leading slashes stay: they may end a URI scheme. */
function canonicalPath(path: string): string {
  const leading = /^\/+/.exec(path)?.[0] ?? '';
  const segments: string[] = [];
  const parts = path.slice(leading.length).split('/');
  for (const [index, part] of parts.entries()) {
    if (part === '..') segments.pop();
    else if (part !== '.' && (part !== '' || index === parts.length - 1)) segments.push(part);
  }
  return leading + segments.join('/');
}

function isPrivateWorktreeDirectory(directory: unknown): directory is string {
  return typeof directory === 'string' && PRIVATE_WORKTREE_DIRECTORY_PATTERN.test(directory);
}

function isPublicSharePrivateWorkspaceDirectory(directory: unknown): directory is string {
  return (
    typeof directory === 'string' &&
    (PRIVATE_WORKTREE_DIRECTORY_PATTERN.test(directory) ||
      PRIVATE_CLOUD_AGENT_DIRECTORY_PATTERN.test(directory))
  );
}

function foldCodeUnit(code: number): number {
  if (code < 128) {
    return code >= 97 && code <= 122 ? code - 32 : code;
  }
  // Match ECMA-262 non-Unicode RegExp Canonicalize: uppercase a single code
  // unit, never fold non-ASCII into ASCII, and leave multi-unit mappings alone.
  const character = String.fromCharCode(code);
  const upper = character.toUpperCase();
  if (upper.length !== 1) return code;
  const mapped = upper.charCodeAt(0);
  return mapped < 128 ? code : mapped;
}

export const PUBLIC_WORKSPACE_PROJECTOR_CACHE_MAX_ENTRIES = 64;
export const PUBLIC_WORKSPACE_PROJECTOR_CACHE_MAX_KEY_CHARS = 64 * 1024;
export const PUBLIC_WORKSPACE_PROJECTOR_CACHE_TTL_MS = 5 * 60 * 1000;

export interface PublicWorkspaceProjectorWorkStats {
  entries: number;
  retainedChars: number;
  hits: number;
  misses: number;
  evictions: number;
  expirations: number;
  bypasses: number;
  matcherConstructions: number;
}

interface CachedWorkspaceTextProjector {
  projector: (text: string) => string;
  createdAt: number;
  retainedChars: number;
}

const cachedWorkspaceTextProjectors = new Map<string, CachedWorkspaceTextProjector>();
let cachedWorkspaceTextProjectorChars = 0;
const workspaceProjectorWorkStats = {
  hits: 0,
  misses: 0,
  evictions: 0,
  expirations: 0,
  bypasses: 0,
  matcherConstructions: 0,
};

function invalidateCachedWorkspaceTextProjector(key: string): void {
  const entry = cachedWorkspaceTextProjectors.get(key);
  if (entry === undefined) return;
  cachedWorkspaceTextProjectors.delete(key);
  cachedWorkspaceTextProjectorChars -= entry.retainedChars;
}

function evictOldestCachedWorkspaceTextProjector(): void {
  const oldest = cachedWorkspaceTextProjectors.keys().next();
  if (oldest.done) return;
  invalidateCachedWorkspaceTextProjector(oldest.value);
  workspaceProjectorWorkStats.evictions += 1;
}

export function clearPublicWorkspaceProjectorCache(): void {
  for (const key of cachedWorkspaceTextProjectors.keys()) {
    invalidateCachedWorkspaceTextProjector(key);
  }
  cachedWorkspaceTextProjectorChars = 0;
}

export function getPublicWorkspaceProjectorWorkStats(): PublicWorkspaceProjectorWorkStats {
  return {
    ...workspaceProjectorWorkStats,
    entries: cachedWorkspaceTextProjectors.size,
    retainedChars: cachedWorkspaceTextProjectorChars,
  };
}

function snapshotWorkspaceProjectorInputs(
  directories: readonly string[],
  publicDirectory: string
): { snapshot: string[]; cacheKey: string } {
  const length = directories.length;
  const snapshot = new Array<string>(length);
  let cacheKey = `${publicDirectory.length}:${publicDirectory}`;
  for (let index = 0; index < length; index += 1) {
    const directory = directories[index];
    if (directory === undefined) {
      throw new TypeError('Workspace directory at index is missing');
    }
    snapshot[index] = directory;
    cacheKey += `|${directory.length}:${directory}`;
  }
  return { snapshot, cacheKey };
}

function buildPrivateWorkspaceTextProjector(
  directories: readonly string[],
  publicDirectory: string
): (text: string) => string {
  const replace = createPrivateWorktreeMatcher(directories, publicDirectory);
  let replaceEncoded: ((text: string) => string) | undefined;
  const getReplaceEncoded = (): ((text: string) => string) => {
    if (replaceEncoded === undefined) {
      replaceEncoded = createPrivateWorktreeMatcher(
        directories.map(directory => directory.replaceAll('/', '%2F')),
        publicDirectory.replaceAll('/', '%2F')
      );
    }
    return replaceEncoded;
  };
  let minimumLength = Number.POSITIVE_INFINITY;
  let hasWorktree = false;
  let hasSession = false;
  for (const directory of directories) {
    if (directory.length < minimumLength) minimumLength = directory.length;
    if (WORKTREE_MARKER_PATTERN.test(directory)) hasWorktree = true;
    if (SESSION_MARKER_PATTERN.test(directory)) hasSession = true;
  }
  const namePattern =
    hasWorktree && hasSession
      ? BOTH_NAMES_PATTERN
      : hasSession
        ? SESSION_NAME_PATTERN
        : WORKTREE_NAME_PATTERN;
  const markerPattern =
    hasWorktree && hasSession
      ? BOTH_MARKERS_PATTERN
      : hasSession
        ? SESSION_MARKER_PATTERN
        : WORKTREE_MARKER_PATTERN;

  return text => {
    // Every spelling is at least as long as the directory and names its workspace kind.
    if (text.length < minimumLength || !hasPrivateMarker(text, namePattern)) return text;
    let projected = markerPattern.test(text) ? replace(text) : text;
    if (projected.includes('%')) projected = getReplaceEncoded()(projected);
    if (!hasPrivateMarker(projected, namePattern)) return projected;
    if (NON_CANONICAL_SEPARATOR_PATTERN.test(projected)) {
      projected = projected.replace(PATH_TOKEN_PATTERN, token =>
        replacePathToken(token, candidate => hasPrivateMarker(candidate, namePattern), replace)
      );
    }
    if (!ENCODED_PATH_PATTERN.test(projected)) return projected;
    return projected.replace(ENCODED_PATH_TOKEN_PATTERN, token => {
      if (!ENCODED_PATH_PATTERN.test(token)) return token;
      return replaceEncodedPathToken(token, replace);
    });
  };
}

function createPrivateWorktreeMatcher(
  directories: readonly string[],
  publicDirectory: string
): (text: string) => string {
  workspaceProjectorWorkStats.matcherConstructions += 1;
  // Build a case-folded Aho-Corasick automaton over reversed directories.
  // Scanning the text backwards gives the longest directory starting at each
  // position, so the forward pass can choose leftmost-longest matches without
  // enumerating overlapping suffix matches. Transitions use a single-edge fast
  // path and Maps for branching nodes, keeping lookups O(1) even when metadata
  // creates a high out-degree node.
  const firstCode: number[] = [-1];
  const firstTarget: number[] = [-1];
  const branchMaps: (Map<number, number> | undefined)[] = [undefined];
  const ownLengths: number[] = [0];
  const failure: number[] = [0];
  const dictionaryLink: number[] = [-1];

  const addNode = (): number => {
    const id = firstCode.length;
    firstCode.push(-1);
    firstTarget.push(-1);
    branchMaps.push(undefined);
    ownLengths.push(0);
    failure.push(0);
    dictionaryLink.push(-1);
    return id;
  };

  const findChild = (node: number, code: number): number => {
    const branch = branchMaps[node];
    if (branch !== undefined) return branch.get(code) ?? -1;
    return firstCode[node] === code ? (firstTarget[node] ?? -1) : -1;
  };

  const addChild = (node: number, code: number, child: number): void => {
    const branch = branchMaps[node];
    if (branch !== undefined) {
      branch.set(code, child);
      return;
    }
    const existingCode = firstCode[node] ?? -1;
    if (existingCode === -1) {
      firstCode[node] = code;
      firstTarget[node] = child;
      return;
    }
    const map = new Map<number, number>();
    map.set(existingCode, firstTarget[node] ?? -1);
    map.set(code, child);
    branchMaps[node] = map;
  };

  for (const directory of directories) {
    const length = directory.length;
    let node = 0;
    for (let index = length - 1; index >= 0; index -= 1) {
      const code = foldCodeUnit(directory.charCodeAt(index));
      let next = findChild(node, code);
      if (next === -1) {
        next = addNode();
        addChild(node, code, next);
      }
      node = next;
    }
    if (length > (ownLengths[node] ?? 0)) ownLengths[node] = length;
  }

  const queue: number[] = [];
  const rootBranch = branchMaps[0];
  if (rootBranch !== undefined) {
    for (const child of rootBranch.values()) {
      failure[child] = 0;
      dictionaryLink[child] = -1;
      queue.push(child);
    }
  } else {
    const rootTarget = firstTarget[0] ?? -1;
    if (rootTarget !== -1) {
      failure[rootTarget] = 0;
      dictionaryLink[rootTarget] = -1;
      queue.push(rootTarget);
    }
  }

  const linkChild = (node: number, code: number, child: number): void => {
    let fallback = failure[node] ?? 0;
    let target = findChild(fallback, code);
    while (fallback !== 0 && target === -1) {
      fallback = failure[fallback] ?? 0;
      target = findChild(fallback, code);
    }
    const suffix = target !== -1 && target !== child ? target : 0;
    failure[child] = suffix;
    dictionaryLink[child] = (ownLengths[suffix] ?? 0) > 0 ? suffix : (dictionaryLink[suffix] ?? -1);
    queue.push(child);
  };

  for (let head = 0; head < queue.length; head += 1) {
    const node = queue[head];
    if (node === undefined) continue;
    const branch = branchMaps[node];
    if (branch !== undefined) {
      for (const [code, child] of branch) linkChild(node, code, child);
    } else {
      const code = firstCode[node] ?? -1;
      const child = firstTarget[node] ?? -1;
      if (code !== -1 && child !== -1) linkChild(node, code, child);
    }
  }

  return (text: string) => {
    const length = text.length;
    const matchLengths = new Int32Array(length);
    let state = 0;
    for (let index = length - 1; index >= 0; index -= 1) {
      const code = foldCodeUnit(text.charCodeAt(index));
      let next = findChild(state, code);
      while (state !== 0 && next === -1) {
        state = failure[state] ?? 0;
        next = findChild(state, code);
      }
      state = next === -1 ? 0 : next;
      let matchLength = ownLengths[state] ?? 0;
      if (matchLength === 0) {
        const terminal = dictionaryLink[state] ?? -1;
        if (terminal !== -1) matchLength = ownLengths[terminal] ?? 0;
      }
      if (matchLength > 0) matchLengths[index] = matchLength;
    }

    let output = '';
    let sliceStart = 0;
    let cursor = 0;
    while (cursor < length) {
      const matchLength = matchLengths[cursor] ?? 0;
      if (matchLength === 0) {
        cursor += 1;
        continue;
      }
      output += text.slice(sliceStart, cursor) + publicDirectory;
      cursor += matchLength;
      sliceStart = cursor;
    }
    return sliceStart === 0 ? text : output + text.slice(sliceStart);
  };
}

/** Projects one string: the path as written, then its URI-encoded and non-canonical spellings. */
export function createPrivateWorkspaceTextProjector(
  directories: readonly string[],
  publicDirectory: string
): (text: string) => string {
  const { snapshot, cacheKey } = snapshotWorkspaceProjectorInputs(directories, publicDirectory);
  const now = Date.now();
  const cached = cachedWorkspaceTextProjectors.get(cacheKey);
  if (cached !== undefined) {
    if (now - cached.createdAt < PUBLIC_WORKSPACE_PROJECTOR_CACHE_TTL_MS) {
      workspaceProjectorWorkStats.hits += 1;
      return cached.projector;
    }
    invalidateCachedWorkspaceTextProjector(cacheKey);
    workspaceProjectorWorkStats.expirations += 1;
  }
  workspaceProjectorWorkStats.misses += 1;
  const projector = buildPrivateWorkspaceTextProjector(snapshot, publicDirectory);
  if (cacheKey.length > PUBLIC_WORKSPACE_PROJECTOR_CACHE_MAX_KEY_CHARS) {
    workspaceProjectorWorkStats.bypasses += 1;
    return projector;
  }
  while (cachedWorkspaceTextProjectors.size >= PUBLIC_WORKSPACE_PROJECTOR_CACHE_MAX_ENTRIES) {
    evictOldestCachedWorkspaceTextProjector();
  }
  while (
    cachedWorkspaceTextProjectorChars + cacheKey.length >
      PUBLIC_WORKSPACE_PROJECTOR_CACHE_MAX_KEY_CHARS &&
    cachedWorkspaceTextProjectors.size > 0
  ) {
    evictOldestCachedWorkspaceTextProjector();
  }
  if (
    cachedWorkspaceTextProjectorChars + cacheKey.length >
    PUBLIC_WORKSPACE_PROJECTOR_CACHE_MAX_KEY_CHARS
  ) {
    workspaceProjectorWorkStats.bypasses += 1;
    return projector;
  }
  cachedWorkspaceTextProjectors.set(cacheKey, {
    projector,
    createdAt: now,
    retainedChars: cacheKey.length,
  });
  cachedWorkspaceTextProjectorChars += cacheKey.length;
  return projector;
}

/** Resolves renamed own keys in order, giving a name that is already taken a suffix. */
function resolveRenamedKeys(
  entries: readonly { key: string; name: string }[]
): string[] | undefined {
  if (entries.every(entry => entry.name === entry.key)) return undefined;
  const taken = new Set<string>();
  for (const { key, name } of entries) if (key === name) taken.add(key);
  const suffixes = new Map<string, number>();
  return entries.map(({ key, name }) => {
    let unique = name;
    if (key !== name) {
      let suffix = suffixes.get(name) ?? 1;
      while (taken.has(unique)) {
        suffix += 1;
        unique = `${name}#${suffix}`;
      }
      suffixes.set(name, suffix);
      taken.add(unique);
    }
    return unique;
  });
}

/** Renames own keys in place, keeping their order. A name that is already taken gets a suffix. */
function renameKeys(target: object, keys: readonly string[], replace: (text: string) => string) {
  const entries = keys.map(key => ({
    key,
    name: replace(key),
    value: Reflect.get(target, key) as unknown,
  }));
  const names = resolveRenamedKeys(entries);
  if (names === undefined) return;
  for (const key of keys) Reflect.deleteProperty(target, key);
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    if (entry === undefined) continue;
    // Defined, not assigned: `__proto__` can be an own key.
    Object.defineProperty(target, names[index] ?? entry.key, {
      value: entry.value,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }
}

function projectStrings(target: object, replace: (text: string) => string): void {
  if (Array.isArray(target)) {
    const items: unknown[] = target;
    for (let index = 0; index < items.length; index += 1) {
      const current = items[index];
      if (typeof current === 'string') {
        const replaced = replace(current);
        if (replaced !== current) items[index] = replaced;
      } else if (typeof current === 'object' && current !== null) {
        projectStrings(current, replace);
      }
    }
    return;
  }

  const keys = Object.keys(target);
  for (const key of keys) {
    const current = (target as Record<string, unknown>)[key];
    if (typeof current === 'string') {
      const replaced = replace(current);
      if (replaced !== current) (target as Record<string, unknown>)[key] = replaced;
    } else if (typeof current === 'object' && current !== null) {
      projectStrings(current, replace);
    }
  }
  renameKeys(target, keys, replace);
}

function isPlainJsonObject(value: object): boolean {
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function projectValueCopyOnWrite(current: unknown, replace: (text: string) => string): unknown {
  if (typeof current === 'string') return replace(current);
  if (typeof current === 'symbol' || typeof current === 'function') {
    // Preserve structuredClone's error for values that cannot be cloned as JSON.
    return structuredClone(current);
  }
  if (current === null || typeof current !== 'object') return current;
  if (Array.isArray(current)) {
    const items: readonly unknown[] = current;
    const length = items.length;
    let projected: unknown[] | undefined;
    for (let index = 0; index < length; index += 1) {
      const item = items[index];
      const next = projectValueCopyOnWrite(item, replace);
      if (next !== item) {
        if (projected === undefined) projected = current.slice();
        projected[index] = next;
      }
    }
    return projected ?? current;
  }
  if (!isPlainJsonObject(current)) {
    const cloned = structuredClone(current);
    projectStrings(cloned, replace);
    return cloned;
  }
  const record = current as Record<string, unknown>;
  const keys = Object.keys(record);
  const entries = keys.map(key => ({
    key,
    name: replace(key),
    value: projectValueCopyOnWrite(record[key], replace),
  }));
  const names = resolveRenamedKeys(entries);
  let changed = names !== undefined;
  if (!changed) {
    for (let index = 0; index < entries.length; index += 1) {
      const entry = entries[index];
      if (entry !== undefined && !Object.is(entry.value, record[entry.key])) {
        changed = true;
        break;
      }
    }
  }
  if (!changed) return current;
  const projected: Record<string, unknown> = {};
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    if (entry === undefined) continue;
    // Defined, not assigned: `__proto__` can be an own key.
    Object.defineProperty(projected, names?.[index] ?? entry.key, {
      value: entry.value,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }
  return projected;
}

function collectDirectoriesByPredicate(
  metadata: readonly unknown[],
  predicate: (directory: unknown) => directory is string,
  target: Set<string>
): Set<string> {
  const addDirectory = (directory: unknown) => {
    if (predicate(directory)) target.add(directory);
  };

  for (const info of metadata) {
    if (typeof info !== 'object' || info === null) continue;
    if ('directory' in info) addDirectory(info.directory);
    if (
      'role' in info &&
      info.role === 'assistant' &&
      'path' in info &&
      typeof info.path === 'object' &&
      info.path !== null
    ) {
      if ('cwd' in info.path) addDirectory(info.path.cwd);
      if ('root' in info.path) addDirectory(info.path.root);
    }
  }

  return target;
}

export function collectPublicShareWorkspaceDirectories(
  metadata: readonly unknown[],
  target: Set<string> = new Set<string>()
): Set<string> {
  return collectDirectoriesByPredicate(metadata, isPublicSharePrivateWorkspaceDirectory, target);
}

export function projectPrivateWorkspaceObject<T extends object>(
  value: T,
  replace: (text: string) => string
): T {
  return projectValueCopyOnWrite(value, replace) as T;
}

export function projectPrivateWorktreePaths<T extends object>(
  value: T,
  metadata: readonly unknown[],
  publicDirectory: string
): T {
  const privateDirectories = collectDirectoriesByPredicate(
    metadata,
    isPrivateWorktreeDirectory,
    new Set<string>()
  );
  const projected = structuredClone(value);
  if (privateDirectories.size === 0) return projected;

  // The directory set is complete before the walk: build the matcher once and
  // reuse it while projecting every candidate string.
  projectStrings(
    projected,
    createPrivateWorkspaceTextProjector([...privateDirectories], publicDirectory)
  );
  return projected;
}

/**
 * Statelessly scrubs recognized private Cloud Agent workspace roots
 * (`/workspace/<user>/...` and `/workspace/<org>/<user>/...` for `sessions` and
 * `worktrees`) from one public-share string, including non-canonical and
 * percent-encoded spellings. Leaves `/workspace/app` and non-Cloud-Agent paths
 * unchanged.
 */
function redactEmbeddedCloudAgentSharePaths(text: string, publicDirectory: string): string {
  if (
    !hasPrivateMarker(text, WORKSPACE_NAME_PATTERN) ||
    !hasPrivateMarker(text, BOTH_NAMES_PATTERN)
  ) {
    return text;
  }
  const literalPublicDirectory = () => publicDirectory;
  const replaceRoot = (canonical: string) =>
    canonical.replace(EMBEDDED_CLOUD_AGENT_ROOT_PATTERN, literalPublicDirectory);
  let projected = text.replace(EMBEDDED_CLOUD_AGENT_ROOT_PATTERN, literalPublicDirectory);
  if (
    !hasPrivateMarker(projected, WORKSPACE_NAME_PATTERN) ||
    !hasPrivateMarker(projected, BOTH_NAMES_PATTERN)
  ) {
    return projected;
  }
  if (NON_CANONICAL_SEPARATOR_PATTERN.test(projected)) {
    projected = projected.replace(SCHEME_OR_PATH_TOKEN_PATTERN, token =>
      replacePathToken(
        token,
        candidate =>
          hasPrivateMarker(candidate, WORKSPACE_NAME_PATTERN) &&
          hasPrivateMarker(candidate, BOTH_NAMES_PATTERN),
        replaceRoot,
        true
      )
    );
  }
  if (!ENCODED_PATH_PATTERN.test(projected)) return projected;
  // Project standalone percent-encoded path segments (e.g. `?path=%2Fworkspace%2F...`
  // or `https://host/%2Fworkspace%2F...`) without swallowing surrounding URL/local
  // parent context (`acme%2Fworkspace`) or trailing unencoded punctuation (`,`, `;`, `=`).
  projected = projected.replace(/(?<=^|[\s"'`<>&?#=,;:([{|*/])%2F[^\s"'`<>&?#/,;=]*/gi, token =>
    replaceEncodedPathToken(token, replaceRoot)
  );
  if (
    !ENCODED_PATH_PATTERN.test(projected) ||
    !hasPrivateMarker(projected, WORKSPACE_NAME_PATTERN) ||
    !hasPrivateMarker(projected, BOTH_NAMES_PATTERN)
  ) {
    return projected;
  }
  return projected.replace(SCHEME_OR_ENCODED_PATH_TOKEN_PATTERN, token => {
    if (!ENCODED_PATH_PATTERN.test(token)) return token;
    return replaceEncodedPathToken(token, replaceRoot);
  });
}

/**
 * Builds a public-share text projector that redacts both metadata-discovered
 * private directories and any embedded Cloud Agent workspace root regardless of
 * item arrival order.
 */
export function createPublicShareTextProjector(
  directories: readonly string[],
  publicDirectory: string = PUBLIC_SHARED_WORKSPACE_DIRECTORY
): (text: string) => string {
  const replaceCollected =
    directories.length > 0
      ? createPrivateWorkspaceTextProjector(directories, publicDirectory)
      : undefined;
  return text => {
    const afterCollected = replaceCollected ? replaceCollected(text) : text;
    return redactEmbeddedCloudAgentSharePaths(afterCollected, publicDirectory);
  };
}

/**
 * A share is public, so private Cloud Agent workspace directories (both worktree
 * and per-session paths) are replaced with a fixed public path everywhere the
 * snapshot names them.
 */
export function projectPublicSharedSnapshot<
  T extends { info?: unknown; messages?: ReadonlyArray<{ info?: unknown }> },
>(snapshot: T, extraMetadata: readonly unknown[] = []): T {
  const metadata: unknown[] = [
    snapshot.info,
    ...extraMetadata,
    ...(snapshot.messages ?? []).map(message => message.info),
  ];
  const privateDirectories = collectPublicShareWorkspaceDirectories(metadata);
  const replace = createPublicShareTextProjector(
    [...privateDirectories],
    PUBLIC_SHARED_WORKSPACE_DIRECTORY
  );
  return projectValueCopyOnWrite(snapshot, replace) as T;
}
