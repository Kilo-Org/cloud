// A small Thompson-NFA evaluator for multiline regular expressions. Native
// backtracking can rescan the whole tail from every line start, which grows
// quadratically on long inputs when a pattern combines line anchors with a
// terminator-matching atom such as \s. The evaluator below keeps exact
// ECMAScript matching semantics for the supported syntax while advancing a
// bounded state set once per input position. Constructs outside the supported
// subset return null so the caller can fall back to the native engine.

type CharTest = (input: string) => boolean;
type AssertionTest = (input: string, index: number) => boolean;

type RegexNode =
  | { kind: 'empty' }
  | { kind: 'char'; test: CharTest }
  | { kind: 'assert'; test: AssertionTest }
  | { kind: 'sequence'; items: RegexNode[] }
  | { kind: 'alternation'; options: RegexNode[] }
  | { kind: 'repeat'; node: RegexNode; min: number; max: number | null };

type CharInstruction = { op: 'char'; test: CharTest; next: number };
type AssertInstruction = { op: 'assert'; test: AssertionTest; next: number };
type JumpInstruction = { op: 'jump'; next: number };
type SplitInstruction = { op: 'split'; next: number; alternative: number };
type MatchInstruction = { op: 'match' };
type Instruction =
  | CharInstruction
  | AssertInstruction
  | JumpInstruction
  | SplitInstruction
  | MatchInstruction;

type PatchField = 'next' | 'alternative';
type Patch = { index: number; field: PatchField };
type Fragment = { start: number; holes: Patch[] };

const MAX_REPEAT = 512;
const MAX_INSTRUCTIONS = 4096;
const CHAR_TEST_CACHE_LIMIT = 128;

class InstructionLimitError extends Error {
  constructor() {
    super('regex instruction limit exceeded');
    this.name = 'InstructionLimitError';
  }
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function isLineTerminator(code: number): boolean {
  return code === 0x0a || code === 0x0d || code === 0x2028 || code === 0x2029;
}

function isDecimalDigit(code: number): boolean {
  return code >= 0x30 && code <= 0x39;
}

function isHexDigit(code: number): boolean {
  return (
    (code >= 0x30 && code <= 0x39) ||
    (code >= 0x41 && code <= 0x46) ||
    (code >= 0x61 && code <= 0x66)
  );
}

function hasHexDigits(source: string, start: number, count: number): boolean {
  if (start + count > source.length) return false;
  for (let i = 0; i < count; i++) {
    if (!isHexDigit(source.charCodeAt(start + i))) return false;
  }
  return true;
}

function isAsciiLetter(code: number): boolean {
  return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
}

function escapeLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function countCapturingGroups(source: string): number {
  let count = 0;
  let inClass = false;
  for (let i = 0; i < source.length; i++) {
    const ch = source.charAt(i);
    if (ch === '\\') {
      i++;
      continue;
    }
    if (inClass) {
      if (ch === ']') inClass = false;
      continue;
    }
    if (ch === '[') {
      inClass = true;
      continue;
    }
    if (ch !== '(') continue;
    if (source.charAt(i + 1) !== '?') {
      count++;
    } else if (
      source.charAt(i + 2) === '<' &&
      source.charAt(i + 3) !== '=' &&
      source.charAt(i + 3) !== '!'
    ) {
      count++;
    }
  }
  return count;
}

class PatternParser {
  private readonly source: string;
  private readonly flags: string;
  private readonly atomFlags: string;
  private readonly usesUnicode: boolean;
  private readonly multiline: boolean;
  private readonly capturingGroups: number;
  private pos = 0;

  constructor(source: string, flags: string) {
    this.source = source;
    this.flags = flags;
    this.atomFlags = Array.from(flags)
      .filter(flag => flag === 'i' || flag === 'u' || flag === 's')
      .join('');
    this.usesUnicode = flags.includes('u') || flags.includes('v');
    this.multiline = flags.includes('m');
    this.capturingGroups = countCapturingGroups(source);
  }

  parse(): RegexNode | null {
    if (this.flags.includes('v')) return null;
    const node = this.parseAlternation();
    if (!node || this.pos !== this.source.length) return null;
    return node;
  }

  private createMatcher(source: string): RegExp | null {
    try {
      return new RegExp(`^(?:${source})$`, this.atomFlags);
    } catch {
      return null;
    }
  }

  private createCharNode(source: string): RegexNode | null {
    const regex = this.createMatcher(source);
    if (!regex) return null;
    const cache = new Map<string, boolean>();
    return {
      kind: 'char',
      test: (value: string): boolean => {
        const cached = cache.get(value);
        if (cached !== undefined) return cached;
        const matched = regex.test(value);
        if (cache.size < CHAR_TEST_CACHE_LIMIT) cache.set(value, matched);
        return matched;
      },
    };
  }

  private createLiteralNode(value: string): RegexNode | null {
    return this.createCharNode(escapeLiteral(value));
  }

  private createAssertionNode(kind: '^' | '$' | 'b' | 'B'): RegexNode | null {
    const multiline = this.multiline;
    if (kind === '^') {
      return {
        kind: 'assert',
        test: (input, index) =>
          index === 0 || (multiline && isLineTerminator(input.charCodeAt(index - 1))),
      };
    }
    if (kind === '$') {
      return {
        kind: 'assert',
        test: (input, index) =>
          index === input.length || (multiline && isLineTerminator(input.charCodeAt(index))),
      };
    }
    const wordRegex = this.createMatcher('\\w');
    if (!wordRegex) return null;
    const isWord = (value: string): boolean => wordRegex.test(value);
    const isBoundary = (input: string, index: number): boolean => {
      const before = index > 0 ? input.charAt(index - 1) : '';
      const after = index < input.length ? input.charAt(index) : '';
      return isWord(before) !== isWord(after);
    };
    return {
      kind: 'assert',
      test:
        kind === 'b'
          ? (input, index) => isBoundary(input, index)
          : (input, index) => !isBoundary(input, index),
    };
  }

  private parseAlternation(): RegexNode | null {
    const options: RegexNode[] = [];
    const first = this.parseSequence();
    if (!first) return null;
    options.push(first);
    while (this.pos < this.source.length && this.source.charAt(this.pos) === '|') {
      this.pos++;
      const next = this.parseSequence();
      if (!next) return null;
      options.push(next);
    }
    if (options.length === 1) {
      const only = options[0];
      return only ?? null;
    }
    return { kind: 'alternation', options };
  }

  private parseSequence(): RegexNode | null {
    const items: RegexNode[] = [];
    while (this.pos < this.source.length) {
      const ch = this.source.charAt(this.pos);
      if (ch === ')' || ch === '|') break;
      const item = this.parseTerm();
      if (!item) return null;
      items.push(item);
    }
    if (items.length === 0) return { kind: 'empty' };
    if (items.length === 1) {
      const only = items[0];
      return only ?? null;
    }
    return { kind: 'sequence', items };
  }

  private parseTerm(): RegexNode | null {
    const atom = this.parseAtom();
    if (!atom) return null;
    const quantifier = this.parseQuantifier();
    if (quantifier === 'bail') return null;
    if (!quantifier) return atom;
    return { kind: 'repeat', node: atom, min: quantifier.min, max: quantifier.max };
  }

  private parseQuantifier(): { min: number; max: number | null } | 'bail' | null {
    const ch = this.source.charAt(this.pos);
    let min: number;
    let max: number | null;
    if (ch === '*') {
      min = 0;
      max = null;
      this.pos++;
    } else if (ch === '+') {
      min = 1;
      max = null;
      this.pos++;
    } else if (ch === '?') {
      min = 0;
      max = 1;
      this.pos++;
    } else if (ch === '{') {
      const parsed = this.readBraceQuantifier();
      if (parsed === 'bail') return 'bail';
      if (!parsed) return null;
      min = parsed.min;
      max = parsed.max;
      this.pos = parsed.end;
    } else {
      return null;
    }
    if (this.source.charAt(this.pos) === '?') this.pos++;
    if (min > MAX_REPEAT || (max !== null && max > MAX_REPEAT)) return 'bail';
    return { min, max };
  }

  private readBraceQuantifier(): { min: number; max: number | null; end: number } | 'bail' | null {
    const match = /^\{(\d+)(?:,(\d*))?\}/.exec(this.source.slice(this.pos));
    if (!match) return null;
    const minText: string | undefined = match[1];
    if (minText === undefined) return null;
    const maxText: string | undefined = match[2];
    const hasComma = match[0].includes(',');
    const min = Number(minText);
    const max = !hasComma ? min : maxText === undefined || maxText === '' ? null : Number(maxText);
    if (!Number.isSafeInteger(min) || (max !== null && !Number.isSafeInteger(max))) return 'bail';
    if (min > MAX_REPEAT || (max !== null && max > MAX_REPEAT)) return 'bail';
    return { min, max, end: this.pos + match[0].length };
  }

  private parseAtom(): RegexNode | null {
    const ch = this.source.charAt(this.pos);
    if (ch === '^') {
      this.pos++;
      return this.createAssertionNode('^');
    }
    if (ch === '$') {
      this.pos++;
      return this.createAssertionNode('$');
    }
    if (ch === '.') {
      this.pos++;
      return this.createCharNode('.');
    }
    if (ch === '[') return this.parseCharClass();
    if (ch === '(') return this.parseGroup();
    if (ch === '\\') return this.parseEscape();
    if (ch === '*' || ch === '+' || ch === '?' || ch === ')') return null;
    let literal = ch;
    this.pos++;
    if (
      this.usesUnicode &&
      isHighSurrogate(ch.charCodeAt(0)) &&
      this.pos < this.source.length &&
      isLowSurrogate(this.source.charCodeAt(this.pos))
    ) {
      literal += this.source.charAt(this.pos);
      this.pos++;
    }
    return this.createLiteralNode(literal);
  }

  private parseCharClass(): RegexNode | null {
    const start = this.pos;
    let index = this.pos + 1;
    let closed = false;
    while (index < this.source.length) {
      const ch = this.source.charAt(index);
      if (ch === '\\') {
        index += 2;
        continue;
      }
      if (ch === ']') {
        index++;
        closed = true;
        break;
      }
      index++;
    }
    if (!closed) return null;
    this.pos = index;
    return this.createCharNode(this.source.slice(start, index));
  }

  private parseGroup(): RegexNode | null {
    this.pos++;
    const ch = this.source.charAt(this.pos);
    if (ch === '?') {
      const kind = this.source.charAt(this.pos + 1);
      if (kind === ':') {
        this.pos += 2;
      } else if (kind === '=' || kind === '!') {
        return null;
      } else if (kind === '<') {
        const next = this.source.charAt(this.pos + 2);
        if (next === '=' || next === '!') return null;
        const close = this.source.indexOf('>', this.pos + 2);
        if (close === -1) return null;
        this.pos = close + 1;
      } else {
        return null;
      }
    }
    const node = this.parseAlternation();
    if (!node) return null;
    if (this.source.charAt(this.pos) !== ')') return null;
    this.pos++;
    return node;
  }

  private parseEscape(): RegexNode | null {
    const source = this.source;
    const start = this.pos;
    const next = source.charAt(start + 1);
    if (!next) return null;
    if (next === 'b' || next === 'B') {
      this.pos += 2;
      return this.createAssertionNode(next === 'b' ? 'b' : 'B');
    }
    if (next === 'k' && source.charAt(start + 2) === '<') return null;
    if (
      this.usesUnicode &&
      (next === 'p' || next === 'P') &&
      source.charAt(start + 2) === '{'
    ) {
      const close = source.indexOf('}', start + 3);
      if (close === -1) return null;
      this.pos = close + 1;
      return this.createCharNode(source.slice(start, this.pos));
    }
    if (isDecimalDigit(next.charCodeAt(0))) {
      return this.parseDecimalOrOctalEscape();
    }
    let end: number;
    if (next === 'x') {
      end = hasHexDigits(source, start + 2, 2) ? start + 4 : start + 2;
    } else if (next === 'u') {
      if (this.usesUnicode && source.charAt(start + 2) === '{') {
        const close = source.indexOf('}', start + 3);
        if (close === -1) return null;
        end = close + 1;
      } else if (hasHexDigits(source, start + 2, 4)) {
        end = start + 6;
        if (this.usesUnicode) {
          const firstCode = Number.parseInt(source.slice(start + 2, end), 16);
          if (
            isHighSurrogate(firstCode) &&
            source.slice(end, end + 2) === '\\u' &&
            hasHexDigits(source, end + 2, 4)
          ) {
            const secondCode = Number.parseInt(source.slice(end + 2, end + 6), 16);
            if (isLowSurrogate(secondCode)) end += 6;
          }
        }
      } else {
        if (this.usesUnicode) return null;
        end = start + 2;
      }
    } else if (next === 'c') {
      const controlled = source.charCodeAt(start + 2);
      if (!isAsciiLetter(controlled)) return null;
      end = start + 3;
    } else {
      end = start + 2;
    }
    this.pos = Math.min(end, source.length);
    return this.createCharNode(source.slice(start, this.pos));
  }

  private parseDecimalOrOctalEscape(): RegexNode | null {
    const source = this.source;
    const start = this.pos;
    const first = source.charAt(start + 1);
    if (!first || this.usesUnicode) return null;
    if (first >= '1' && first <= '9') {
      let digitEnd = start + 1;
      while (digitEnd < source.length && isDecimalDigit(source.charCodeAt(digitEnd))) digitEnd++;
      const value = Number(source.slice(start + 1, digitEnd));
      if (value <= this.capturingGroups) return null;
      if (first === '8' || first === '9') {
        this.pos = start + 2;
        return this.createLiteralNode(first);
      }
    }
    let digits = 1;
    const maxDigits = first === '0' || first <= '3' ? 3 : 2;
    while (digits < maxDigits && start + 1 + digits < source.length) {
      const code = source.charCodeAt(start + 1 + digits);
      if (code < 0x30 || code > 0x37) break;
      digits++;
    }
    this.pos = start + 1 + digits;
    return this.createCharNode(source.slice(start, this.pos));
  }
}

function nodeMayConsumeLineTerminator(node: RegexNode): boolean {
  switch (node.kind) {
    case 'char':
      return (
        node.test('\n') ||
        node.test('\r') ||
        node.test('\u2028') ||
        node.test('\u2029')
      );
    case 'empty':
    case 'assert':
      return false;
    case 'sequence':
      return node.items.some(nodeMayConsumeLineTerminator);
    case 'alternation':
      return node.options.some(nodeMayConsumeLineTerminator);
    case 'repeat':
      return (node.max === null || node.max > 0) && nodeMayConsumeLineTerminator(node.node);
  }
}

function setPatchTarget(instructions: Instruction[], patch: Patch, target: number): void {
  const inst = instructions[patch.index];
  if (!inst) return;
  if (inst.op === 'split') {
    if (patch.field === 'alternative') inst.alternative = target;
    else inst.next = target;
  } else if (inst.op !== 'match') {
    inst.next = target;
  }
}

function patchHoles(instructions: Instruction[], holes: Patch[], target: number): void {
  for (const hole of holes) setPatchTarget(instructions, hole, target);
}

function compileRegexNode(root: RegexNode): { instructions: Instruction[]; start: number } | null {
  const instructions: Instruction[] = [];
  try {
    const emit = (instruction: Instruction): number => {
      if (instructions.length >= MAX_INSTRUCTIONS) throw new InstructionLimitError();
      instructions.push(instruction);
      return instructions.length - 1;
    };

    function compileNode(node: RegexNode): Fragment {
      switch (node.kind) {
        case 'empty': {
          const index = emit({ op: 'jump', next: -1 });
          return { start: index, holes: [{ index, field: 'next' }] };
        }
        case 'char': {
          const index = emit({ op: 'char', test: node.test, next: -1 });
          return { start: index, holes: [{ index, field: 'next' }] };
        }
        case 'assert': {
          const index = emit({ op: 'assert', test: node.test, next: -1 });
          return { start: index, holes: [{ index, field: 'next' }] };
        }
        case 'sequence': {
          const first = node.items[0];
          if (!first) return compileNode({ kind: 'empty' });
          let result = compileNode(first);
          for (let i = 1; i < node.items.length; i++) {
            const item = node.items[i];
            if (!item) continue;
            const next = compileNode(item);
            patchHoles(instructions, result.holes, next.start);
            result = { start: result.start, holes: next.holes };
          }
          return result;
        }
        case 'alternation': {
          const first = node.options[0];
          if (!first) return compileNode({ kind: 'empty' });
          let result = compileNode(first);
          for (let i = 1; i < node.options.length; i++) {
            const option = node.options[i];
            if (!option) continue;
            const next = compileNode(option);
            const splitInstruction: SplitInstruction = { op: 'split', next: -1, alternative: -1 };
            const split = emit(splitInstruction);
            splitInstruction.next = result.start;
            splitInstruction.alternative = next.start;
            result = {
              start: split,
              holes: [...result.holes, ...next.holes],
            };
          }
          return result;
        }
        case 'repeat': {
          if (node.max === 0) return compileNode({ kind: 'empty' });
          let result: Fragment | undefined;
          const append = (fragment: Fragment): void => {
            const current = result;
            if (current === undefined) {
              result = fragment;
              return;
            }
            patchHoles(instructions, current.holes, fragment.start);
            result = { start: current.start, holes: fragment.holes };
          };
          for (let i = 0; i < node.min; i++) append(compileNode(node.node));
          if (node.max === null) {
            const splitInstruction: SplitInstruction = {
              op: 'split',
              next: -1,
              alternative: -1,
            };
            const split = emit(splitInstruction);
            const body = compileNode(node.node);
            splitInstruction.next = body.start;
            patchHoles(instructions, body.holes, split);
            append({ start: split, holes: [{ index: split, field: 'alternative' }] });
          } else {
            for (let i = node.min; i < node.max; i++) {
              const splitInstruction: SplitInstruction = {
                op: 'split',
                next: -1,
                alternative: -1,
              };
              const split = emit(splitInstruction);
              const body = compileNode(node.node);
              splitInstruction.next = body.start;
              append({
                start: split,
                holes: [...body.holes, { index: split, field: 'alternative' }],
              });
            }
          }
          return result ?? compileNode({ kind: 'empty' });
        }
      }
    }

    const fragment = compileNode(root);
    const matchIndex = emit({ op: 'match' });
    patchHoles(instructions, fragment.holes, matchIndex);
    return { instructions, start: fragment.start };
  } catch (error) {
    if (error instanceof InstructionLimitError) return null;
    throw error;
  }
}

function executeInstructions(
  instructions: Instruction[],
  start: number,
  input: string,
  flags: string
): boolean {
  const length = input.length;
  const unicode = flags.includes('u') || flags.includes('v');
  const sticky = flags.includes('y');
  const seen = new Int32Array(instructions.length);
  let generation = 0;
  let active: number[] = [];
  let position = 0;

  while (true) {
    generation++;
    const stack: number[] = [];
    if (!sticky || position === 0) stack.push(start);
    for (const index of active) stack.push(index);
    const charStates: number[] = [];

    while (stack.length > 0) {
      const index = stack.pop();
      if (index === undefined) continue;
      if (seen[index] === generation) continue;
      seen[index] = generation;
      const inst = instructions[index];
      if (!inst) continue;
      if (inst.op === 'match') return true;
      if (inst.op === 'char') {
        charStates.push(index);
      } else if (inst.op === 'jump') {
        stack.push(inst.next);
      } else if (inst.op === 'split') {
        stack.push(inst.next);
        stack.push(inst.alternative);
      } else if (inst.test(input, position)) {
        stack.push(inst.next);
      }
    }

    if (position >= length) return false;
    let step = 1;
    if (unicode) {
      const code = input.charCodeAt(position);
      if (
        isHighSurrogate(code) &&
        position + 1 < length &&
        isLowSurrogate(input.charCodeAt(position + 1))
      ) {
        step = 2;
      }
    }
    const value = input.slice(position, position + step);
    const nextActive: number[] = [];
    for (const index of charStates) {
      const inst = instructions[index];
      if (inst && inst.op === 'char' && inst.test(value)) nextActive.push(inst.next);
    }
    active = nextActive;
    if (sticky && active.length === 0) return false;
    position += step;
  }
}

export type ParsedRegexPattern = {
  readonly mayConsumeLineTerminator: boolean;
  test(input: string): boolean | null;
};

export function parseRegexPattern(pattern: string, flags: string): ParsedRegexPattern | null {
  const parser = new PatternParser(pattern, flags);
  const root = parser.parse();
  if (!root) return null;
  return {
    mayConsumeLineTerminator: nodeMayConsumeLineTerminator(root),
    test: (input: string): boolean | null => {
      const compiled = compileRegexNode(root);
      if (!compiled) return null;
      return executeInstructions(compiled.instructions, compiled.start, input, flags);
    },
  };
}
