import { decodeCodeReviewStreamEvent } from '@kilocode/app-shared/code-review';
import type { CloudAgentEvent } from '@/lib/cloud-agent-next/event-types';

export type CodeReviewDisplayEvent = {
  timestamp: string;
  message: string;
  content?: string;
  eventType: string;
  key?: string;
};

const timestampFormatter = new Intl.DateTimeFormat('en-US', {
  hour12: false,
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
});

export function formatCodeReviewTimestamp(timestamp: string): string {
  if (!timestamp) return '';
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return 'Invalid Date';
  return timestampFormatter.format(date);
}

const LEAF_SIZE = 64;

type LeafNode = {
  kind: 'leaf';
  items: readonly CodeReviewDisplayEvent[];
  length: number;
  height: 1;
};

type BranchNode = {
  kind: 'branch';
  left: SequenceNode;
  right: SequenceNode;
  length: number;
  height: number;
};

type SequenceNode = LeafNode | BranchNode;

type PersistentTranscriptMeta = {
  tree: SequenceNode | null;
  length: number;
};

const persistentTranscriptMeta = new WeakMap<object, PersistentTranscriptMeta>();

function makeLeaf(items: readonly CodeReviewDisplayEvent[]): LeafNode {
  return { kind: 'leaf', items, length: items.length, height: 1 };
}

function nodeHeight(node: SequenceNode | null | undefined): number {
  return node ? node.height : 0;
}

function makeBranch(left: SequenceNode, right: SequenceNode): BranchNode {
  return {
    kind: 'branch',
    left,
    right,
    length: left.length + right.length,
    height: Math.max(left.height, right.height) + 1,
  };
}

function rebalance(left: SequenceNode, right: SequenceNode): SequenceNode {
  const leftHeight = left.height;
  const rightHeight = right.height;
  if (leftHeight > rightHeight + 1 && left.kind === 'branch') {
    if (nodeHeight(left.left) >= nodeHeight(left.right)) {
      return makeBranch(left.left, makeBranch(left.right, right));
    }
    const pivot = left.right;
    if (pivot.kind === 'branch') {
      return makeBranch(makeBranch(left.left, pivot.left), makeBranch(pivot.right, right));
    }
  }
  if (rightHeight > leftHeight + 1 && right.kind === 'branch') {
    if (nodeHeight(right.right) >= nodeHeight(right.left)) {
      return makeBranch(makeBranch(left, right.left), right.right);
    }
    const pivot = right.left;
    if (pivot.kind === 'branch') {
      return makeBranch(makeBranch(left, pivot.left), makeBranch(pivot.right, right.right));
    }
  }
  return makeBranch(left, right);
}

function appendNode(node: SequenceNode | null, value: CodeReviewDisplayEvent): SequenceNode {
  if (node === null) return makeLeaf([value]);
  if (node.kind === 'leaf') {
    if (node.items.length < LEAF_SIZE) {
      return makeLeaf([...node.items, value]);
    }
    return rebalance(node, makeLeaf([value]));
  }
  return rebalance(node.left, appendNode(node.right, value));
}

function updateNode(
  node: SequenceNode,
  index: number,
  value: CodeReviewDisplayEvent
): SequenceNode {
  if (node.kind === 'leaf') {
    const nextItems = node.items.slice();
    nextItems[index] = value;
    return makeLeaf(nextItems);
  }
  if (index < node.left.length) {
    return rebalance(updateNode(node.left, index, value), node.right);
  }
  return rebalance(node.left, updateNode(node.right, index - node.left.length, value));
}

function getNode(node: SequenceNode | null, index: number): CodeReviewDisplayEvent | undefined {
  let current = node;
  let target = index;
  while (current) {
    if (current.kind === 'leaf') {
      return target >= 0 && target < current.items.length ? current.items[target] : undefined;
    }
    if (target < current.left.length) {
      current = current.left;
    } else {
      target -= current.left.length;
      current = current.right;
    }
  }
  return undefined;
}

function takeNode(node: SequenceNode | null, count: number): SequenceNode | null {
  if (node === null || count <= 0) return null;
  if (count >= node.length) return node;
  if (node.kind === 'leaf') {
    return makeLeaf(node.items.slice(0, count));
  }
  if (count < node.left.length) {
    return takeNode(node.left, count);
  }
  if (count === node.left.length) {
    return node.left;
  }
  const right = takeNode(node.right, count - node.left.length);
  return right ? rebalance(node.left, right) : node.left;
}

function concatNodes(a: SequenceNode | null, b: SequenceNode | null): SequenceNode | null {
  if (a === null) return b;
  if (b === null) return a;
  if (a.height > b.height + 1 && a.kind === 'branch') {
    return rebalance(a.left, concatNodes(a.right, b) as SequenceNode);
  }
  if (b.height > a.height + 1 && b.kind === 'branch') {
    return rebalance(concatNodes(a, b.left) as SequenceNode, b.right);
  }
  return rebalance(a, b);
}

function buildLeaves(leaves: readonly SequenceNode[], start: number, end: number): SequenceNode {
  if (end - start === 1) return leaves[start];
  const mid = (start + end) >> 1;
  return rebalance(buildLeaves(leaves, start, mid), buildLeaves(leaves, mid, end));
}

function buildFromArray(entries: readonly CodeReviewDisplayEvent[]): SequenceNode | null {
  if (entries.length === 0) return null;
  const leaves: SequenceNode[] = [];
  for (let index = 0; index < entries.length; index += LEAF_SIZE) {
    leaves.push(makeLeaf(entries.slice(index, index + LEAF_SIZE)));
  }
  return buildLeaves(leaves, 0, leaves.length);
}

function* iterateLeaves(
  node: SequenceNode | null,
  offset = 0
): Generator<{ offset: number; items: readonly CodeReviewDisplayEvent[] }> {
  if (node === null) return;
  const stack: Array<{ node: SequenceNode; offset: number }> = [{ node, offset }];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) continue;
    if (current.node.kind === 'leaf') {
      yield { offset: current.offset, items: current.node.items };
      continue;
    }
    stack.push({
      node: current.node.right,
      offset: current.offset + current.node.left.length,
    });
    stack.push({ node: current.node.left, offset: current.offset });
  }
}

function commonPrefixByLeaves(
  a: SequenceNode | null,
  b: SequenceNode | null,
  maxLength: number
): number {
  const iteratorA = iterateLeaves(a);
  const iteratorB = iterateLeaves(b);
  let currentA = iteratorA.next();
  let currentB = iteratorB.next();
  let position = 0;
  while (!currentA.done && !currentB.done && position < maxLength) {
    const leafA = currentA.value;
    const leafB = currentB.value;
    let indexA = position - leafA.offset;
    let indexB = position - leafB.offset;
    while (indexA < leafA.items.length && indexB < leafB.items.length && position < maxLength) {
      if (leafA.items[indexA] !== leafB.items[indexB]) return position;
      indexA += 1;
      indexB += 1;
      position += 1;
    }
    if (indexA >= leafA.items.length) currentA = iteratorA.next();
    if (indexB >= leafB.items.length) currentB = iteratorB.next();
  }
  return position;
}

function commonPrefix(a: SequenceNode | null, b: SequenceNode | null, maxLength: number): number {
  if (a === b) return a ? Math.min(a.length, maxLength) : 0;
  if (a === null || b === null) return 0;
  if (a.kind === 'leaf' && b.kind === 'leaf') {
    const length = Math.min(a.items.length, b.items.length, maxLength);
    for (let index = 0; index < length; index += 1) {
      if (a.items[index] !== b.items[index]) return index;
    }
    return length;
  }
  if (a.kind === 'branch' && b.kind === 'branch' && a.left.length === b.left.length) {
    if (a.left.length >= maxLength) {
      return commonPrefix(a.left, b.left, maxLength);
    }
    const leftPrefix = commonPrefix(a.left, b.left, a.left.length);
    if (leftPrefix < a.left.length) return leftPrefix;
    return a.left.length + commonPrefix(a.right, b.right, maxLength - a.left.length);
  }
  return commonPrefixByLeaves(a, b, maxLength);
}

function commonSuffixByLeaves(
  a: SequenceNode | null,
  b: SequenceNode | null,
  maxLength: number
): number {
  if (maxLength <= 0) return 0;
  const leavesA = Array.from(iterateLeaves(a));
  const leavesB = Array.from(iterateLeaves(b));
  if (leavesA.length === 0 || leavesB.length === 0) return 0;
  const lastA = leavesA[leavesA.length - 1];
  const lastB = leavesB[leavesB.length - 1];
  let positionA = lastA.offset + lastA.items.length - 1;
  let positionB = lastB.offset + lastB.items.length - 1;
  let indexA = leavesA.length - 1;
  let indexB = leavesB.length - 1;
  let matched = 0;
  while (matched < maxLength && indexA >= 0 && indexB >= 0) {
    const leafA = leavesA[indexA];
    const leafB = leavesB[indexB];
    if (leafA.items[positionA - leafA.offset] !== leafB.items[positionB - leafB.offset]) {
      break;
    }
    matched += 1;
    positionA -= 1;
    positionB -= 1;
    if (positionA < leafA.offset) {
      indexA -= 1;
      if (indexA >= 0) {
        const previousLeaf = leavesA[indexA];
        positionA = previousLeaf.offset + previousLeaf.items.length - 1;
      }
    }
    if (positionB < leafB.offset) {
      indexB -= 1;
      if (indexB >= 0) {
        const previousLeaf = leavesB[indexB];
        positionB = previousLeaf.offset + previousLeaf.items.length - 1;
      }
    }
  }
  return matched;
}

function commonSuffix(a: SequenceNode | null, b: SequenceNode | null, maxLength: number): number {
  if (maxLength <= 0) return 0;
  if (a === b) return a ? Math.min(a.length, maxLength) : 0;
  if (a === null || b === null) return 0;
  if (a.kind === 'leaf' && b.kind === 'leaf') {
    const length = Math.min(a.items.length, b.items.length, maxLength);
    for (let offset = 1; offset <= length; offset += 1) {
      if (a.items[a.items.length - offset] !== b.items[b.items.length - offset]) {
        return offset - 1;
      }
    }
    return length;
  }
  if (a.kind === 'branch' && b.kind === 'branch' && a.right.length === b.right.length) {
    if (a.right.length >= maxLength) {
      return commonSuffix(a.right, b.right, maxLength);
    }
    const rightSuffix = commonSuffix(a.right, b.right, a.right.length);
    if (rightSuffix < a.right.length) return rightSuffix;
    return a.right.length + commonSuffix(a.left, b.left, maxLength - a.right.length);
  }
  return commonSuffixByLeaves(a, b, maxLength);
}

function createArrayProxy(tree: SequenceNode | null, length: number): CodeReviewDisplayEvent[] {
  const target = new Array<CodeReviewDisplayEvent>(length);
  const toIndex = (property: string): number | undefined => {
    if (!/^(0|[1-9]\d*)$/.test(property)) return undefined;
    const index = Number(property);
    return Number.isSafeInteger(index) ? index : undefined;
  };
  const proxy = new Proxy(target, {
    get(_target, property, receiver) {
      if (property === 'length') return length;
      if (typeof property === 'string') {
        const index = toIndex(property);
        if (index !== undefined && index < length) return getNode(tree, index);
      }
      return Reflect.get(Array.prototype, property, receiver);
    },
    has(_target, property) {
      if (property === 'length') return true;
      if (typeof property === 'string') {
        const index = toIndex(property);
        if (index !== undefined) return index < length;
      }
      return Reflect.has(Array.prototype, property);
    },
    ownKeys() {
      const keys: string[] = [];
      for (let index = 0; index < length; index += 1) keys.push(String(index));
      keys.push('length');
      return keys;
    },
    getOwnPropertyDescriptor(_target, property) {
      if (property === 'length') {
        return { value: length, writable: true, enumerable: false, configurable: false };
      }
      if (typeof property === 'string') {
        const index = toIndex(property);
        if (index !== undefined && index < length) {
          return {
            value: getNode(tree, index),
            writable: true,
            enumerable: true,
            configurable: true,
          };
        }
      }
      return undefined;
    },
  });
  persistentTranscriptMeta.set(proxy, { tree, length });
  return proxy;
}

/**
 * Wrap an existing array (or reuse an existing persistent view) in a
 * copy-on-write persistent array. The returned array behaves like a normal
 * array for reads while sharing unchanged subtrees with previous snapshots.
 */
export function createPersistentTranscriptEntries(
  entries: readonly CodeReviewDisplayEvent[]
): CodeReviewDisplayEvent[] {
  const existing = persistentTranscriptMeta.get(entries);
  if (existing && existing.length === entries.length) {
    return entries as CodeReviewDisplayEvent[];
  }
  return createArrayProxy(buildFromArray(entries), entries.length);
}

export function applyIncrementalTranscriptEntries(
  base: readonly CodeReviewDisplayEvent[],
  fromIndex: number,
  incoming: readonly CodeReviewDisplayEvent[]
): CodeReviewDisplayEvent[] {
  const clampedFromIndex = Math.max(0, Math.min(fromIndex, base.length));
  const baseMeta = persistentTranscriptMeta.get(base);
  const baseTree = baseMeta ? baseMeta.tree : buildFromArray(base);
  const prefixTree =
    clampedFromIndex >= base.length ? baseTree : takeNode(baseTree, clampedFromIndex);
  if (incoming.length === 0) {
    return createArrayProxy(prefixTree, clampedFromIndex);
  }
  const nextTree = concatNodes(prefixTree, buildFromArray(incoming));
  return createArrayProxy(nextTree, clampedFromIndex + incoming.length);
}

export type TranscriptEntriesChange = {
  full: boolean;
  start: number;
  removed: number;
  added: number;
  suffix: number;
};

export function getTranscriptEntriesChange(
  previous: readonly CodeReviewDisplayEvent[] | undefined,
  next: readonly CodeReviewDisplayEvent[]
): TranscriptEntriesChange {
  if (!previous) {
    return { full: true, start: 0, removed: 0, added: next.length, suffix: 0 };
  }
  if (previous === next) {
    return { full: false, start: previous.length, removed: 0, added: 0, suffix: 0 };
  }
  const previousMeta = persistentTranscriptMeta.get(previous);
  const nextMeta = persistentTranscriptMeta.get(next);
  if (!previousMeta || !nextMeta) {
    return {
      full: true,
      start: 0,
      removed: previous.length,
      added: next.length,
      suffix: 0,
    };
  }
  if (previousMeta.tree === nextMeta.tree) {
    return { full: false, start: previous.length, removed: 0, added: 0, suffix: 0 };
  }
  const minLength = Math.min(previous.length, next.length);
  const prefix = commonPrefix(previousMeta.tree, nextMeta.tree, minLength);
  const remaining = minLength - prefix;
  const suffix = remaining > 0 ? commonSuffix(previousMeta.tree, nextMeta.tree, remaining) : 0;
  return {
    full: false,
    start: prefix,
    removed: previous.length - prefix - suffix,
    added: next.length - prefix - suffix,
    suffix,
  };
}

export type CodeReviewEventBuffer = {
  readonly size: number;
  append: (next: CodeReviewDisplayEvent) => void;
  replaceWith: (entries: CodeReviewDisplayEvent[]) => void;
  clear: () => void;
  snapshot: () => CodeReviewDisplayEvent[];
};

export function createCodeReviewEventBuffer(
  initial: CodeReviewDisplayEvent[] = []
): CodeReviewEventBuffer {
  const initialMeta = persistentTranscriptMeta.get(initial);
  let tree = initialMeta ? initialMeta.tree : buildFromArray(initial);
  let length = initial.length;
  const indexByKey = new Map<string, number>();

  const rebuildIndex = () => {
    indexByKey.clear();
    for (let index = 0; index < length; index += 1) {
      const key = getNode(tree, index)?.key;
      if (key && !indexByKey.has(key)) indexByKey.set(key, index);
    }
  };
  rebuildIndex();

  return {
    get size() {
      return length;
    },
    append(next) {
      if (next.key) {
        const index = indexByKey.get(next.key);
        if (index !== undefined) {
          if (tree === null) return;
          tree = updateNode(tree, index, next);
          return;
        }
        indexByKey.set(next.key, length);
      }
      tree = appendNode(tree, next);
      length += 1;
    },
    replaceWith(nextEntries) {
      const nextMeta = persistentTranscriptMeta.get(nextEntries);
      tree = nextMeta ? nextMeta.tree : buildFromArray(nextEntries);
      length = nextEntries.length;
      rebuildIndex();
    },
    clear() {
      tree = null;
      length = 0;
      indexByKey.clear();
    },
    snapshot() {
      return createArrayProxy(tree, length);
    },
  };
}

export function appendCodeReviewDisplayEvent(
  events: CodeReviewDisplayEvent[],
  next: CodeReviewDisplayEvent
): CodeReviewDisplayEvent[] {
  if (!next.key) return [...events, next];
  const index = events.findIndex(event => event.key === next.key);
  if (index < 0) return [...events, next];
  const updated = events.slice();
  updated[index] = next;
  return updated;
}

export function toCodeReviewDisplayEvent(event: CloudAgentEvent): CodeReviewDisplayEvent | null {
  const decoded = decodeCodeReviewStreamEvent(event);
  if (!decoded) return null;

  switch (decoded.kind) {
    case 'lifecycle': {
      const message =
        decoded.eventType === 'started'
          ? 'Execution started'
          : decoded.eventType === 'complete'
            ? 'Review completed'
            : 'Review interrupted';
      return { timestamp: decoded.timestamp, message, eventType: decoded.eventType };
    }
    case 'error':
      return {
        timestamp: decoded.timestamp,
        message: `Error: ${decoded.message ?? 'An error occurred'}`,
        eventType: 'error',
      };
    case 'status':
      return {
        timestamp: decoded.timestamp,
        message: `Status: ${decoded.status}`,
        eventType: 'status',
      };
    case 'tool':
      if (decoded.failed) {
        return {
          timestamp: decoded.timestamp,
          message: `Tool: ${decoded.toolName} — error`,
          content: decoded.detail,
          eventType: 'error',
          key: decoded.key,
        };
      }
      return {
        timestamp: decoded.timestamp,
        message: `Tool: ${decoded.toolName}`,
        content: decoded.detail,
        eventType: 'tool',
        key: decoded.key,
      };
    case 'text':
      return {
        timestamp: decoded.timestamp,
        message: decoded.text,
        eventType: 'text',
        key: decoded.key,
      };
    case 'session-status':
      if (decoded.status === 'idle') {
        return { timestamp: decoded.timestamp, message: 'Agent idle', eventType: 'status' };
      }
      if (decoded.status === 'busy') {
        return { timestamp: decoded.timestamp, message: 'Agent working...', eventType: 'status' };
      }
      return null;
    case 'session-error':
      return {
        timestamp: decoded.timestamp,
        message: `Session error: ${decoded.error ?? 'Unknown error'}`,
        eventType: 'error',
      };
  }
}
