import {
  isAgentPermissionAction,
  type AgentPermissionAction,
  type RuntimeAgentInput,
} from './runtime-profile.js';

type PermissionAction = AgentPermissionAction;
type PermissionRuleMap = Record<string, PermissionAction>;
export type PermissionValue = PermissionAction | PermissionRuleMap;
export type PermissionMap = Record<string, PermissionValue>;

type AgentPermission = NonNullable<RuntimeAgentInput['config']['permission']>;

/**
 * A guarded session's map carries tool keys. Every other non-interactive
 * session carries only the question denial, which states no command policy, so
 * its profile agents keep their entries as written.
 */
export function isCommandGuardPermissionMap(permission: PermissionMap): boolean {
  return Object.keys(permission).some(tool => tool !== 'question');
}

// A profile agent's permission map is reconciled with the session command
// policy before it is stored, so the session policy and every stricter agent
// restriction both apply.

function isPermissionAction(value: unknown): value is PermissionAction {
  return isAgentPermissionAction(value);
}

/**
 * A tool value's rules, with a flat action normalised to the single wildcard
 * that covers every command. An absent or non-map value states no rule, and the
 * callers that spread the result treat it as such.
 */
export function permissionRulesOf(
  value: PermissionValue | undefined
): PermissionRuleMap | undefined {
  if (typeof value === 'string') return { '*': value };
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) return { ...value };
  return undefined;
}

type GlobToken = { kind: 'literal'; value: string } | { kind: 'one' } | { kind: 'run' };

/**
 * The token sequence a pattern stands for. The matcher treats a trailing ` *`
 * as an optional group, so such a pattern is one of two plain globs.
 */
function tokenizeGlobPattern(pattern: string): GlobToken[][] {
  const texts = pattern.endsWith(' *') ? [pattern.slice(0, -2), pattern] : [pattern];
  return texts.map(text => {
    const tokens: GlobToken[] = [];
    for (const char of text.replaceAll('\\', '/')) {
      if (char === '*') {
        if (tokens.at(-1)?.kind !== 'run') tokens.push({ kind: 'run' });
        continue;
      }
      tokens.push(char === '?' ? { kind: 'one' } : { kind: 'literal', value: char });
    }
    return tokens;
  });
}

function tokensEqual(left: readonly GlobToken[], right: readonly GlobToken[]): boolean {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index++) {
    const a = left[index];
    const b = right[index];
    if (a.kind !== b.kind) return false;
    if (a.kind === 'literal' && b.kind === 'literal' && a.value !== b.value) return false;
  }
  return true;
}

function globSegmentLength(tokens: readonly GlobToken[]): number {
  let length = 0;
  for (const token of tokens) {
    length += token.kind === 'literal' ? token.value.length : 1;
  }
  return length;
}

function matchGlobSegmentAt(input: string, start: number, tokens: readonly GlobToken[]): boolean {
  let position = start;
  for (const token of tokens) {
    if (token.kind === 'run') continue;
    if (token.kind === 'one') {
      if (position >= input.length) return false;
      position += 1;
      continue;
    }
    if (position + token.value.length > input.length || !input.startsWith(token.value, position)) {
      return false;
    }
    position += token.value.length;
  }
  return true;
}

function findGlobSegment(
  input: string,
  tokens: readonly GlobToken[],
  from: number,
  end: number
): number {
  const length = globSegmentLength(tokens);
  if (length === 0) return from <= end ? from : -1;
  if (from + length > end) return -1;
  let probeValue: string | undefined;
  let probeOffset = 0;
  let offset = 0;
  for (const token of tokens) {
    if (
      token.kind === 'literal' &&
      (probeValue === undefined || token.value.length > probeValue.length)
    ) {
      probeValue = token.value;
      probeOffset = offset;
    }
    offset += token.kind === 'literal' ? token.value.length : 1;
  }
  if (probeValue === undefined) return from;
  const lastProbeStart = end - length + probeOffset;
  let probe = from + probeOffset;
  while (probe <= lastProbeStart) {
    const found = input.indexOf(probeValue, probe);
    if (found < 0 || found > lastProbeStart) return -1;
    const start = found - probeOffset;
    if (matchGlobSegmentAt(input, start, tokens)) return start;
    probe = found + 1;
  }
  return -1;
}

function matchGlobBranch(input: string, tokens: readonly GlobToken[]): boolean {
  const startsWithRun = tokens[0]?.kind === 'run';
  const endsWithRun = tokens[tokens.length - 1]?.kind === 'run';
  const segments: GlobToken[][] = [];
  let segment: GlobToken[] = [];
  for (const token of tokens) {
    if (token.kind === 'run') {
      if (segment.length > 0) segments.push(segment);
      segment = [];
    } else {
      segment.push(token);
    }
  }
  if (segment.length > 0) segments.push(segment);
  if (segments.length === 0) return tokens.length === 0 ? input.length === 0 : true;
  if (!startsWithRun && !endsWithRun && segments.length === 1) {
    const only = segments[0];
    return globSegmentLength(only) === input.length && matchGlobSegmentAt(input, 0, only);
  }
  let position = 0;
  let end = input.length;
  let firstSegment = 0;
  let lastSegment = segments.length - 1;
  if (!startsWithRun) {
    const prefix = segments[0];
    if (!matchGlobSegmentAt(input, 0, prefix)) return false;
    position = globSegmentLength(prefix);
    firstSegment = 1;
  }
  if (!endsWithRun) {
    const suffix = segments[segments.length - 1];
    const suffixLength = globSegmentLength(suffix);
    const suffixStart = input.length - suffixLength;
    if (suffixStart < position || suffixStart < 0) return false;
    if (!matchGlobSegmentAt(input, suffixStart, suffix)) return false;
    end = suffixStart;
    lastSegment = segments.length - 2;
  }
  for (let index = firstSegment; index <= lastSegment; index++) {
    const part = segments[index];
    const start = findGlobSegment(input, part, position, end);
    if (start < 0) return false;
    position = start + globSegmentLength(part);
  }
  return true;
}

/**
 * Match a command or pattern with the CLI's rule syntax. A permission rule is
 * anchored at both ends of the whole value, `*` matches any run of characters,
 * and `?` matches one. A trailing ` *` is optional, as tokenized.
 */
export function matchesKiloPermissionPattern(input: string, pattern: string): boolean {
  const normalized = input.replaceAll('\\', '/');
  return tokenizeGlobPattern(pattern).some(tokens => matchGlobBranch(normalized, tokens));
}

function isWildcardAll(tokens: readonly GlobToken[]): boolean {
  return tokens.length === 1 && tokens[0]?.kind === 'run';
}

/** Caps that keep the overlap DFS bounded for adversarial glob patterns. */
const MAX_GLOBS_OVERLAP_TOKENS = 256;
const MAX_GLOBS_OVERLAP_WORK = 10_000;
const MAX_GLOBS_OVERLAP_WORK_PER_CONTEXT = 50_000;

type OverlapWorkBudget = {
  remaining: number;
  generation: number;
  visited: Uint16Array | undefined;
};

function globsOverlap(
  left: readonly GlobToken[],
  right: readonly GlobToken[],
  contextBudget: OverlapWorkBudget
): boolean {
  const leftLength = left.length;
  const rightLength = right.length;
  if (leftLength > MAX_GLOBS_OVERLAP_TOKENS || rightLength > MAX_GLOBS_OVERLAP_TOKENS) {
    return true;
  }
  if (leftLength === 0) return rightLength === 0 || isWildcardAll(right);
  if (rightLength === 0) return isWildcardAll(left);
  if (isWildcardAll(left) || isWildcardAll(right)) return true;
  const leftFirst = left[0];
  const rightFirst = right[0];
  if (
    leftFirst.kind === 'literal' &&
    rightFirst.kind === 'literal' &&
    leftFirst.value !== rightFirst.value
  ) {
    return false;
  }
  const leftLast = left[leftLength - 1];
  const rightLast = right[rightLength - 1];
  if (
    leftLast.kind === 'literal' &&
    rightLast.kind === 'literal' &&
    leftLast.value !== rightLast.value
  ) {
    return false;
  }

  if (contextBudget.remaining <= 0) return true;
  contextBudget.generation += 1;
  if (contextBudget.generation > 0xffff) {
    contextBudget.visited?.fill(0);
    contextBudget.generation = 1;
  }
  const stamp = contextBudget.generation;
  const visited =
    contextBudget.visited ??
    (contextBudget.visited = new Uint16Array(
      (MAX_GLOBS_OVERLAP_TOKENS + 1) * (MAX_GLOBS_OVERLAP_TOKENS + 1)
    ));
  const width = rightLength + 1;
  const stack: number[] = [0];
  visited[0] = stamp;
  let work = 0;
  const push = (i: number, j: number): void => {
    const state = i * width + j;
    if (visited[state] === stamp) return;
    visited[state] = stamp;
    stack.push(state);
  };
  while (stack.length > 0) {
    work += 1;
    if (work > MAX_GLOBS_OVERLAP_WORK) return true;
    if (contextBudget.remaining <= 0) return true;
    contextBudget.remaining -= 1;
    const state = stack.pop() as number;
    const i = Math.floor(state / width);
    const j = state - i * width;
    if (i === leftLength && j === rightLength) return true;
    if (i === leftLength) {
      if (j < rightLength && right[j].kind === 'run') push(i, j + 1);
      continue;
    }
    if (j === rightLength) {
      if (i < leftLength && left[i].kind === 'run') push(i + 1, j);
      continue;
    }
    const a = left[i];
    const b = right[j];
    if (a.kind === 'run' || b.kind === 'run') {
      // A run absorbs nothing, or it absorbs the one character the other
      // token produces; either way one side advances.
      push(i + 1, j);
      push(i, j + 1);
    } else if (a.kind !== 'literal' || b.kind !== 'literal' || a.value === b.value) {
      push(i + 1, j + 1);
    }
  }
  return false;
}

/** Two anchored patterns describe a common command only when their globs overlap. */
function patternsMayCover(
  leftTokens: readonly GlobToken[][],
  rightTokens: readonly GlobToken[][],
  contextBudget: OverlapWorkBudget
): boolean {
  return leftTokens.some(left =>
    rightTokens.some(right => globsOverlap(left, right, contextBudget))
  );
}

/** Caps that keep the NFA-by-DFA subset search bounded for adversarial patterns. */
const MAX_NFA_TRIMMED_TOKENS = 256;
const MAX_NFA_WORK_PER_CALL = 10_000;
const MAX_NFA_WORK_PER_CONTEXT = 50_000;

type NfaWorkBudget = { remaining: number };

type CoverageResult = 'covered' | 'uncovered' | 'indeterminate';

/**
 * Every command the left glob matches is also matched by the right one.
 *
 * A glob is a small NFA: a run is a self-loop that may also move on without
 * reading a character, `?` reads one character, and a literal reads itself. The
 * right side is followed as a determinised bitmask of its NFA positions, while
 * the left side is walked as an NFA, one position per search state so it is
 * never determinised. The two sides are searched over the characters the right
 * glob names literally plus one character it treats like every other character.
 * A state where the left glob accepts and the right bitmask does not is a
 * command the right pattern misses, so the walk reports the pair as uncovered;
 * exhausting the search without one reports it as covered.
 *
 * Patterns that exceed the trimmed token cap or the search work budget report
 * coverage as indeterminate, so callers can keep the stricter rule order
 * instead of treating the pair as unrelated.
 */
function globCoveredBy(
  left: readonly GlobToken[],
  right: readonly GlobToken[],
  contextBudget: NfaWorkBudget
): CoverageResult {
  if (tokensEqual(left, right)) return 'covered';
  if (isWildcardAll(right)) return 'covered';
  if (isWildcardAll(left)) return 'uncovered';
  const leftLength = left.length;
  const rightLength = right.length;
  if (rightLength === 0) return leftLength === 0 ? 'covered' : 'uncovered';
  if (leftLength === 0) return 'uncovered';

  let leftMinLength = 0;
  for (const token of left) {
    if (token.kind !== 'run') leftMinLength += 1;
  }
  let rightMinLength = 0;
  let rightHasRun = false;
  for (const token of right) {
    if (token.kind === 'run') rightHasRun = true;
    else rightMinLength += 1;
  }
  if (leftMinLength < rightMinLength) return 'uncovered';

  if (!rightHasRun) {
    // The right glob names each character position outright. The left glob
    // matches only its commands when it has the same shape and each position
    // accepts only what the right position accepts.
    if (leftLength !== rightLength) return 'uncovered';
    for (let index = 0; index < leftLength; index++) {
      const leftToken = left[index];
      const rightToken = right[index];
      if (leftToken.kind === 'run') return 'uncovered';
      if (rightToken.kind === 'literal') {
        if (leftToken.kind !== 'literal' || leftToken.value !== rightToken.value) {
          return 'uncovered';
        }
      }
    }
    return 'covered';
  }

  // Fixed literal characters at either end must agree, because the left glob
  // can otherwise choose a different character there or a different length.
  let prefix = 0;
  while (prefix < rightLength && right[prefix].kind === 'literal') prefix += 1;
  for (let index = 0; index < prefix; index++) {
    const leftToken = left[index];
    const rightToken = right[index];
    if (
      leftToken === undefined ||
      leftToken.kind !== 'literal' ||
      rightToken.kind !== 'literal' ||
      leftToken.value !== rightToken.value
    ) {
      return 'uncovered';
    }
  }
  let suffix = 0;
  while (suffix < rightLength && right[rightLength - 1 - suffix].kind === 'literal') {
    suffix += 1;
  }
  for (let offset = 1; offset <= suffix; offset++) {
    const leftToken = left[leftLength - offset];
    const rightToken = right[rightLength - offset];
    if (
      leftToken === undefined ||
      leftToken.kind !== 'literal' ||
      rightToken.kind !== 'literal' ||
      leftToken.value !== rightToken.value
    ) {
      return 'uncovered';
    }
  }

  // A single run between the fixed literal prefix and suffix covers every
  // middle token sequence once the minimum-length and boundary checks pass.
  if (prefix + suffix + 1 === rightLength && right[prefix].kind === 'run') return 'covered';

  // The matched literal prefix and suffix are injective on both languages, so
  // the NFA walk only needs to examine the middle slices.
  const leftStart = prefix;
  const trimmedLeftLength = leftLength - prefix - suffix;
  const rightStart = prefix;
  const trimmedRightLength = rightLength - prefix - suffix;
  if (trimmedLeftLength < 0 || trimmedRightLength < 0) return 'uncovered';
  if (trimmedLeftLength > MAX_NFA_TRIMMED_TOKENS || trimmedRightLength > MAX_NFA_TRIMMED_TOKENS) {
    return 'indeterminate';
  }

  let callRemaining = MAX_NFA_WORK_PER_CALL;
  const spendWork = (): boolean => {
    if (callRemaining <= 0 || contextBudget.remaining <= 0) return false;
    callRemaining -= 1;
    contextBudget.remaining -= 1;
    return true;
  };

  let runMask = 0n;
  let oneMask = 0n;
  const literalMasks = new Map<string, bigint>();
  for (let index = 0; index < trimmedRightLength; index++) {
    const token = right[rightStart + index];
    const bit = 1n << BigInt(index);
    if (token.kind === 'run') runMask |= bit;
    else if (token.kind === 'one') oneMask |= bit;
    else literalMasks.set(token.value, (literalMasks.get(token.value) ?? 0n) | bit);
  }
  const acceptBit = 1n << BigInt(trimmedRightLength);
  const trailingRunBit =
    right[rightStart + trimmedRightLength - 1].kind === 'run'
      ? 1n << BigInt(trimmedRightLength - 1)
      : 0n;
  const literalClassIndex = new Map<string, number>();
  const classMasks: bigint[] = [];
  for (const [char, mask] of literalMasks) {
    literalClassIndex.set(char, classMasks.length);
    classMasks.push(mask);
  }
  const otherClass = classMasks.length;
  classMasks.push(0n);

  const closeRight = (mask: bigint): bigint | undefined => {
    let closed = mask;
    let frontier = mask & runMask;
    while (frontier !== 0n) {
      if (!spendWork()) return undefined;
      const added = (frontier << 1n) & ~closed;
      if (added === 0n) break;
      closed |= added;
      frontier = added & runMask;
    }
    return closed;
  };
  const stepRight = (mask: bigint, classIndex: number): bigint | undefined => {
    if (!spendWork()) return undefined;
    let next = mask & runMask;
    next |= (mask & oneMask) << 1n;
    const literalMask = classMasks[classIndex];
    if (literalMask !== 0n) next |= (mask & literalMask) << 1n;
    return closeRight(next);
  };

  const startMask = closeRight(1n);
  if (startMask === undefined) return 'indeterminate';
  // For each left position, keep the minimal right masks explored there. A
  // right mask that contains an already explored one accepts every continuation
  // that mask accepts, so a counterexample reachable from the larger mask is
  // reachable from the smaller one too.
  const seen: bigint[][] = Array.from({ length: trimmedLeftLength + 1 }, () => []);
  const stackPosition: number[] = [0];
  const stackMask: bigint[] = [startMask];
  while (stackPosition.length > 0) {
    if (!spendWork()) return 'indeterminate';
    const position = stackPosition.pop() as number;
    const mask = stackMask.pop() as bigint;
    if (position === trimmedLeftLength) {
      if ((mask & acceptBit) === 0n) return 'uncovered';
      continue;
    }
    if (mask === 0n) return 'uncovered';
    if (trailingRunBit !== 0n && (mask & trailingRunBit) !== 0n) continue;
    const masks = seen[position];
    let subsumed = false;
    for (const existing of masks) {
      if (!spendWork()) return 'indeterminate';
      if ((mask & existing) === existing) {
        subsumed = true;
        break;
      }
    }
    if (subsumed) continue;
    let kept = 0;
    for (const existing of masks) {
      if (!spendWork()) return 'indeterminate';
      if ((mask & existing) === mask) continue;
      masks[kept++] = existing;
    }
    masks.length = kept;
    masks.push(mask);

    const token = left[leftStart + position];
    if (token.kind === 'run') {
      stackPosition.push(position + 1);
      stackMask.push(mask);
      for (let classIndex = 0; classIndex < classMasks.length; classIndex++) {
        const nextMask = stepRight(mask, classIndex);
        if (nextMask === undefined) return 'indeterminate';
        if (nextMask === 0n) return 'uncovered';
        stackPosition.push(position);
        stackMask.push(nextMask);
      }
    } else if (token.kind === 'one') {
      for (let classIndex = 0; classIndex < classMasks.length; classIndex++) {
        const nextMask = stepRight(mask, classIndex);
        if (nextMask === undefined) return 'indeterminate';
        if (nextMask === 0n) return 'uncovered';
        stackPosition.push(position + 1);
        stackMask.push(nextMask);
      }
    } else {
      const classIndex = literalClassIndex.get(token.value) ?? otherClass;
      const nextMask = stepRight(mask, classIndex);
      if (nextMask === undefined) return 'indeterminate';
      if (nextMask === 0n) return 'uncovered';
      stackPosition.push(position + 1);
      stackMask.push(nextMask);
    }
  }
  return 'covered';
}

/** Every command the left pattern matches is also matched by the right pattern. */
function patternIsCoveredBy(
  leftTokens: readonly GlobToken[][],
  rightTokens: readonly GlobToken[][],
  budget: NfaWorkBudget
): CoverageResult {
  let sawIndeterminate = false;
  for (const left of leftTokens) {
    let leftCovered = false;
    let leftIndeterminate = false;
    for (const right of rightTokens) {
      const result = globCoveredBy(left, right, budget);
      if (result === 'covered') {
        leftCovered = true;
        break;
      }
      if (result === 'indeterminate') leftIndeterminate = true;
    }
    if (!leftCovered) {
      if (leftIndeterminate) sawIndeterminate = true;
      else return 'uncovered';
    }
  }
  return sawIndeterminate ? 'indeterminate' : 'covered';
}

type ActiveDeny = { index: number; pattern: string };

type ToolPolicy = {
  entries: Array<[string, PermissionAction]>;
  indexByPattern: Map<string, number>;
  activeDenies: ActiveDeny[] | undefined;
};

type PolicyContext = {
  tokens(pattern: string): GlobToken[][];
  coveredBy(left: string, right: string): CoverageResult;
  mayCover(left: string, right: string): boolean;
  toolPolicy(tool: string): ToolPolicy | undefined;
  sessionHasDenial(): boolean;
  sessionHasGlobKey: boolean;
};

/**
 * Call-scoped memoisation shared by every agent and tool rule in one profile
 * narrowing call. It holds only the patterns of that call's session and agent
 * maps, so it is bounded by the input and collected when the call returns.
 */
function createPolicyContext(session: PermissionMap): PolicyContext {
  const tokenCache = new Map<string, GlobToken[][]>();
  const tokens = (pattern: string): GlobToken[][] => {
    let result = tokenCache.get(pattern);
    if (result === undefined) {
      result = tokenizeGlobPattern(pattern);
      tokenCache.set(pattern, result);
    }
    return result;
  };
  const coveredCache = new Map<string, Map<string, CoverageResult>>();
  const nfaBudget: NfaWorkBudget = { remaining: MAX_NFA_WORK_PER_CONTEXT };
  const coveredBy = (left: string, right: string): CoverageResult => {
    let row = coveredCache.get(left);
    if (row === undefined) {
      row = new Map();
      coveredCache.set(left, row);
    }
    let result = row.get(right);
    if (result === undefined) {
      result = patternIsCoveredBy(tokens(left), tokens(right), nfaBudget);
      row.set(right, result);
    }
    return result;
  };
  const overlapCache = new Map<string, Map<string, boolean>>();
  const overlapBudget: OverlapWorkBudget = {
    remaining: MAX_GLOBS_OVERLAP_WORK_PER_CONTEXT,
    generation: 0,
    visited: undefined,
  };
  const mayCover = (left: string, right: string): boolean => {
    let row = overlapCache.get(left);
    if (row === undefined) {
      row = new Map();
      overlapCache.set(left, row);
    }
    let result = row.get(right);
    if (result === undefined) {
      result = patternsMayCover(tokens(left), tokens(right), overlapBudget);
      row.set(right, result);
    }
    return result;
  };
  const toolPolicyCache = new Map<string, ToolPolicy | undefined>();
  const toolPolicy = (tool: string): ToolPolicy | undefined => {
    if (toolPolicyCache.has(tool)) return toolPolicyCache.get(tool);
    const sessionRules = permissionRulesOf(session[tool]);
    let policy: ToolPolicy | undefined;
    if (sessionRules !== undefined) {
      const entries = Object.entries(sessionRules);
      const indexByPattern = new Map<string, number>();
      entries.forEach(([pattern], index) => {
        indexByPattern.set(pattern, index);
      });
      policy = { entries, indexByPattern, activeDenies: undefined };
    }
    toolPolicyCache.set(tool, policy);
    return policy;
  };
  let sessionHasDenial: boolean | undefined;
  return {
    tokens,
    coveredBy,
    mayCover,
    toolPolicy,
    sessionHasDenial: () => {
      sessionHasDenial ??= Object.values(session).some(valueHasDenial);
      return sessionHasDenial;
    },
    sessionHasGlobKey: Object.keys(session).some(hasGlobChars),
  };
}

function getActiveDenies(context: PolicyContext, policy: ToolPolicy): ActiveDeny[] {
  if (policy.activeDenies !== undefined) return policy.activeDenies;
  const entries = policy.entries;
  let lastAllowIndex = -1;
  for (let index = entries.length - 1; index >= 0; index--) {
    if (entries[index][1] === 'allow') {
      lastAllowIndex = index;
      break;
    }
  }
  const active: ActiveDeny[] = [];
  for (let denyIndex = 0; denyIndex < entries.length; denyIndex++) {
    const [denyPattern, denyAction] = entries[denyIndex];
    if (denyAction !== 'deny') continue;
    // A later session allow that matches every command of the refusal decides
    // it on its own, so carrying the refusal would only repeat that decision.
    let overridden = false;
    for (let laterIndex = denyIndex + 1; laterIndex <= lastAllowIndex; laterIndex++) {
      const [later, laterAction] = entries[laterIndex];
      if (laterAction === 'allow' && context.coveredBy(denyPattern, later) === 'covered') {
        overridden = true;
        break;
      }
    }
    if (overridden) continue;
    active.push({ index: denyIndex, pattern: denyPattern });
  }
  policy.activeDenies = active;
  return active;
}

/**
 * The profile entries in one deterministic order of their patterns, broader
 * before narrower wherever coverage proves it, so the profile's most specific
 * rule is the one the runtime resolves last. Coverage is a strict partial order,
 * so this is one deterministic topological sort of the broader-first edges: the
 * lowest author index among the entries that no unplaced entry must precede is
 * taken first. A pair the relation leaves unordered keeps the author's order
 * only while the sort places no other entry between the two.
 *
 * When coverage for any pair is indeterminate, entries are instead ordered by
 * restrictiveness so a less restrictive rule cannot follow and override a more
 * restrictive one.
 */
function agentEntriesBroadestFirst(
  context: PolicyContext,
  entries: Array<[string, PermissionAction]>
): Array<[string, PermissionAction]> {
  const count = entries.length;
  if (count <= 1) return [...entries];
  const actionRank: Record<PermissionAction, number> = { allow: 0, ask: 1, deny: 2 };
  const successors: number[][] = entries.map(() => []);
  const inDegree = new Array<number>(count).fill(0);
  for (let leftIndex = 0; leftIndex < count; leftIndex++) {
    for (let rightIndex = leftIndex + 1; rightIndex < count; rightIndex++) {
      const leftCoverage = context.coveredBy(entries[leftIndex][0], entries[rightIndex][0]);
      const rightCoverage = context.coveredBy(entries[rightIndex][0], entries[leftIndex][0]);
      if (leftCoverage === 'indeterminate' || rightCoverage === 'indeterminate') {
        return [...entries].sort(
          ([, leftAction], [, rightAction]) => actionRank[leftAction] - actionRank[rightAction]
        );
      }
      const leftCoversRight = leftCoverage === 'covered';
      const rightCoversLeft = rightCoverage === 'covered';
      if (leftCoversRight && !rightCoversLeft) {
        // The left pattern is narrower, so the right pattern must come first.
        successors[rightIndex].push(leftIndex);
        inDegree[leftIndex] += 1;
      } else if (rightCoversLeft && !leftCoversRight) {
        successors[leftIndex].push(rightIndex);
        inDegree[rightIndex] += 1;
      }
    }
  }
  const placed = new Uint8Array(count);
  const ordered: Array<[string, PermissionAction]> = [];
  for (let placedCount = 0; placedCount < count; placedCount++) {
    let ready = -1;
    for (let index = 0; index < count; index++) {
      if (placed[index] === 0 && inDegree[index] === 0) {
        ready = index;
        break;
      }
    }
    if (ready < 0) return [...entries];
    placed[ready] = 1;
    ordered.push(entries[ready]);
    for (const next of successors[ready]) inDegree[next] -= 1;
  }
  return ordered;
}

/**
 * Combine a session pattern map with an agent pattern map so both apply.
 *
 * The rendered map orders each tool's profile rules so that a broader pattern
 * precedes the narrower patterns it covers, so the profile's most specific
 * decision is the one the runtime applies, whatever its action. A pair of
 * patterns with no coverage relation keeps the author's order only while no
 * other rule is placed between the two, and a command that matches two such
 * rules takes the later one. A profile's exception written after its own refusal
 * therefore survives where the exception is the narrower of the two, and each
 * session decision it carries follows it.
 *
 * A profile refusal applies as written. A profile ask applies as written too.
 * A profile allowance is kept only where the session writes an allow for that
 * same pattern, because the session decides every other pattern.
 *
 * A kept rule carries the session refusals it can reach: a refusal is carried
 * after the profile rule when the two patterns can describe a common command,
 * so it decides one of the commands that rule covers. It is skipped only when a
 * later session allow's pattern matches every command the refusal matches. The
 * composed entry therefore never takes a verdict wider than the session's,
 * while a profile refusal keeps its effect.
 *
 * An ask also carries a session allow, as the profile's ask, but only when the
 * allow's own pattern satisfies the ask's pattern, so every command the allow
 * permits is one the profile asked about; a wider session allow keeps its own
 * verdict for the commands the ask does not cover. A pattern the profile decides
 * itself keeps the profile's own verdict, so a carried ask never overwrites it.
 *
 * A session refusal on the ask's own key comes before the carried allows,
 * because the session writes those allows to refine that refusal and they are
 * its later word. Every other carried refusal comes after the carried allows,
 * because it names a command the profile never asked about, so it keeps the last
 * word and an ask never lifts a refusal the session wrote.
 *
 * Every pattern appears once, at the position of its last decision, so a
 * decision that follows another replaces it rather than repeating it.
 */
function composeRuleMap(
  context: PolicyContext,
  policy: ToolPolicy | undefined,
  agent: PermissionRuleMap
): PermissionRuleMap | undefined {
  if (policy === undefined) return { ...agent };
  const entries = policy.entries;
  let activeDenies: ActiveDeny[] | undefined;
  const composed: Array<[string, PermissionAction]> = [];
  const priorAgentRules: Array<[string, PermissionAction]> = [];
  const priorAgentDenies: string[] = [];
  for (const [pattern, action] of agentEntriesBroadestFirst(context, Object.entries(agent))) {
    // A refusal and an ask apply as written; an allowance needs the session to
    // write the same pattern, which is what the session permits.
    const index = policy.indexByPattern.get(pattern) ?? -1;
    if (action === 'allow' && entries[index]?.[1] !== 'allow') continue;
    composed.push([pattern, action]);
    priorAgentRules.push([pattern, action]);
    if (action === 'deny') {
      priorAgentDenies.push(pattern);
      continue;
    }
    // The profile rule sits after every session rule from this index on, so a
    // session refusal written earlier cannot follow it, unless it names the
    // same key.
    activeDenies ??= getActiveDenies(context, policy);
    const refusals: Array<[string, 'deny']> = [];
    for (const deny of activeDenies) {
      if (!(index < 0 || deny.index > index || deny.pattern === pattern)) continue;
      if (!context.mayCover(deny.pattern, pattern)) continue;
      refusals.push([deny.pattern, 'deny']);
    }
    if (action !== 'ask') {
      const restrictions = new Map<number, [string, PermissionAction]>();
      const carriedAsks: Array<[number, string]> = [];
      for (const deny of activeDenies) {
        if (!(index < 0 || deny.index > index || deny.pattern === pattern)) continue;
        if (!context.mayCover(deny.pattern, pattern)) continue;
        restrictions.set(deny.index, [deny.pattern, 'deny']);
      }
      for (let entryIndex = Math.max(0, index + 1); entryIndex < entries.length; entryIndex++) {
        const [entryPattern, entryAction] = entries[entryIndex];
        if (entryAction !== 'ask') continue;
        if (!context.mayCover(entryPattern, pattern)) continue;
        let overridden = false;
        for (let laterIndex = entryIndex + 1; laterIndex < entries.length; laterIndex++) {
          const [laterPattern, laterAction] = entries[laterIndex];
          if (
            laterAction !== 'ask' &&
            context.coveredBy(entryPattern, laterPattern) === 'covered'
          ) {
            overridden = true;
            break;
          }
        }
        if (overridden) continue;
        restrictions.set(entryIndex, [entryPattern, 'ask']);
        carriedAsks.push([entryIndex, entryPattern]);
      }
      // A carried session `ask` that extends beyond `pattern` must not lift any
      // later session `deny` overlapping that ask, nor any earlier agent `deny`.
      // If an earlier agent `deny` covers `pattern` itself, downgrading `pattern`
      // to `ask` avoids carrying the wider ask or replaying the covering deny over
      // the narrower allow exception.
      const agentDeniesToReplay: string[] = [];
      for (const [askIndex, askPattern] of carriedAsks) {
        if (context.coveredBy(askPattern, pattern) === 'covered') continue;
        const coveringAgentDeny = priorAgentDenies.some(
          priorDeny =>
            context.mayCover(priorDeny, askPattern) &&
            context.coveredBy(pattern, priorDeny) === 'covered'
        );
        if (coveringAgentDeny) {
          restrictions.delete(askIndex);
          composed[composed.length - 1] = [pattern, 'ask'];
          continue;
        }
        for (const deny of activeDenies) {
          if (deny.index > askIndex && context.mayCover(deny.pattern, askPattern)) {
            restrictions.set(deny.index, [deny.pattern, 'deny']);
          }
        }
        for (const priorDeny of priorAgentDenies) {
          if (context.mayCover(priorDeny, askPattern)) {
            agentDeniesToReplay.push(priorDeny);
          }
        }
      }
      const ordered = [...restrictions.entries()].sort((left, right) => left[0] - right[0]);
      for (const [, [restrictionPattern, restrictionAction]] of ordered) {
        composed.push([restrictionPattern, restrictionAction]);
      }
      for (const replayDeny of agentDeniesToReplay) {
        // Snapshot the rules already composed so a replayed refusal neither
        // moves past them nor overrides the current effective action of any
        // exception it replays.
        const preReplayComposed = composed.slice();
        composed.push([replayDeny, 'deny']);
        const priorDenyIndex = priorAgentRules.findIndex(
          ([priorPattern, priorAction]) => priorPattern === replayDeny && priorAction === 'deny'
        );
        if (priorDenyIndex < 0) continue;
        const exceptionPatterns = new Set<string>();
        for (
          let priorIndex = priorDenyIndex + 1;
          priorIndex < priorAgentRules.length;
          priorIndex++
        ) {
          const [priorPattern, priorAction] = priorAgentRules[priorIndex];
          if (priorAction !== 'deny' && context.coveredBy(priorPattern, replayDeny) === 'covered') {
            exceptionPatterns.add(priorPattern);
          }
        }
        if (exceptionPatterns.size === 0) continue;
        const effectiveIndex = new Map<string, number>();
        const effectiveAction = new Map<string, PermissionAction>();
        preReplayComposed.forEach(([pattern, action], index) => {
          if (!exceptionPatterns.has(pattern)) return;
          effectiveIndex.set(pattern, index);
          effectiveAction.set(pattern, action);
        });
        // Replay the exceptions in their composed order, with their current
        // effective action, keeping every later more restrictive rule that
        // constrains one of them after it. A later refusal overlapping a rule
        // this replay moves forward also stays after it, so replaying a
        // carried `ask` never lifts a refusal that followed it.
        const replayedNonDenyRules: Array<{ index: number; pattern: string }> = [];
        const exceptionEntries = [...exceptionPatterns];
        for (let index = 0; index < preReplayComposed.length; index++) {
          const [pattern, action] = preReplayComposed[index];
          if (exceptionPatterns.has(pattern)) {
            if (effectiveIndex.get(pattern) === index) {
              const replayedAction = effectiveAction.get(pattern) ?? action;
              composed.push([pattern, replayedAction]);
              if (replayedAction !== 'deny') {
                replayedNonDenyRules.push({ index, pattern });
              }
            }
            continue;
          }
          const constrainsException = exceptionEntries.some(exceptionPattern => {
            const exceptionIndex = effectiveIndex.get(exceptionPattern);
            const exceptionAction = effectiveAction.get(exceptionPattern);
            if (exceptionIndex === undefined || exceptionAction === undefined) return false;
            return (
              exceptionIndex < index &&
              ACTION_RANK[action] > ACTION_RANK[exceptionAction] &&
              context.mayCover(pattern, exceptionPattern)
            );
          });
          if (constrainsException) {
            composed.push([pattern, action]);
            if (action !== 'deny') replayedNonDenyRules.push({ index, pattern });
            continue;
          }
          if (
            action === 'deny' &&
            replayedNonDenyRules.some(
              replayed => replayed.index < index && context.mayCover(pattern, replayed.pattern)
            )
          ) {
            composed.push([pattern, action]);
          }
        }
      }
      continue;
    }
    // The session's own refusal on the ask's key states the whole pattern, and
    // the session refines it with the allows carried below, so that refusal
    // stays before them. A refusal on another key names commands the profile
    // never asked about, so it keeps the last word over the ask.
    composed.push(...refusals.filter(([refusalPattern]) => refusalPattern === pattern));
    for (const [allowPattern, allowAction] of entries) {
      if (allowAction !== 'allow' || allowPattern === pattern) continue;
      // The profile decides that pattern itself, so a carried ask must not
      // overwrite it and the profile's own order keeps deciding.
      if (agent[allowPattern] !== undefined) continue;
      if (context.coveredBy(allowPattern, pattern) !== 'covered') continue;
      composed.push([allowPattern, 'ask']);
    }
    composed.push(...refusals.filter(([refusalPattern]) => refusalPattern !== pattern));
  }
  const lastIndex = new Map<string, number>();
  composed.forEach(([pattern], index) => {
    lastIndex.set(pattern, index);
  });
  const rules: PermissionRuleMap = {};
  composed.forEach(([pattern, action], index) => {
    if (lastIndex.get(pattern) === index) rules[pattern] = action;
  });
  return Object.keys(rules).length > 0 ? rules : undefined;
}

function hasGlobChars(value: string): boolean {
  return value.includes('*') || value.includes('?') || value.includes('\\');
}

/** A single tool value denies when it is `deny` or holds a `deny` rule. */
function valueHasDenial(value: PermissionValue | undefined): boolean {
  if (value === undefined) return false;
  if (typeof value === 'string') return value === 'deny';
  return Object.values(value).includes('deny');
}

/** A single tool value asks when it is `ask` or holds an `ask` rule. */
function valueHasAsk(value: PermissionValue | undefined): boolean {
  if (value === undefined) return false;
  if (typeof value === 'string') return value === 'ask';
  return Object.values(value).includes('ask');
}

function downgradeValueToAsk(value: PermissionValue): PermissionValue {
  if (typeof value === 'string') return value === 'deny' ? 'deny' : 'ask';
  const rules: PermissionRuleMap = {};
  for (const [pattern, action] of Object.entries(value)) {
    rules[pattern] = action === 'deny' ? 'deny' : 'ask';
  }
  return rules;
}

function combineSessionToolPolicy(
  entries: ReadonlyArray<[string, PermissionValue]>
): ToolPolicy | undefined {
  const flattened: Array<[string, PermissionAction]> = [];
  for (const [, value] of entries) {
    const rules = permissionRulesOf(value);
    if (rules === undefined) continue;
    for (const [pattern, action] of Object.entries(rules)) {
      flattened.push([pattern, action]);
    }
  }
  if (flattened.length === 0) return undefined;
  const lastIndex = new Map<string, number>();
  flattened.forEach(([pattern], index) => {
    lastIndex.set(pattern, index);
  });
  const deduped: Array<[string, PermissionAction]> = [];
  const indexByPattern = new Map<string, number>();
  flattened.forEach(([pattern, action], index) => {
    if (lastIndex.get(pattern) !== index) return;
    indexByPattern.set(pattern, deduped.length);
    deduped.push([pattern, action]);
  });
  return { entries: deduped, indexByPattern, activeDenies: undefined };
}

const ACTION_RANK: Record<PermissionAction, number> = { allow: 0, ask: 1, deny: 2 };

function downgradeToolPolicyToAsk(policy: ToolPolicy): PermissionRuleMap {
  const rules: PermissionRuleMap = {};
  if (!policy.indexByPattern.has('*')) {
    rules['*'] = 'ask';
  }
  for (const [pattern, action] of policy.entries) {
    rules[pattern] = action === 'deny' ? 'deny' : 'ask';
  }
  return rules;
}

function isSessionOrderNarrowing(policy: ToolPolicy, agentRules: PermissionRuleMap): boolean {
  const agentEntries = Object.entries(agentRules);
  const policyEntries = policy.entries;
  let offset = 0;
  if (
    agentEntries.length === policyEntries.length + 1 &&
    !policy.indexByPattern.has('*') &&
    agentEntries[0][0] === '*' &&
    agentEntries[0][1] !== 'allow'
  ) {
    offset = 1;
  } else if (agentEntries.length !== policyEntries.length) {
    return false;
  }
  for (let index = 0; index < policyEntries.length; index++) {
    const [policyPattern, policyAction] = policyEntries[index];
    const [agentPattern, agentAction] = agentEntries[index + offset];
    if (agentPattern !== policyPattern) return false;
    if (ACTION_RANK[agentAction] < ACTION_RANK[policyAction]) return false;
  }
  return true;
}

function toolPolicyLeavesNonDeniedCommands(policy: ToolPolicy): boolean {
  const entries = policy.entries;
  let wildcardDenyIndex = -1;
  for (let index = entries.length - 1; index >= 0; index--) {
    if (entries[index][0] === '*' && entries[index][1] === 'deny') {
      wildcardDenyIndex = index;
      break;
    }
  }
  if (wildcardDenyIndex < 0) return true;
  for (let index = wildcardDenyIndex + 1; index < entries.length; index++) {
    if (entries[index][1] !== 'deny') return true;
  }
  return false;
}

/**
 * Compose a profile agent's flat `'ask'` against a session policy that holds
 * denials. Every session `'deny'` rule stays `'deny'`, every session `'allow'`
 * rule becomes `'ask'`, and default `'*': 'ask'` covers every remaining tool so
 * the agent never falls back to unprompted session allowances.
 */
function composeFlatAsk(session: PermissionMap): PermissionMap {
  const sessionWildcard = session['*'];
  const sessionWildcardCoversAll =
    typeof sessionWildcard === 'string' ||
    (typeof sessionWildcard === 'object' &&
      sessionWildcard !== null &&
      Object.hasOwn(sessionWildcard, '*'));

  if (sessionWildcardCoversAll) {
    // A catch-all `'*'` rule shadows every tool entry written before it in the
    // session map, so omitting earlier shadowed entries preserves exact
    // effective verdicts and keeps repeated narrowing passes identical.
    const composed: PermissionMap = {};
    let seenWildcard = false;
    for (const [tool, value] of Object.entries(session)) {
      if (tool === '*') {
        seenWildcard = true;
        composed[tool] = downgradeValueToAsk(value);
        continue;
      }
      if (!seenWildcard) continue;
      composed[tool] = downgradeValueToAsk(value);
    }
    return composed;
  }

  if (sessionWildcard === undefined) {
    const composed: PermissionMap = { '*': 'ask' };
    for (const [tool, value] of Object.entries(session)) {
      composed[tool] = downgradeValueToAsk(value);
    }
    return composed;
  }

  // `session['*']` is a pattern map without a catch-all `'*'` rule. Place `'*'`
  // first with default `'*': 'ask'` followed by its own downgraded rules, then
  // replay all of `session['*']`'s downgraded rules (both denials and later
  // allow-as-ask overrides, in exact session order) onto every entry written
  // before `'*'` in `session` so rule precedence is preserved.
  const wildcardRules: PermissionRuleMap = { '*': 'ask' };
  const wildcardTail: Array<[string, PermissionAction]> = [];
  let wildcardHasNonDeny = false;
  for (const [pattern, action] of Object.entries(sessionWildcard)) {
    const downgradedAction: PermissionAction = action === 'deny' ? 'deny' : 'ask';
    wildcardRules[pattern] = downgradedAction;
    wildcardTail.push([pattern, downgradedAction]);
    if (downgradedAction !== 'deny') wildcardHasNonDeny = true;
  }
  const composed: PermissionMap = { '*': wildcardRules };
  let seenWildcard = false;
  for (const [tool, value] of Object.entries(session)) {
    if (tool === '*') {
      seenWildcard = true;
      continue;
    }
    const downgraded = downgradeValueToAsk(value);
    if (seenWildcard || wildcardTail.length === 0) {
      composed[tool] = downgraded;
      continue;
    }
    if (downgraded === 'deny' && !wildcardHasNonDeny) {
      composed[tool] = 'deny';
      continue;
    }
    const baseRules: PermissionRuleMap =
      typeof downgraded === 'string' ? { '*': downgraded } : { ...downgraded };
    for (const [pattern, action] of wildcardTail) {
      delete baseRules[pattern];
      baseRules[pattern] = action;
    }
    composed[tool] = baseRules;
  }
  return composed;
}

function effectiveSessionPolicyForTool(
  context: PolicyContext,
  session: PermissionMap,
  sessionTool: string
): ToolPolicy | undefined {
  if (!hasGlobChars(sessionTool)) {
    return combineSessionToolPolicy(
      Object.entries(session).filter(([key]) => context.mayCover(sessionTool, key))
    );
  }
  return combineSessionToolPolicy(
    Object.entries(session).filter(([key]) => context.coveredBy(sessionTool, key) === 'covered')
  );
}

function ruleIsAllowedBySessionException(
  context: PolicyContext,
  policy: ToolPolicy,
  deny: ActiveDeny,
  pattern: string,
  action: PermissionAction
): boolean {
  return policy.entries.some(
    ([exceptionPattern, exceptionAction], exceptionIndex) =>
      exceptionIndex > deny.index &&
      exceptionAction !== 'deny' &&
      context.coveredBy(pattern, exceptionPattern) === 'covered' &&
      ACTION_RANK[exceptionAction] <= ACTION_RANK[action]
  );
}

function valuePreservesActiveDenies(
  context: PolicyContext,
  policy: ToolPolicy,
  activeDenies: readonly ActiveDeny[],
  narrowedValue: PermissionValue | undefined
): boolean {
  if (activeDenies.length === 0) return true;
  if (narrowedValue === undefined) return false;
  if (narrowedValue === 'deny') return true;
  if (typeof narrowedValue === 'string') return false;
  const entries = Object.entries(narrowedValue);
  return activeDenies.every(deny => {
    let denyIndex = -1;
    for (let index = entries.length - 1; index >= 0; index--) {
      const [pattern, action] = entries[index];
      if (action === 'deny' && (pattern === deny.pattern || pattern === '*')) {
        denyIndex = index;
        break;
      }
    }
    if (denyIndex < 0) return false;
    for (let laterIndex = denyIndex + 1; laterIndex < entries.length; laterIndex++) {
      const [laterPattern, laterAction] = entries[laterIndex];
      if (laterAction !== 'deny' && context.mayCover(laterPattern, deny.pattern)) {
        // A later non-deny rule is safe when the effective session policy itself
        // keeps a later exception covering it at equal or lower restrictiveness.
        if (!ruleIsAllowedBySessionException(context, policy, deny, laterPattern, laterAction)) {
          return false;
        }
      }
    }
    return true;
  });
}

function valueDoesNotWidenActiveDenies(
  context: PolicyContext,
  policy: ToolPolicy,
  activeDenies: readonly ActiveDeny[],
  narrowedValue: PermissionValue | undefined
): boolean {
  if (activeDenies.length === 0) return true;
  if (narrowedValue === undefined || narrowedValue === 'deny') return true;
  const entries: Array<[string, PermissionAction]> =
    typeof narrowedValue === 'string' ? [['*', narrowedValue]] : Object.entries(narrowedValue);
  return activeDenies.every(deny => {
    let denyIndex = -1;
    for (let index = entries.length - 1; index >= 0; index--) {
      const [pattern, action] = entries[index];
      if (action === 'deny' && context.coveredBy(deny.pattern, pattern) === 'covered') {
        denyIndex = index;
        break;
      }
    }
    const start = denyIndex >= 0 ? denyIndex + 1 : 0;
    for (let index = start; index < entries.length; index++) {
      const [pattern, action] = entries[index];
      if (action === 'deny') continue;
      if (!context.mayCover(pattern, deny.pattern)) continue;
      if (!ruleIsAllowedBySessionException(context, policy, deny, pattern, action)) {
        return false;
      }
    }
    return true;
  });
}

function narrowPermissionWithContext(
  context: PolicyContext,
  session: PermissionMap,
  agent: AgentPermission
): PermissionValue | PermissionMap | undefined {
  if (isPermissionAction(agent)) {
    // A flat action covers every tool. A refusal applies as written. A flat
    // allowance is omitted when the session denies any tool, so the session
    // policy governs that agent. A flat ask composes with session denials so
    // denied tools remain denied while allowed and unmentioned tools still ask.
    if (agent === 'deny') return agent;
    if (agent === 'ask') {
      return context.sessionHasDenial() ? composeFlatAsk(session) : agent;
    }
    return context.sessionHasDenial() ? undefined : agent;
  }
  if (typeof agent !== 'object' || agent === null) return undefined;
  const agentEntries = Object.entries(agent);
  const agentEntryIndex = new Map<string, number>();
  agentEntries.forEach(([tool], index) => agentEntryIndex.set(tool, index));
  const narrowed: PermissionMap = {};
  const deferredGlobs: Array<{
    index: number;
    tool: string;
    value: PermissionValue | undefined;
    flatAsk: boolean;
    failed: boolean;
  }> = [];

  for (let entryIndex = 0; entryIndex < agentEntries.length; entryIndex++) {
    const [tool, agentValue] = agentEntries[entryIndex];
    const exactToolKey = !context.sessionHasGlobKey && !hasGlobChars(tool);
    let sessionEntries: Array<[string, PermissionValue]> | undefined;
    const overlappingSessionEntries = (): Array<[string, PermissionValue]> => {
      sessionEntries ??= Object.entries(session).filter(([sessionTool]) =>
        context.mayCover(tool, sessionTool)
      );
      return sessionEntries;
    };
    if (isPermissionAction(agentValue)) {
      if (exactToolKey) {
        const sessionValue = session[tool];
        if (agentValue !== 'deny' && valueHasDenial(sessionValue)) {
          if (agentValue === 'ask') {
            const policy = context.toolPolicy(tool);
            if (policy !== undefined && toolPolicyLeavesNonDeniedCommands(policy)) {
              narrowed[tool] = downgradeToolPolicyToAsk(policy);
            }
          }
          continue;
        }
        narrowed[tool] = valueHasAsk(sessionValue) && agentValue === 'allow' ? 'ask' : agentValue;
        continue;
      }
      if (agentValue === 'deny') {
        narrowed[tool] = agentValue;
        continue;
      }
      const entries = overlappingSessionEntries();
      if (entries.some(([, sessionValue]) => valueHasDenial(sessionValue))) {
        if (agentValue === 'ask') {
          if (tool === '*' && !valueHasDenial(session['*'])) {
            deferredGlobs.push({
              index: entryIndex,
              tool,
              value: 'ask',
              flatAsk: true,
              failed: false,
            });
          } else if (tool !== '*' && hasGlobChars(tool) && Object.hasOwn(session, tool)) {
            deferredGlobs.push({
              index: entryIndex,
              tool,
              value: 'ask',
              flatAsk: true,
              failed: false,
            });
          } else if (!hasGlobChars(tool)) {
            const combined = combineSessionToolPolicy(entries);
            if (combined !== undefined && toolPolicyLeavesNonDeniedCommands(combined)) {
              const rules = downgradeToolPolicyToAsk(combined);
              const actions = Object.values(rules);
              narrowed[tool] =
                rules['*'] === 'ask' && actions.every(action => action === 'ask') ? 'ask' : rules;
            }
          }
        }
        continue;
      }
      narrowed[tool] =
        agentValue === 'allow' && entries.some(([, sessionValue]) => valueHasAsk(sessionValue))
          ? 'ask'
          : agentValue;
      continue;
    }
    if (typeof agentValue !== 'object' || agentValue === null) continue;
    const agentRules: PermissionRuleMap = {};
    // A value that carries no rule, such as the null sentinel an editor writes,
    // is ignored; the remaining rules of the tool still apply.
    for (const [pattern, value] of Object.entries(agentValue)) {
      if (isPermissionAction(value)) agentRules[pattern] = value;
    }
    if (Object.keys(agentRules).length === 0) continue;
    if (exactToolKey) {
      // A flat session action covers every pattern, so it composes as the single
      // wildcard rule and both policies apply to each call. An exact
      // session-order narrowing (such as a prior flat-ask pass over a large
      // command-guard map) is preserved directly in O(N) without NFA sorting.
      const policy = context.toolPolicy(tool);
      if (policy !== undefined && isSessionOrderNarrowing(policy, agentRules)) {
        narrowed[tool] = { ...agentRules };
        continue;
      }
      const rules = composeRuleMap(context, policy, agentRules);
      if (rules !== undefined) narrowed[tool] = rules;
      continue;
    }
    const entries = overlappingSessionEntries();
    if (entries.length === 0 || entries.every(([, sessionValue]) => sessionValue === 'allow')) {
      // The profile's own rules still resolve broadest first, so its most
      // specific pattern is the one the runtime applies last.
      narrowed[tool] = Object.fromEntries(
        agentEntriesBroadestFirst(context, Object.entries(agentRules))
      );
      continue;
    }
    if (!hasGlobChars(tool)) {
      const combined =
        entries.length === 1
          ? context.toolPolicy(entries[0][0])
          : combineSessionToolPolicy(entries);
      if (combined !== undefined && isSessionOrderNarrowing(combined, agentRules)) {
        narrowed[tool] = { ...agentRules };
        continue;
      }
      const rules = composeRuleMap(context, combined, agentRules);
      if (rules !== undefined) narrowed[tool] = rules;
      continue;
    }
    const agentActions = Object.values(agentRules);
    const carriesAskWithoutAllow = agentActions.includes('ask') && !agentActions.includes('allow');
    if (tool === '*' && carriesAskWithoutAllow) {
      const wildcardPolicy = context.toolPolicy('*');
      const composedWildcard =
        wildcardPolicy !== undefined && isSessionOrderNarrowing(wildcardPolicy, agentRules)
          ? { ...agentRules }
          : composeRuleMap(context, wildcardPolicy, agentRules);
      if (composedWildcard !== undefined) {
        deferredGlobs.push({
          index: entryIndex,
          tool,
          value: composedWildcard,
          flatAsk: false,
          failed: false,
        });
        continue;
      }
    }
    if (
      tool !== '*' &&
      hasGlobChars(tool) &&
      Object.hasOwn(session, tool) &&
      carriesAskWithoutAllow
    ) {
      const coveringEntries = entries.filter(
        ([sessionTool]) => context.coveredBy(tool, sessionTool) === 'covered'
      );
      const combined =
        coveringEntries.length > 0 ? combineSessionToolPolicy(coveringEntries) : undefined;
      const ownPolicy = context.toolPolicy(tool);
      let composedGlob: PermissionRuleMap | undefined;
      if (ownPolicy !== undefined && isSessionOrderNarrowing(ownPolicy, agentRules)) {
        composedGlob = { ...agentRules };
      } else if (combined !== undefined && isSessionOrderNarrowing(combined, agentRules)) {
        composedGlob = { ...agentRules };
      } else {
        composedGlob = composeRuleMap(context, combined ?? ownPolicy, agentRules);
      }
      if (composedGlob !== undefined) {
        deferredGlobs.push({
          index: entryIndex,
          tool,
          value: composedGlob,
          flatAsk: false,
          failed: false,
        });
        continue;
      }
    }
    if (Object.hasOwn(session, tool) && tool !== '*') {
      const coveringEntries = entries.filter(
        ([sessionTool]) => context.coveredBy(tool, sessionTool) === 'covered'
      );
      const hasUncoveredRestriction = entries.some(
        ([sessionTool, sessionValue]) =>
          context.coveredBy(tool, sessionTool) !== 'covered' &&
          (valueHasDenial(sessionValue) || valueHasAsk(sessionValue))
      );
      if (!hasUncoveredRestriction && coveringEntries.length > 0) {
        const combined = combineSessionToolPolicy(coveringEntries);
        if (combined !== undefined && isSessionOrderNarrowing(combined, agentRules)) {
          narrowed[tool] = { ...agentRules };
          continue;
        }
        const rules = composeRuleMap(context, combined, agentRules);
        if (rules !== undefined) narrowed[tool] = rules;
        continue;
      }
    }
    // A wildcard/glob tool key can name tools the session policy restricts, so
    // only refusals can safely narrow it further; allowances and asks are
    // dropped rather than risk widening a restriction.
    const denyRules: PermissionRuleMap = {};
    for (const [pattern, action] of Object.entries(agentRules)) {
      if (action === 'deny') denyRules[pattern] = action;
    }
    if (Object.keys(denyRules).length > 0) narrowed[tool] = denyRules;
  }

  if (deferredGlobs.length > 0) {
    const deferredByTool = new Map(deferredGlobs.map(entry => [entry.tool, entry]));
    const sessionEntries = Object.entries(session);
    const sessionToolIndex = new Map<string, number>();
    sessionEntries.forEach(([sessionTool], index) => sessionToolIndex.set(sessionTool, index));
    const outputValueOf = (tool: string): PermissionValue | undefined => {
      const deferred = deferredByTool.get(tool);
      if (deferred !== undefined) return deferred.value;
      return narrowed[tool];
    };
    const outputPositionOf = (tool: string): number | undefined => {
      const deferred = deferredByTool.get(tool);
      if (deferred !== undefined) return deferred.value === undefined ? undefined : deferred.index;
      return Object.hasOwn(narrowed, tool) ? agentEntryIndex.get(tool) : undefined;
    };
    const deferredGlobIsSafe = (deferred: (typeof deferredGlobs)[number]): boolean => {
      const toolSessionIndex = sessionToolIndex.get(deferred.tool);
      for (const [sessionTool, sessionValue] of sessionEntries) {
        if (!valueHasDenial(sessionValue)) continue;
        if (!context.mayCover(deferred.tool, sessionTool)) continue;
        const isOwnKey = sessionTool === deferred.tool;
        if (isOwnKey && !deferred.flatAsk) continue;
        const effectivePolicy = effectiveSessionPolicyForTool(context, session, sessionTool);
        if (effectivePolicy === undefined) continue;
        const activeDenies = getActiveDenies(context, effectivePolicy);
        const pos = outputPositionOf(sessionTool);
        if (pos !== undefined && pos > deferred.index) {
          const narrowedValue = outputValueOf(sessionTool);
          if (narrowedValue === 'deny') continue;
          if (
            typeof narrowedValue === 'object' &&
            narrowedValue !== null &&
            isSessionOrderNarrowing(effectivePolicy, narrowedValue)
          ) {
            continue;
          }
          if (valuePreservesActiveDenies(context, effectivePolicy, activeDenies, narrowedValue)) {
            continue;
          }
          return false;
        }
        const otherSessionIndex = sessionToolIndex.get(sessionTool);
        if (
          toolSessionIndex !== undefined &&
          otherSessionIndex !== undefined &&
          otherSessionIndex < toolSessionIndex
        ) {
          // Only entries proven to cover the whole glob intersection apply to
          // every tool both globs can name. A narrower entry may overlap both
          // globs without applying to their full intersection, so treating its
          // exception as universal would let a narrow allow clear a denial
          // elsewhere in the intersection.
          const combinedPolicy = combineSessionToolPolicy(
            sessionEntries.filter(
              ([sessionKey]) =>
                context.mayCover(deferred.tool, sessionKey) &&
                context.mayCover(sessionTool, sessionKey) &&
                (context.coveredBy(deferred.tool, sessionKey) === 'covered' ||
                  context.coveredBy(sessionTool, sessionKey) === 'covered')
            )
          );
          if (combinedPolicy === undefined) continue;
          const combinedDenies = getActiveDenies(context, combinedPolicy);
          if (
            valueDoesNotWidenActiveDenies(context, combinedPolicy, combinedDenies, deferred.value)
          ) {
            continue;
          }
          return false;
        }
        if (!valuePreservesActiveDenies(context, effectivePolicy, activeDenies, deferred.value)) {
          return false;
        }
      }
      return true;
    };
    let changed = true;
    while (changed) {
      changed = false;
      for (const deferred of deferredGlobs) {
        if (deferred.failed) continue;
        if (deferredGlobIsSafe(deferred)) continue;
        if (deferred.flatAsk || typeof deferred.value !== 'object' || deferred.value === null) {
          deferred.value = undefined;
        } else {
          const denyRules: PermissionRuleMap = {};
          for (const [pattern, action] of Object.entries(deferred.value)) {
            if (action === 'deny') denyRules[pattern] = action;
          }
          deferred.value = Object.keys(denyRules).length > 0 ? denyRules : undefined;
        }
        deferred.failed = true;
        changed = true;
      }
    }
    const ordered: PermissionMap = {};
    for (const [tool] of agentEntries) {
      const deferred = deferredByTool.get(tool);
      if (deferred !== undefined) {
        if (deferred.value !== undefined) ordered[tool] = deferred.value;
        continue;
      }
      if (Object.hasOwn(narrowed, tool)) ordered[tool] = narrowed[tool];
    }
    return Object.keys(ordered).length > 0 ? ordered : undefined;
  }

  return Object.keys(narrowed).length > 0 ? narrowed : undefined;
}

export function narrowProfilePermission(
  session: PermissionMap,
  agent: AgentPermission
): PermissionValue | PermissionMap | undefined {
  return narrowPermissionWithContext(createPolicyContext(session), session, agent);
}

/**
 * Apply the session command policy to each profile agent map. The caller passes
 * the command guard's map, so a session without a guard keeps its profile
 * entries unchanged.
 */
export function narrowProfileAgents(
  session: PermissionMap,
  agents: readonly RuntimeAgentInput[]
): RuntimeAgentInput[] {
  if (Object.keys(session).length === 0) return [...agents];
  const context = createPolicyContext(session);
  return agents.map(agent => {
    if (agent.config.permission === undefined) return agent;
    const permission = narrowPermissionWithContext(context, session, agent.config.permission);
    if (permission === undefined) {
      const { permission: _dropped, ...config } = agent.config;
      return { ...agent, config };
    }
    return { ...agent, config: { ...agent.config, permission } };
  });
}
