import {
  CLOUD_AGENT_PATH_ID_PREFIX_PATTERN,
  CLOUD_AGENT_WORKSPACE_KIND_PATTERN,
  LOWERCASE_UUID_PATTERN,
  WORKTREE_ID_PREFIX_PATTERN,
} from './cloud-agent-ids';

const KNOWN_PATH_ROOT_PATTERN = new RegExp(
  String.raw`^\/workspace\/(?:(?:[^/]+\/){1,2}` +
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
  String.raw`^\/(?!workspace\/app\/).*\/worktrees\/${WORKTREE_ID_PREFIX_PATTERN}${LOWERCASE_UUID_PATTERN}$`,
  'i'
);
const PRIVATE_CLOUD_AGENT_DIRECTORY_PATTERN = new RegExp(
  String.raw`^\/workspace\/(?!app\/)(?:(?!\.\.?\/)[^/]+\/){1,2}(?:sessions\/(?!\.\.?$)[A-Za-z0-9._-]+|worktrees\/${WORKTREE_ID_PREFIX_PATTERN}(?!\.\.?$)[A-Za-z0-9._-]+)$`,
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

const WORKTREE_NAME_PATTERN = /worktree_/i;
const SESSION_NAME_PATTERN = /sessions/i;
const BOTH_NAMES_PATTERN = /worktree_|sessions/i;
const WORKSPACE_NAME_PATTERN = /workspace/i;
// Left boundary allows prose/punctuation delimiters, URI schemes (`file://`,
// `file://localhost`, `vscode://file`, `//`), git diff `a/`/`b/` prefixes,
// short compiler flags (`-I`), and ANSI SGR color escapes, while rejecting
// ordinary parent path segments such as `/Users/alice/workspace/...` or
// `https://github.com/acme/workspace/...`.
// For minted prefixed UUID roots (`agent_<uuid>`, `workspace_<uuid>`,
// `worktree_<uuid>`, `ses_<uuid>`, `sess_<uuid>`), exclude only ordinary local
// parent paths (`/Users/alice/workspace/...`) and non-`@fs` HTTP(S) URLs
// (`https://github.com/acme/workspace/...`) so diff markers (`+`/`-`/`a/`),
// compiler flags (`-isystem`), file mentions (`@`), `$ROOT`, box-drawing chars,
// URIs (`file://sandbox-1`, `vscode://file`, `/@fs`), and CJK text all redact.
// Bounded lookbehind (strictly O(1) per candidate) excludes ordinary local parent
// paths (`/Users/alice/workspace/...`) and non-`@fs` HTTP(S) URLs
// (`https://github.com/acme/workspace/...`).
const MINTED_UUID_NEGATIVE_BOUNDARY = String.raw`(?<!(?<![/:])\/[A-Za-z0-9._-]{1,64}\/[A-Za-z0-9._-]{1,64}|(?:https?:)?\/\/[A-Za-z0-9._:-]{1,128}\/(?!@fs(?:\/|$))[A-Za-z0-9._/-]{1,128})`;
// For short non-UUID ids and bare UUIDs, require a clear root/prose/URI boundary
// (including `//workspace/...` where one leading `/` precedes `/workspace/`).
const EMBEDDED_LEFT_BOUNDARY =
  String.raw`(?<=^|[\s"'` +
  '`' +
  String.raw`<>&?#=,;:(\[{|*]|(?:^|[\s"'` +
  '`' +
  String.raw`<>&?#=,;:(\[{|*])\/|(?:^|\s)[ab]|(?:^|\s)-[A-Za-z]|\x1b\[[0-9;]*m|file:\/\/(?:localhost)?|vscode:\/\/file|\/\/)`;
const EMBEDDED_WORKSPACE_SEGMENTS =
  String.raw`\/workspace\/(?!app\/)(?:(?!\.\.?\/)[^/\s"'` + '`' + String.raw`<>&?#\\]+\/){1,2}`;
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

function createPrivateWorktreeMatcher(
  directories: readonly string[],
  publicDirectory: string
): (text: string) => string {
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
  const replace = createPrivateWorktreeMatcher(directories, publicDirectory);
  const replaceEncoded = createPrivateWorktreeMatcher(
    directories.map(directory => directory.replaceAll('/', '%2F')),
    publicDirectory.replaceAll('/', '%2F')
  );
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
    if (projected.includes('%')) projected = replaceEncoded(projected);
    if (!hasPrivateMarker(projected, namePattern)) return projected;
    if (NON_CANONICAL_SEPARATOR_PATTERN.test(projected)) {
      projected = projected.replace(PATH_TOKEN_PATTERN, token => {
        if (!hasPrivateMarker(token, namePattern)) return token;
        const canonical = canonicalPath(token);
        const replaced = replace(canonical);
        return replaced === canonical ? token : replaced;
      });
    }
    if (!ENCODED_PATH_PATTERN.test(projected)) return projected;
    return projected.replace(ENCODED_PATH_TOKEN_PATTERN, token => {
      if (!ENCODED_PATH_PATTERN.test(token)) return token;
      const isMixed = token.includes('/');
      const decoded = safeDecodePercent(token);
      const canonical = canonicalPath(decoded);
      const replaced = replace(canonical);
      if (replaced === canonical) return token;
      if (isMixed) {
        // Preserve original percent-encoding on a clean suffix after the matched workspace segment.
        const rawMatch =
          /(?:worktree_[A-Za-z0-9._-]+|sessions\/[A-Za-z0-9._-]+)((?:\/[^/]*)*)$/i.exec(token);
        const rawSuffix = rawMatch?.[1];
        if (rawSuffix && !/(?:^|\/)(?:\.\.?)(?:\/|$)|%2e|%2f/i.test(rawSuffix)) {
          const decodedSuffix = safeDecodePercent(rawSuffix);
          if (replaced.endsWith(decodedSuffix))
            return replaced.slice(0, replaced.length - decodedSuffix.length) + rawSuffix;
        }
        return replaced;
      }
      // Encode only well-formed runs so an unpaired UTF-16 surrogate never throws URIError.
      return replaced.replace(/[^\p{Cs}]+/gu, run => encodeURIComponent(run));
    });
  };
}

/** Renames own keys in place, keeping their order. A name that is already taken gets a suffix. */
function renameKeys(target: object, keys: readonly string[], replace: (text: string) => string) {
  const entries = keys.map(key => ({
    key,
    name: replace(key),
    value: Reflect.get(target, key) as unknown,
  }));
  if (entries.every(entry => entry.name === entry.key)) return;
  const taken = new Set<string>();
  for (const { key, name } of entries) if (key === name) taken.add(key);
  const suffixes = new Map<string, number>();
  for (const key of keys) Reflect.deleteProperty(target, key);
  for (const { key, name, value } of entries) {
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
    // Defined, not assigned: `__proto__` can be an own key.
    Object.defineProperty(target, unique, {
      value,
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
  const projected = structuredClone(value);
  projectStrings(projected, replace);
  return projected;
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
  let projected = text.replace(EMBEDDED_CLOUD_AGENT_ROOT_PATTERN, literalPublicDirectory);
  if (
    !hasPrivateMarker(projected, WORKSPACE_NAME_PATTERN) ||
    !hasPrivateMarker(projected, BOTH_NAMES_PATTERN)
  ) {
    return projected;
  }
  if (NON_CANONICAL_SEPARATOR_PATTERN.test(projected)) {
    projected = projected.replace(PATH_TOKEN_PATTERN, token => {
      if (
        !hasPrivateMarker(token, WORKSPACE_NAME_PATTERN) ||
        !hasPrivateMarker(token, BOTH_NAMES_PATTERN)
      ) {
        return token;
      }
      const canonical = canonicalPath(token);
      if (canonical === token) return token;
      const replaced = canonical.replace(EMBEDDED_CLOUD_AGENT_ROOT_PATTERN, literalPublicDirectory);
      return replaced === canonical ? token : replaced;
    });
  }
  if (!ENCODED_PATH_PATTERN.test(projected)) return projected;
  // Project purely percent-encoded path segments (e.g. `https://host/%2Fworkspace%2F...`)
  // before mixed tokens so an outer URL's literal `/` does not swallow `%2Fworkspace`.
  projected = projected.replace(/%2F[^\s"'`<>&?#/]*/gi, token => {
    const decoded = safeDecodePercent(token);
    const canonical = canonicalPath(decoded);
    const replaced = canonical.replace(EMBEDDED_CLOUD_AGENT_ROOT_PATTERN, literalPublicDirectory);
    if (replaced === canonical) return token;
    return replaced.replace(/[^\p{Cs}]+/gu, run => encodeURIComponent(run));
  });
  if (
    !ENCODED_PATH_PATTERN.test(projected) ||
    !hasPrivateMarker(projected, WORKSPACE_NAME_PATTERN) ||
    !hasPrivateMarker(projected, BOTH_NAMES_PATTERN)
  ) {
    return projected;
  }
  return projected.replace(ENCODED_PATH_TOKEN_PATTERN, token => {
    if (!ENCODED_PATH_PATTERN.test(token)) return token;
    const isMixed = token.includes('/');
    const decoded = safeDecodePercent(token);
    const canonical = canonicalPath(decoded);
    const replaced = canonical.replace(EMBEDDED_CLOUD_AGENT_ROOT_PATTERN, literalPublicDirectory);
    if (replaced === canonical) return token;
    if (isMixed) {
      const rawMatch =
        /(?:worktree_[A-Za-z0-9._-]+|sessions\/[A-Za-z0-9._-]+)((?:\/[^/]*)*)$/i.exec(token);
      const rawSuffix = rawMatch?.[1];
      if (rawSuffix && !/(?:^|\/)(?:\.\.?)(?:\/|$)|%2e|%2f/i.test(rawSuffix)) {
        const decodedSuffix = safeDecodePercent(rawSuffix);
        if (replaced.endsWith(decodedSuffix)) {
          return replaced.slice(0, replaced.length - decodedSuffix.length) + rawSuffix;
        }
      }
      return replaced;
    }
    return replaced.replace(/[^\p{Cs}]+/gu, run => encodeURIComponent(run));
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
  const projected = structuredClone(snapshot);
  projectStrings(
    projected,
    createPublicShareTextProjector([...privateDirectories], PUBLIC_SHARED_WORKSPACE_DIRECTORY)
  );
  return projected;
}
