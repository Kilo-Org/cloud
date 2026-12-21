import {
  CLOUD_AGENT_PATH_ID_PREFIX_PATTERN,
  CLOUD_AGENT_WORKSPACE_KIND_PATTERN,
} from './cloud-agent-ids';
import { LOWERCASE_UUID_PATTERN, WORKTREE_ID_PREFIX_PATTERN } from './kilo-session-id';

const KNOWN_PATH_ROOT_PATTERN = new RegExp(
  String.raw`^\/workspace\/(?:(?:[^/]+\/){1,2}` +
    CLOUD_AGENT_WORKSPACE_KIND_PATTERN +
    String.raw`\/` +
    CLOUD_AGENT_PATH_ID_PREFIX_PATTERN +
    String.raw`[^/]+|app)(?=\/|$)`
);

export function projectKnownCloudAgentPath(
  path: string,
  publicDirectory: string
): string | undefined {
  const root = KNOWN_PATH_ROOT_PATTERN.exec(path)?.[0];
  if (!root || path.split('/').includes('..')) return undefined;
  return publicDirectory + path.slice(root.length);
}

const PRIVATE_DIRECTORY_PATTERN = new RegExp(
  String.raw`^\/.*\/worktrees\/${WORKTREE_ID_PREFIX_PATTERN}${LOWERCASE_UUID_PATTERN}$`,
  'i'
);
const WORKTREE_MARKER_PATTERN = new RegExp(
  String.raw`\/worktrees\/${WORKTREE_ID_PREFIX_PATTERN}`,
  'i'
);

function isPrivateWorktreeDirectory(directory: unknown): directory is string {
  return typeof directory === 'string' && PRIVATE_DIRECTORY_PATTERN.test(directory);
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

function projectStrings(
  target: object,
  replace: (text: string) => string,
  minimumLength: number
): void {
  if (Array.isArray(target)) {
    const items: unknown[] = target;
    for (let index = 0; index < items.length; index += 1) {
      const current = items[index];
      if (typeof current === 'string') {
        if (current.length < minimumLength || !WORKTREE_MARKER_PATTERN.test(current)) continue;
        const replaced = replace(current);
        if (replaced !== current) items[index] = replaced;
      } else if (typeof current === 'object' && current !== null) {
        projectStrings(current, replace, minimumLength);
      }
    }
    return;
  }

  for (const key in target) {
    if (!Object.hasOwn(target, key)) continue;
    const current = (target as Record<string, unknown>)[key];
    if (typeof current === 'string') {
      if (current.length < minimumLength || !WORKTREE_MARKER_PATTERN.test(current)) continue;
      const replaced = replace(current);
      if (replaced !== current) (target as Record<string, unknown>)[key] = replaced;
    } else if (typeof current === 'object' && current !== null) {
      projectStrings(current, replace, minimumLength);
    }
  }
}

export function projectPrivateWorktreePaths<T extends object>(
  value: T,
  metadata: readonly unknown[],
  publicDirectory: string
): T {
  const privateDirectories = new Set<string>();
  const addDirectory = (directory: unknown) => {
    if (isPrivateWorktreeDirectory(directory)) privateDirectories.add(directory);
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

  const projected = structuredClone(value);
  if (privateDirectories.size === 0) return projected;

  // The directory set is complete before the walk: build the matcher once and
  // reuse it while projecting every candidate string.
  const directories = [...privateDirectories];
  let minimumLength = Number.POSITIVE_INFINITY;
  for (const directory of directories) {
    if (directory.length < minimumLength) minimumLength = directory.length;
  }

  projectStrings(
    projected,
    createPrivateWorktreeMatcher(directories, publicDirectory),
    minimumLength
  );
  return projected;
}
