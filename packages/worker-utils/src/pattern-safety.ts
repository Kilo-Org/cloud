/**
 * Grammar check for the `pattern` keyword of a webhook body schema.
 *
 * The accepted subset is literals, classes, groups, alternation, lookarounds, quantifiers, and
 * established escapes. Backreferences, quantifiers whose combined repetition exceeds the budget,
 * and a repeated alternation whose branches are not disjoint are outside it and are refused with a
 * message that names the rule.
 */

/** Combined repetitions of quantifiers, above which the pattern is outside the subset. */
const MAX_NESTED_REPEAT = 64;
/** Characters a class may expand to before its content is treated as unconstrained. */
const MAX_CLASS_EXPANSION = 128;

export const PATTERN_ISSUE_MESSAGES = {
  backreference: 'Pattern must not use backreferences',
  nested: 'Pattern must not combine quantifiers that exceed 64 combined repetitions',
  ambiguous: 'Pattern must not repeat alternatives that can match the same characters',
  unsupported: 'Pattern must use supported regular expression syntax',
} as const;

type CharSet = ReadonlySet<string> | 'any';

type PatternNode =
  | { kind: 'zero' }
  | { kind: 'atom'; first: CharSet }
  | { kind: 'reference' }
  | { kind: 'lookaround'; body: PatternNode }
  | { kind: 'sequence'; items: PatternNode[] }
  | { kind: 'alternation'; branches: PatternNode[] }
  | { kind: 'repeat'; min: number; max: number; body: PatternNode };

function charsInRange(from: string, to: string): string[] {
  const chars: string[] = [];
  const start = from.codePointAt(0) ?? 0;
  const end = to.codePointAt(0) ?? 0;
  for (let code = start; code <= end; code++) {
    chars.push(String.fromCodePoint(code));
  }
  return chars;
}

const DIGITS = new Set(charsInRange('0', '9'));
const WORD = new Set([...charsInRange('a', 'z'), ...charsInRange('A', 'Z'), ...DIGITS, '_']);
const SPACES = new Set([
  '\t',
  '\n',
  '\v',
  '\f',
  '\r',
  ' ',
  '\u00a0',
  '\u1680',
  ...charsInRange('\u2000', '\u200a'),
  '\u2028',
  '\u2029',
  '\u202f',
  '\u205f',
  '\u3000',
  '\ufeff',
]);

function union(sets: readonly CharSet[]): CharSet {
  const merged = new Set<string>();
  for (const set of sets) {
    if (set === 'any') return 'any';
    for (const char of set) merged.add(char);
  }
  return merged;
}

function overlaps(left: CharSet, right: CharSet): boolean {
  if (left === 'any' || right === 'any') return true;
  const [small, large] = left.size <= right.size ? [left, right] : [right, left];
  for (const char of small) {
    if (large.has(char)) return true;
  }
  return false;
}

class PatternParser {
  private index = 0;

  constructor(private readonly source: string) {}

  parse(): PatternNode {
    const node = this.alternation();
    if (this.index !== this.source.length) throw new Error('Unexpected pattern syntax');
    return node;
  }

  private alternation(): PatternNode {
    const first = this.sequence();
    const branches: PatternNode[] = [first];
    while (this.source[this.index] === '|') {
      this.index++;
      branches.push(this.sequence());
    }
    return branches.length === 1 ? first : { kind: 'alternation', branches };
  }

  private sequence(): PatternNode {
    const items: PatternNode[] = [];
    while (this.index < this.source.length) {
      const char = this.source[this.index];
      if (char === '|' || char === ')') break;
      items.push(this.term());
    }
    return { kind: 'sequence', items };
  }

  private term(): PatternNode {
    const atom = this.atom();
    const quantifier = this.quantifier();
    if (!quantifier) return atom;
    if (this.source[this.index] === '?') this.index++;
    return { kind: 'repeat', min: quantifier.min, max: quantifier.max, body: atom };
  }

  private quantifier(): { min: number; max: number } | null {
    const char = this.source[this.index];
    if (char === '?') {
      this.index++;
      return { min: 0, max: 1 };
    }
    if (char === '*') {
      this.index++;
      return { min: 0, max: Infinity };
    }
    if (char === '+') {
      this.index++;
      return { min: 1, max: Infinity };
    }
    if (char !== '{') return null;
    const close = this.source.indexOf('}', this.index);
    if (close < 0) throw new Error('Unterminated quantifier');
    const bounds = /^(\d+)(?:,(\d*))?$/.exec(this.source.slice(this.index + 1, close));
    if (!bounds) throw new Error('Invalid quantifier');
    this.index = close + 1;
    const min = Number(bounds[1]);
    const max = bounds[2] === undefined ? min : bounds[2] === '' ? Infinity : Number(bounds[2]);
    if (max < min) throw new Error('Invalid quantifier');
    return { min, max };
  }

  private atom(): PatternNode {
    const char = this.source[this.index];
    if (char === undefined) throw new Error('Unexpected end of pattern');
    this.index++;
    switch (char) {
      case '(':
        return this.group();
      case '[':
        return this.characterClass();
      case '.':
        return { kind: 'atom', first: 'any' };
      case '^':
      case '$':
        return { kind: 'zero' };
      case '\\':
        return this.escape(false);
      default: {
        if ('*+?{}]|)'.includes(char)) throw new Error('Unexpected quantifier or bracket');
        const literal = this.codePointAt(this.index - 1);
        this.index = this.index - 1 + literal.length;
        return { kind: 'atom', first: new Set([literal.char]) };
      }
    }
  }

  /** The code point starting at `index`, so astral characters stay one atom. */
  private codePointAt(index: number): { char: string; length: number } {
    const code = this.source.codePointAt(index);
    if (code === undefined) throw new Error('Unexpected end of pattern');
    const char = String.fromCodePoint(code);
    return { char, length: char.length };
  }

  private group(): PatternNode {
    let lookaround = false;
    if (this.source[this.index] === '?') {
      this.index++;
      const marker = this.source[this.index];
      if (marker === ':') {
        this.index++;
      } else if (marker === '=' || marker === '!') {
        lookaround = true;
        this.index++;
      } else if (marker === '<') {
        const next = this.source[this.index + 1];
        if (next === '=' || next === '!') {
          lookaround = true;
          this.index += 2;
        } else {
          const close = this.source.indexOf('>', this.index);
          if (close < 0) throw new Error('Unterminated group name');
          this.index = close + 1;
        }
      } else {
        throw new Error('Unsupported group');
      }
    }
    const body = this.alternation();
    if (this.source[this.index] !== ')') throw new Error('Unterminated group');
    this.index++;
    return lookaround ? { kind: 'lookaround', body } : body;
  }

  private classEscape(): { kind: 'char'; char: string } | { kind: 'set'; set: CharSet } {
    const char = this.source[this.index];
    if (char === undefined) throw new Error('Unterminated escape');
    this.index++;
    switch (char) {
      case 'd':
        return { kind: 'set', set: DIGITS };
      case 'w':
        return { kind: 'set', set: WORD };
      case 's':
        return { kind: 'set', set: SPACES };
      case 'D':
      case 'W':
      case 'S':
      case 'p':
      case 'P':
        if ((char === 'p' || char === 'P') && this.source[this.index] === '{') {
          const close = this.source.indexOf('}', this.index);
          if (close < 0) throw new Error('Unterminated property escape');
          this.index = close + 1;
        }
        return { kind: 'set', set: 'any' };
      case 'b':
        return { kind: 'char', char: '\b' };
      default:
        return { kind: 'char', char: this.escapedChar(char) };
    }
  }

  /** Decodes the escape body after the backslash into a single Unicode code point. */
  private escapedChar(char: string): string {
    const readHex = (length: number): number => {
      const digits = this.source.slice(this.index, this.index + length);
      if (!/^[0-9a-fA-F]+$/.test(digits) || digits.length !== length) {
        throw new Error('Invalid escape');
      }
      this.index += length;
      return Number.parseInt(digits, 16);
    };
    switch (char) {
      case 'x':
        return String.fromCharCode(readHex(2));
      case 'u': {
        if (this.source[this.index] !== '{') {
          const code = readHex(4);
          if (
            code >= 0xd800 &&
            code <= 0xdbff &&
            this.source[this.index] === '\\' &&
            this.source[this.index + 1] === 'u'
          ) {
            const trailDigits = this.source.slice(this.index + 2, this.index + 6);
            if (/^[0-9a-fA-F]{4}$/.test(trailDigits)) {
              const trail = Number.parseInt(trailDigits, 16);
              if (trail >= 0xdc00 && trail <= 0xdfff) {
                this.index += 6;
                return String.fromCodePoint(((code - 0xd800) << 10) + (trail - 0xdc00) + 0x10000);
              }
            }
          }
          return String.fromCharCode(code);
        }
        const close = this.source.indexOf('}', this.index);
        if (close < 0) throw new Error('Unterminated escape');
        const digits = this.source.slice(this.index + 1, close);
        if (!/^[0-9a-fA-F]+$/.test(digits)) throw new Error('Invalid escape');
        this.index = close + 1;
        return String.fromCodePoint(Number.parseInt(digits, 16));
      }
      case 'c': {
        const letter = this.source[this.index];
        if (letter === undefined || !/[a-zA-Z]/.test(letter)) throw new Error('Invalid escape');
        this.index++;
        return String.fromCharCode(letter.toUpperCase().charCodeAt(0) - 64);
      }
      case 'f':
        return '\f';
      case 'n':
        return '\n';
      case 'r':
        return '\r';
      case 't':
        return '\t';
      case 'v':
        return '\v';
      case '0':
        return '\0';
      default:
        return char;
    }
  }

  private escape(inClass: boolean): PatternNode {
    const char = this.source[this.index];
    if (char === undefined) throw new Error('Unterminated escape');
    this.index++;
    if (char >= '1' && char <= '9') {
      while (/[0-9]/.test(this.source[this.index] ?? '')) this.index++;
      return inClass ? { kind: 'atom', first: 'any' } : { kind: 'reference' };
    }
    if (char === 'k') {
      if (this.source[this.index] !== '<') throw new Error('Unsupported reference');
      const close = this.source.indexOf('>', this.index);
      if (close < 0) throw new Error('Unterminated reference');
      this.index = close + 1;
      return inClass ? { kind: 'atom', first: 'any' } : { kind: 'reference' };
    }
    if (char === 'p' || char === 'P') {
      if (this.source[this.index] === '{') {
        const close = this.source.indexOf('}', this.index);
        if (close < 0) throw new Error('Unterminated property escape');
        this.index = close + 1;
      }
      return { kind: 'atom', first: 'any' };
    }
    if (char === 'b' || char === 'B') {
      return inClass ? { kind: 'atom', first: new Set(['\b']) } : { kind: 'zero' };
    }
    if (char === 'd') return { kind: 'atom', first: DIGITS };
    if (char === 'w') return { kind: 'atom', first: WORD };
    if (char === 's') return { kind: 'atom', first: SPACES };
    if (char === 'D' || char === 'W' || char === 'S') return { kind: 'atom', first: 'any' };
    const literal = this.escapedChar(char);
    return { kind: 'atom', first: new Set([literal]) };
  }

  private readClassAtom(): { kind: 'char'; char: string } | { kind: 'set'; set: CharSet } {
    if (this.source[this.index] === '\\') {
      this.index++;
      return this.classEscape();
    }
    const literal = this.codePointAt(this.index);
    this.index += literal.length;
    return { kind: 'char', char: literal.char };
  }

  private characterClass(): PatternNode {
    const negated = this.source[this.index] === '^';
    if (negated) this.index++;
    let chars: Set<string> | 'any' = new Set();
    const add = (value: CharSet) => {
      if (chars === 'any') return;
      if (value === 'any') {
        chars = 'any';
        return;
      }
      for (const char of value) chars.add(char);
      if (chars.size > MAX_CLASS_EXPANSION) chars = 'any';
    };
    for (;;) {
      const unit = this.source[this.index];
      if (unit === undefined) throw new Error('Unterminated class');
      if (unit === ']') {
        this.index++;
        return { kind: 'atom', first: negated ? 'any' : chars };
      }
      const start = this.readClassAtom();
      if (
        this.source[this.index] === '-' &&
        this.source[this.index + 1] !== undefined &&
        this.source[this.index + 1] !== ']'
      ) {
        if (start.kind !== 'char') throw new Error('Invalid range');
        this.index++;
        const end = this.readClassAtom();
        if (end.kind !== 'char') throw new Error('Invalid range');
        const from = start.char.codePointAt(0) ?? 0;
        const to = end.char.codePointAt(0) ?? 0;
        if (to < from) throw new Error('Invalid range');
        if (to - from > MAX_CLASS_EXPANSION) {
          chars = 'any';
          continue;
        }
        add(new Set(charsInRange(start.char, end.char)));
        continue;
      }
      add(start.kind === 'char' ? new Set([start.char]) : start.set);
    }
  }
}

const emptiness = new WeakMap<PatternNode, boolean>();
const firstSets = new WeakMap<PatternNode, CharSet>();
const lastSets = new WeakMap<PatternNode, CharSet>();
const allCharSets = new WeakMap<PatternNode, CharSet>();
const consumers = new WeakMap<PatternNode, boolean>();
const branchingLookarounds = new WeakMap<PatternNode, boolean>();

function canBeEmpty(node: PatternNode): boolean {
  const cached = emptiness.get(node);
  if (cached !== undefined) return cached;
  const empty = computeCanBeEmpty(node);
  emptiness.set(node, empty);
  return empty;
}

function computeCanBeEmpty(node: PatternNode): boolean {
  switch (node.kind) {
    case 'zero':
    case 'lookaround':
    case 'reference':
      return true;
    case 'atom':
      return false;
    case 'repeat':
      return node.min === 0 || canBeEmpty(node.body);
    case 'alternation':
      return node.branches.some(canBeEmpty);
    case 'sequence':
      return node.items.every(canBeEmpty);
  }
}

function firstSet(node: PatternNode): CharSet {
  const cached = firstSets.get(node);
  if (cached !== undefined) return cached;
  const first = computeFirstSet(node);
  firstSets.set(node, first);
  return first;
}

function computeFirstSet(node: PatternNode): CharSet {
  switch (node.kind) {
    case 'zero':
    case 'lookaround':
      return new Set<string>();
    case 'atom':
      return node.first;
    case 'reference':
      return 'any';
    case 'repeat':
      return node.max === 0 ? new Set<string>() : firstSet(node.body);
    case 'alternation':
      return union(node.branches.map(firstSet));
    case 'sequence': {
      let first: CharSet = new Set<string>();
      for (const item of node.items) {
        first = union([first, firstSet(item)]);
        if (!canBeEmpty(item)) break;
      }
      return first;
    }
  }
}

/** Characters a node can consume last, mirroring `firstSet`. */
function lastSet(node: PatternNode): CharSet {
  const cached = lastSets.get(node);
  if (cached !== undefined) return cached;
  const last = computeLastSet(node);
  lastSets.set(node, last);
  return last;
}

function computeLastSet(node: PatternNode): CharSet {
  switch (node.kind) {
    case 'zero':
    case 'lookaround':
      return new Set<string>();
    case 'atom':
      return node.first;
    case 'reference':
      return 'any';
    case 'repeat':
      return node.max === 0 ? new Set<string>() : lastSet(node.body);
    case 'alternation':
      return union(node.branches.map(lastSet));
    case 'sequence': {
      let last: CharSet = new Set<string>();
      for (let index = node.items.length - 1; index >= 0; index--) {
        const item = node.items[index];
        if (item === undefined) continue;
        last = union([last, lastSet(item)]);
        if (!canBeEmpty(item)) break;
      }
      return last;
    }
  }
}

/** All characters a node can consume (or inspect in a lookaround) at any position. */
function allChars(node: PatternNode): CharSet {
  const cached = allCharSets.get(node);
  if (cached !== undefined) return cached;
  const chars = computeAllChars(node);
  allCharSets.set(node, chars);
  return chars;
}

function computeAllChars(node: PatternNode): CharSet {
  switch (node.kind) {
    case 'zero':
      return new Set<string>();
    case 'lookaround':
      return allChars(node.body);
    case 'atom':
      return node.first;
    case 'reference':
      return 'any';
    case 'repeat':
      return node.max === 0 ? new Set<string>() : allChars(node.body);
    case 'alternation':
      return union(node.branches.map(allChars));
    case 'sequence':
      return union(node.items.map(allChars));
  }
}

/** Whether the node consumes characters. */
function consumesChars(node: PatternNode): boolean {
  const cached = consumers.get(node);
  if (cached !== undefined) return cached;
  const consumes = computeConsumesChars(node);
  consumers.set(node, consumes);
  return consumes;
}

function computeConsumesChars(node: PatternNode): boolean {
  switch (node.kind) {
    case 'zero':
    case 'lookaround':
      return false;
    case 'atom':
    case 'reference':
      return true;
    case 'repeat':
      return node.max > 0 && consumesChars(node.body);
    case 'alternation':
      return node.branches.some(consumesChars);
    case 'sequence':
      return node.items.some(consumesChars);
  }
}

/** Product of two repetition counts, saturated at Infinity. */
function product(left: number, right: number): number {
  if (left === Infinity || right === Infinity) return Infinity;
  return Math.min(left * right, Number.MAX_SAFE_INTEGER);
}

/** Exponentiation of a repetition count, short-circuiting once above MAX_NESTED_REPEAT. */
function power(base: number, exponent: number): number {
  if (base <= 1 || exponent === 0) return 1;
  if (base === Infinity || exponent === Infinity) return Infinity;
  let result = 1;
  for (let step = 0; step < exponent; step++) {
    result = product(result, base);
    if (result > MAX_NESTED_REPEAT) return result;
  }
  return result;
}

const repeatFactors = new WeakMap<PatternNode, number>();
const concatenatedRepeatFactors = new WeakMap<PatternNode, number>();
const internalAmbiguities = new WeakMap<PatternNode, boolean>();
const ambiguityIssues = new WeakMap<PatternNode, string | null>();

/** Combined repetition count within the node, saturated at Infinity. */
function repeatFactor(node: PatternNode): number {
  const cached = repeatFactors.get(node);
  if (cached !== undefined) return cached;
  const factor = computeRepeatFactor(node);
  repeatFactors.set(node, factor);
  return factor;
}

function computeRepeatFactor(node: PatternNode): number {
  switch (node.kind) {
    case 'zero':
    case 'atom':
    case 'reference':
      return 1;
    case 'lookaround':
      return repeatFactor(node.body);
    case 'sequence':
      return node.items.reduce(
        (factor, item) => Math.max(factor, repeatFactor(item)),
        concatenatedRepeatFactor(node)
      );
    case 'alternation': {
      if (ambiguityIssue(node) !== null) {
        let total = 0;
        for (const branch of node.branches) {
          const factor = repeatFactor(branch);
          if (factor === Infinity) return Infinity;
          total = Math.min(total + factor, Number.MAX_SAFE_INTEGER);
        }
        return Math.max(total, 2);
      }
      return node.branches.reduce((factor, branch) => Math.max(factor, repeatFactor(branch)), 1);
    }
    case 'repeat': {
      if (node.max === 0) return 1;
      const inner = repeatFactor(node.body);
      if (inner === 1) {
        if (node.min === node.max) return 1;
        return node.min === 0 && node.max === 1 ? 2 : node.max;
      }
      if (node.max === 1) {
        return node.min === 0 ? product(2, inner) : inner;
      }
      return power(inner, node.max);
    }
  }
}

/** Whether the node contains a lookaround whose body can backtrack or nests a branching lookaround. */
function hasBranchingLookaround(node: PatternNode): boolean {
  const cached = branchingLookarounds.get(node);
  if (cached !== undefined) return cached;
  const found = computeHasBranchingLookaround(node);
  branchingLookarounds.set(node, found);
  return found;
}

function computeHasBranchingLookaround(node: PatternNode): boolean {
  switch (node.kind) {
    case 'zero':
    case 'atom':
    case 'reference':
      return false;
    case 'lookaround':
      return repeatFactor(node.body) > 1 || hasBranchingLookaround(node.body);
    case 'repeat':
      return node.max > 0 && hasBranchingLookaround(node.body);
    case 'alternation':
      return node.branches.some(hasBranchingLookaround);
    case 'sequence':
      return node.items.some(hasBranchingLookaround);
  }
}

/** Whether the node can backtrack internally across multiple paths of the same length. */
function hasInternalAmbiguity(node: PatternNode): boolean {
  const cached = internalAmbiguities.get(node);
  if (cached !== undefined) return cached;
  const ambiguous = computeHasInternalAmbiguity(node);
  internalAmbiguities.set(node, ambiguous);
  return ambiguous;
}

function computeHasInternalAmbiguity(node: PatternNode): boolean {
  switch (node.kind) {
    case 'zero':
    case 'atom':
    case 'reference':
    case 'lookaround':
      return false;
    case 'alternation':
      return ambiguityIssue(node) !== null || node.branches.some(hasInternalAmbiguity);
    case 'sequence':
      return concatenatedRepeatFactor(node) > 1 || node.items.some(hasInternalAmbiguity);
    case 'repeat': {
      if (node.max === 0) return false;
      if (hasInternalAmbiguity(node.body)) return true;
      return node.max > 1 && repeatFactor(node.body) > 1;
    }
  }
}

function concatenatedRepeatFactor(node: PatternNode): number {
  if (node.kind !== 'sequence') return 1;
  const cached = concatenatedRepeatFactors.get(node);
  if (cached !== undefined) return cached;
  const items = node.items.filter(item => consumesChars(item) || repeatFactor(item) > 1);
  const one: number[] = [];
  const two: number[] = [];
  const root: number[] = [];
  const componentFactor: number[] = [];
  let combined = 1;
  const findRoot = (idx: number): number => {
    let cur = idx;
    while (root[cur] !== cur) {
      const parent = root[cur];
      if (parent === undefined) break;
      cur = parent;
    }
    return cur;
  };
  for (const [index, item] of items.entries()) {
    const factor = repeatFactor(item);
    if (hasBranchingLookaround(item) && factor > 1) {
      let precedingAmbiguous = 1;
      for (let prev = 0; prev < index; prev++) {
        if (root[prev] !== prev) continue;
        const prevFactor = componentFactor[prev] ?? 0;
        if (prevFactor > 1) precedingAmbiguous = product(precedingAmbiguous, prevFactor);
      }
      if (precedingAmbiguous > 1) {
        combined = Math.max(combined, product(precedingAmbiguous, factor));
      }
    }
    const itemAmbiguous = hasInternalAmbiguity(item) && factor > 1;
    root.push(index);
    componentFactor.push(itemAmbiguous ? factor : 0);
    const itemAll = allChars(item);
    const itemFirst = firstSet(item);
    let bestOne = factor > 1 ? factor : 0;
    let bestTwo = 0;
    let afterPrevFirst: CharSet = itemFirst;
    let skippedNonEmpty = false;
    let mergedPreExisting = 0;
    const merge = (leftIndex: number) => {
      const leftRoot = findRoot(leftIndex);
      const rightRoot = findRoot(index);
      if (leftRoot === rightRoot) return;
      const leftVal = componentFactor[leftRoot] ?? 0;
      const rightVal = componentFactor[rightRoot] ?? 0;
      if (leftVal > 1) mergedPreExisting++;
      root[rightRoot] = leftRoot;
      if (leftVal > 1 && rightVal > 1) {
        const merged = product(leftVal, rightVal);
        componentFactor[leftRoot] = merged;
        combined = Math.max(combined, merged);
      } else {
        componentFactor[leftRoot] = Math.max(leftVal, rightVal);
      }
    };
    for (let left = index - 1; left >= 0; left--) {
      const previous = items[left];
      if (previous === undefined) continue;
      const connected =
        (consumesChars(previous) &&
          hasBranchingLookaround(item) &&
          overlaps(allChars(previous), itemAll)) ||
        (!skippedNonEmpty && overlaps(lastSet(previous), itemFirst)) ||
        (overlaps(firstSet(previous), afterPrevFirst) && overlaps(lastSet(previous), itemAll));
      if (connected) {
        const beforeTwo = two[left] ?? 0;
        const beforeOne = one[left] ?? 0;
        if (beforeTwo > 0) {
          bestTwo = Math.max(bestTwo, product(beforeTwo, factor));
          merge(left);
        }
        if (beforeOne > 0) {
          if (factor > 1) bestTwo = Math.max(bestTwo, product(beforeOne, factor));
          else bestOne = Math.max(bestOne, beforeOne);
          merge(left);
        }
      }
      if (canBeEmpty(previous)) {
        afterPrevFirst = union([firstSet(previous), afterPrevFirst]);
        continue;
      }
      if (overlaps(allChars(previous), itemAll)) {
        afterPrevFirst = firstSet(previous);
        skippedNonEmpty = true;
        continue;
      }
      break;
    }
    one.push(bestOne);
    two.push(bestTwo);
    const itemRoot = findRoot(index);
    if (!itemAmbiguous && factor > 1 && mergedPreExisting >= 2) {
      const withBridge = product(componentFactor[itemRoot] ?? 1, factor);
      componentFactor[itemRoot] = Math.max(componentFactor[itemRoot] ?? 0, withBridge);
      combined = Math.max(combined, withBridge);
    }
    componentFactor[itemRoot] = Math.max(componentFactor[itemRoot] ?? 0, bestTwo);
    combined = Math.max(combined, bestTwo);
  }
  let independentProduct = 1;
  let independentCount = 0;
  for (let index = 0; index < items.length; index++) {
    if (root[index] !== index) continue;
    const factor = componentFactor[index] ?? 0;
    if (factor > 1) {
      independentProduct = product(independentProduct, factor);
      independentCount++;
    }
  }
  if (independentCount >= 2) {
    combined = Math.max(combined, independentProduct);
  }
  concatenatedRepeatFactors.set(node, combined);
  return combined;
}

/**
 * The first two characters a branch must consume, or null when that cannot be stated simply.
 * Two branches whose first characters match can still be told apart when both need a second
 * character and those second characters are disjoint.
 */
function literalPrefix(node: PatternNode): CharSet[] | null {
  switch (node.kind) {
    case 'zero':
    case 'lookaround':
      return [];
    case 'atom':
      return [node.first];
    case 'reference':
    case 'repeat':
    case 'alternation':
      return null;
    case 'sequence': {
      const chars: CharSet[] = [];
      for (const item of node.items) {
        const prefix = literalPrefix(item);
        if (prefix === null) return null;
        chars.push(...prefix);
        if (chars.length >= 2) return chars.slice(0, 2);
      }
      return chars;
    }
  }
}

function ambiguityIssue(node: PatternNode): string | null {
  const cached = ambiguityIssues.get(node);
  if (cached !== undefined) return cached;
  const issue = computeAmbiguityIssue(node);
  ambiguityIssues.set(node, issue);
  return issue;
}

function computeAmbiguityIssue(node: PatternNode): string | null {
  switch (node.kind) {
    case 'alternation': {
      if (node.branches.some(canBeEmpty)) return PATTERN_ISSUE_MESSAGES.ambiguous;
      const sets = node.branches.map(firstSet);
      const prefixes = node.branches.map(literalPrefix);
      for (let left = 0; left + 1 < sets.length; left++) {
        const current = sets[left];
        if (current === undefined) continue;
        for (let right = left + 1; right < sets.length; right++) {
          const other = sets[right];
          if (other === undefined || !overlaps(current, other)) continue;
          const second = prefixes[left]?.[1];
          const otherSecond = prefixes[right]?.[1];
          if (second !== undefined && otherSecond !== undefined && !overlaps(second, otherSecond)) {
            continue;
          }
          return PATTERN_ISSUE_MESSAGES.ambiguous;
        }
      }
      for (const branch of node.branches) {
        const issue = ambiguityIssue(branch);
        if (issue) return issue;
      }
      return null;
    }
    case 'sequence': {
      for (const item of node.items) {
        const issue = ambiguityIssue(item);
        if (issue) return issue;
      }
      return null;
    }
    case 'repeat':
      return ambiguityIssue(node.body);
    case 'lookaround':
      return ambiguityIssue(node.body);
    default:
      return null;
  }
}

function firstIssue(node: PatternNode): string | null {
  switch (node.kind) {
    case 'reference':
      return PATTERN_ISSUE_MESSAGES.backreference;
    case 'repeat': {
      const bodyIssue = firstIssue(node.body);
      if (bodyIssue) return bodyIssue;
      if (node.max === 0) return null;
      const ambiguity = node.max > 1 ? ambiguityIssue(node.body) : null;
      if (ambiguity) return ambiguity;
      if (node.max > 1 && canBeEmpty(node.body)) {
        return PATTERN_ISSUE_MESSAGES.nested;
      }
      const inner = repeatFactor(node.body);
      if (node.max > 1 && inner > 1 && power(inner, node.max) > MAX_NESTED_REPEAT) {
        return PATTERN_ISSUE_MESSAGES.nested;
      }
      if (node.min === 0 && node.max === 1 && canBeEmpty(node.body)) {
        return PATTERN_ISSUE_MESSAGES.nested;
      }
      return null;
    }
    case 'sequence': {
      for (const item of node.items) {
        const issue = firstIssue(item);
        if (issue) return issue;
      }
      if (concatenatedRepeatFactor(node) > MAX_NESTED_REPEAT) {
        return PATTERN_ISSUE_MESSAGES.nested;
      }
      return null;
    }
    case 'alternation': {
      for (const branch of node.branches) {
        const issue = firstIssue(branch);
        if (issue) return issue;
      }
      return null;
    }
    case 'lookaround':
      return firstIssue(node.body);
    default:
      return null;
  }
}

/** The first rule of the accepted subset the pattern breaks, or null when it is inside it. */
export function patternSafetyIssue(source: string): string | null {
  let node: PatternNode;
  try {
    node = new PatternParser(source).parse();
  } catch {
    return PATTERN_ISSUE_MESSAGES.unsupported;
  }
  return firstIssue(node);
}
