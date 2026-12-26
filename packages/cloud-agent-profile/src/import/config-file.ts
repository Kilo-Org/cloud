import { printParseErrorCode, visit, type JSONVisitor, type ParseError } from 'jsonc-parser';
import { CONFIG_ARCHIVE_FILE_NAME } from '@kilocode/app-shared/agent-profile';
import type { ArchiveEntry } from './archive';
import {
  MAX_IMPORT_CONFIG_DUPLICATE_ISSUES,
  MAX_IMPORT_CONFIG_NESTING_DEPTH,
  MAX_IMPORT_CONFIG_SECTION_ENTRIES,
  MAX_IMPORT_INSTRUCTION_GLOB_LENGTH,
  MAX_IMPORT_INSTRUCTION_GLOB_WILDCARDS,
  MAX_IMPORT_INSTRUCTION_GLOBS,
} from './limits';
import { makeIssue, type ParseState } from './parse-state';

export type ConfigSections = {
  agentEntries: Array<{ name: string; value: Record<string, unknown> }>;
  commandEntries: Array<{ name: string; value: Record<string, unknown> }>;
  instructionGlobs: string[];
};

/** Config file names that mark a real config root, so a bare config file is not treated as a wrapper. */
export const CONFIG_FILE_NAMES = new Set([CONFIG_ARCHIVE_FILE_NAME, 'kilo.jsonc']);

const AGENT_SECTION_KEYS = ['agent', 'agents'] as const;
const COMMAND_SECTION_KEYS = ['command', 'commands'] as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

type DuplicateProperty = { path: string; firstOffset: number; secondOffset: number };

const IMPORTABLE_SECTION_KEYS = new Set<string>([
  ...AGENT_SECTION_KEYS,
  ...COMMAND_SECTION_KEYS,
  'instructions',
]);

/** Longest dotted duplicate path echoed in an issue message. */
const DUPLICATE_PATH_ECHO_LENGTH = 128;

const NESTING_DEPTH_EXCEEDED = Symbol('config-nesting-depth-exceeded');

/** Define an own property so a `__proto__` key is data, not a prototype change. */
function defineObjectValue(target: Record<string, unknown>, key: string, value: unknown): void {
  if (key === '__proto__') {
    Object.defineProperty(target, key, {
      value,
      enumerable: true,
      configurable: true,
      writable: true,
    });
    return;
  }
  target[key] = value;
}

/**
 * Join one ancestor path without allocating the unbounded full string. Normal
 * config paths stay verbatim; a path over the echo limit is cut to the limit.
 */
function formatAncestorPrefix(segments: readonly string[]): string {
  let result = '';
  for (const segment of segments) {
    const separator = result.length > 0 ? '.' : '';
    const available = DUPLICATE_PATH_ECHO_LENGTH - result.length - separator.length;
    if (segment.length <= available) {
      result += separator + segment;
      continue;
    }
    if (available > 0) result += separator + segment.slice(0, available);
    return `${result.slice(0, DUPLICATE_PATH_ECHO_LENGTH - 3)}...`;
  }
  return result;
}

/** Append a duplicate property name to a cached ancestor prefix within the echo bound. */
function formatDuplicatePath(prefix: string, name: string): string {
  if (prefix.length === 0) {
    return name.length <= DUPLICATE_PATH_ECHO_LENGTH
      ? name
      : `${name.slice(0, DUPLICATE_PATH_ECHO_LENGTH - 3)}...`;
  }
  // A genuinely truncated ancestor is already DUPLICATE_PATH_ECHO_LENGTH long, so
  // the length checks below reproduce it instead of special-casing a `...` suffix.
  if (prefix.length + 1 + name.length <= DUPLICATE_PATH_ECHO_LENGTH) {
    return `${prefix}.${name}`;
  }
  const remaining = DUPLICATE_PATH_ECHO_LENGTH - 3 - prefix.length - 1;
  if (remaining <= 0) return `${prefix.slice(0, DUPLICATE_PATH_ECHO_LENGTH - 3)}...`;
  return `${prefix}.${name.slice(0, remaining)}...`;
}

type ContainerFrame = {
  kind: 'object' | 'array';
  isRoot: boolean;
  materialize: boolean;
  value: Record<string, unknown> | unknown[] | undefined;
  pendingKey: string | null;
  pendingStore: boolean;
  seen: Map<string, number> | null;
  prefix: string | undefined;
  nextIndex: number;
  segment: string | null;
};

/**
 * A `line 3, column 16` formatter for one document, so an issue points at a
 * place the user can open instead of a raw index into the file.
 *
 * The line starts are collected in one pass and searched per offset, because a
 * config can hold many duplicate properties and re-scanning the prefix per
 * issue would cost the square of the document length.
 */
function createPositionFormatter(text: string): (offset: number) => string {
  const lineStarts = [0];
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === '\n') lineStarts.push(index + 1);
  }
  return offset => {
    const end = Math.min(Math.max(offset, 0), text.length);
    let low = 0;
    let high = lineStarts.length - 1;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (lineStarts[middle] <= end) low = middle;
      else high = middle - 1;
    }
    return `line ${low + 1}, column ${end - lineStarts[low] + 1}`;
  };
}

function reportMalformedSection(
  state: ParseState,
  configEntry: ArchiveEntry,
  key: string,
  category: 'agents' | 'commands' | 'config',
  expected: string
): void {
  state.issues.push(
    makeIssue(
      'error',
      'invalid-config-section',
      category,
      configEntry.path,
      key,
      `Section "${key}" is present but ${expected}`
    )
  );
}

/** One definition family read from a config file, with only its wording and target differing. */
type EntrySectionFamily = {
  keys: readonly string[];
  category: 'agents' | 'commands';
  noun: 'Agent' | 'Command';
  expected: string;
  target: ConfigSections['agentEntries'];
};

/** Every family reads the same way, so the two families take the same path here. */
function readEntrySection(
  parsed: Record<string, unknown>,
  state: ParseState,
  configEntry: ArchiveEntry,
  { keys, category, noun, expected, target }: EntrySectionFamily
): void {
  let read = 0;
  let omitted = 0;
  for (const key of keys) {
    const value = parsed[key];
    if (value === undefined) continue;
    if (!isPlainObject(value)) {
      reportMalformedSection(state, configEntry, key, category, expected);
      continue;
    }
    for (const name in value) {
      if (!Object.prototype.hasOwnProperty.call(value, name)) continue;
      if (read >= MAX_IMPORT_CONFIG_SECTION_ENTRIES) {
        omitted += 1;
        continue;
      }
      read += 1;
      const entryValue = value[name];
      if (!isPlainObject(entryValue)) {
        state.issues.push(
          makeIssue(
            'error',
            'unmapped-entry',
            category,
            `${configEntry.path}#${key}.${name}`,
            null,
            `${noun} entry "${name}" is not an object`
          )
        );
        continue;
      }
      target.push({ name, value: entryValue });
    }
  }
  if (omitted > 0) {
    state.issues.push(
      makeIssue(
        'error',
        'config-entries-exceeded',
        'config',
        configEntry.path,
        keys[0] ?? null,
        `Only the first ${MAX_IMPORT_CONFIG_SECTION_ENTRIES} ${noun.toLowerCase()} entries are read; the other ${omitted} are ignored`
      )
    );
  }
}

/** Longest glob echoed back in an issue message. */
const GLOB_ECHO_LENGTH = 64;

/** Count `*` and `**` tokens the way the matcher reads them: `**` counts once. */
function countStarTokens(glob: string): number {
  let count = 0;
  for (let index = 0; index < glob.length; index += 1) {
    if (glob[index] !== '*') continue;
    count += 1;
    if (glob[index + 1] === '*') index += 1;
  }
  return count;
}

/**
 * Keep one `instructions` glob when it is within the import bounds. A glob over
 * either bound is reported and ignored.
 */
function collectInstructionGlob(
  sections: ConfigSections,
  state: ParseState,
  configEntry: ArchiveEntry,
  glob: string,
  index: number | null
): void {
  if (
    glob.length <= MAX_IMPORT_INSTRUCTION_GLOB_LENGTH &&
    countStarTokens(glob) <= MAX_IMPORT_INSTRUCTION_GLOB_WILDCARDS
  ) {
    sections.instructionGlobs.push(glob);
    return;
  }

  const echo = glob.length > GLOB_ECHO_LENGTH ? `${glob.slice(0, GLOB_ECHO_LENGTH)}...` : glob;
  state.issues.push(
    makeIssue(
      'error',
      'instruction-glob-limit',
      'config',
      configEntry.path,
      index === null ? 'instructions' : `instructions.${index}`,
      `Instruction glob "${echo}" is over the import limit of ${MAX_IMPORT_INSTRUCTION_GLOB_LENGTH} characters or ${MAX_IMPORT_INSTRUCTION_GLOB_WILDCARDS} * tokens and is ignored`
    )
  );
}

/** Read the importable `kilo.json`/`kilo.jsonc` sections; local-only sections are ignored. */
export function readConfigSections(configEntry: ArchiveEntry, state: ParseState): ConfigSections {
  const sections: ConfigSections = {
    agentEntries: [],
    commandEntries: [],
    instructionGlobs: [],
  };

  const content = configEntry.content;
  const parsed: Record<string, unknown> = {};
  const duplicates: DuplicateProperty[] = [];
  const frames: ContainerFrame[] = [];
  const pathSegments: string[] = [];
  let depth = 0;
  let rootKind: 'object' | 'array' | 'literal' | undefined;
  const parseError: { firstError: ParseError | null } = { firstError: null };
  let hasDuplicate = false;
  let hasOmittedDuplicates = false;
  let nestingExceeded = false;

  const popFrame = (): void => {
    const frame = frames.pop();
    if (frame && frame.segment !== null) pathSegments.pop();
  };

  const ancestorPrefix = (frame: ContainerFrame): string => {
    if (frame.prefix === undefined) frame.prefix = formatAncestorPrefix(pathSegments);
    return frame.prefix;
  };

  const visitor: JSONVisitor = {
    onObjectBegin() {
      depth += 1;
      if (depth > MAX_IMPORT_CONFIG_NESTING_DEPTH) throw NESTING_DEPTH_EXCEEDED;
      if (frames.length === 0) {
        if (rootKind === undefined) rootKind = 'object';
        frames.push({
          kind: 'object',
          isRoot: true,
          materialize: true,
          value: parsed,
          pendingKey: null,
          pendingStore: false,
          seen: null,
          prefix: undefined,
          nextIndex: 0,
          segment: null,
        });
        return;
      }
      const parent = frames[frames.length - 1];
      let segment: string;
      let store: boolean;
      if (parent.kind === 'object') {
        segment = parent.pendingKey ?? '';
        store = parent.pendingStore;
      } else {
        const index = parent.nextIndex;
        parent.nextIndex += 1;
        segment = String(index);
        store = parent.materialize;
      }
      const materialize = !parseError.firstError && !hasDuplicate && store;
      let value: Record<string, unknown> | undefined;
      if (materialize && parent.value !== undefined) {
        value = {};
        if (parent.kind === 'object') {
          defineObjectValue(parent.value as Record<string, unknown>, segment, value);
        } else {
          (parent.value as unknown[])[Number(segment)] = value;
        }
      }
      frames.push({
        kind: 'object',
        isRoot: false,
        materialize,
        value,
        pendingKey: null,
        pendingStore: false,
        seen: null,
        prefix: undefined,
        nextIndex: 0,
        segment,
      });
      pathSegments.push(segment);
    },
    onArrayBegin() {
      depth += 1;
      if (depth > MAX_IMPORT_CONFIG_NESTING_DEPTH) throw NESTING_DEPTH_EXCEEDED;
      if (frames.length === 0) {
        if (rootKind === undefined) rootKind = 'array';
        frames.push({
          kind: 'array',
          isRoot: true,
          materialize: false,
          value: undefined,
          pendingKey: null,
          pendingStore: false,
          seen: null,
          prefix: undefined,
          nextIndex: 0,
          segment: null,
        });
        return;
      }
      const parent = frames[frames.length - 1];
      let segment: string;
      let store: boolean;
      if (parent.kind === 'object') {
        segment = parent.pendingKey ?? '';
        store = parent.pendingStore;
      } else {
        const index = parent.nextIndex;
        parent.nextIndex += 1;
        segment = String(index);
        store = parent.materialize;
      }
      const materialize = !parseError.firstError && !hasDuplicate && store;
      let value: unknown[] | undefined;
      if (materialize && parent.value !== undefined) {
        value = [];
        if (parent.kind === 'object') {
          defineObjectValue(parent.value as Record<string, unknown>, segment, value);
        } else {
          (parent.value as unknown[])[Number(segment)] = value;
        }
      }
      frames.push({
        kind: 'array',
        isRoot: false,
        materialize,
        value,
        pendingKey: null,
        pendingStore: false,
        seen: null,
        prefix: undefined,
        nextIndex: 0,
        segment,
      });
      pathSegments.push(segment);
    },
    onObjectProperty(property, offset) {
      const frame = frames[frames.length - 1];
      if (!frame || frame.kind !== 'object') return;
      frame.pendingKey = property;
      frame.pendingStore = frame.isRoot ? IMPORTABLE_SECTION_KEYS.has(property) : frame.materialize;
      if (parseError.firstError || hasOmittedDuplicates) return;
      if (frame.seen === null) {
        frame.seen = new Map([[property, offset]]);
        return;
      }
      const firstOffset = frame.seen.get(property);
      if (firstOffset === undefined) {
        frame.seen.set(property, offset);
        return;
      }
      hasDuplicate = true;
      if (duplicates.length >= MAX_IMPORT_CONFIG_DUPLICATE_ISSUES) {
        hasOmittedDuplicates = true;
        for (const active of frames) active.seen = null;
        return;
      }
      const path = formatDuplicatePath(ancestorPrefix(frame), property);
      duplicates.push({ path, firstOffset, secondOffset: offset });
    },
    onObjectEnd() {
      depth -= 1;
      popFrame();
    },
    onArrayEnd() {
      depth -= 1;
      popFrame();
    },
    onLiteralValue(value) {
      if (frames.length === 0) {
        if (rootKind === undefined) rootKind = 'literal';
        return;
      }
      const frame = frames[frames.length - 1];
      if (frame.kind === 'object') {
        if (
          frame.pendingStore &&
          !parseError.firstError &&
          !hasDuplicate &&
          frame.value !== undefined
        ) {
          defineObjectValue(frame.value as Record<string, unknown>, frame.pendingKey ?? '', value);
        }
        return;
      }
      const index = frame.nextIndex;
      frame.nextIndex += 1;
      if (
        frame.materialize &&
        !parseError.firstError &&
        !hasDuplicate &&
        frame.value !== undefined
      ) {
        (frame.value as unknown[])[index] = value;
      }
    },
    onError(error, offset, length) {
      if (parseError.firstError === null) parseError.firstError = { error, offset, length };
    },
  };

  try {
    visit(content, visitor, { allowTrailingComma: true, allowEmptyContent: true });
  } catch (error) {
    if (error !== NESTING_DEPTH_EXCEEDED) throw error;
    nestingExceeded = true;
  }

  if (nestingExceeded) {
    state.issues.push(
      makeIssue(
        'error',
        'invalid-config-json',
        'config',
        configEntry.path,
        null,
        `${configEntry.path} nests objects or arrays more than ${MAX_IMPORT_CONFIG_NESTING_DEPTH} levels deep, the import limit; the config is not imported`
      )
    );
    return sections;
  }

  if (parseError.firstError !== null) {
    const positionOf = createPositionFormatter(content);
    state.issues.push(
      makeIssue(
        'error',
        'invalid-config-json',
        'config',
        configEntry.path,
        null,
        `Could not parse ${configEntry.path}: ${printParseErrorCode(parseError.firstError.error)} at ${positionOf(parseError.firstError.offset)}`
      )
    );
    return sections;
  }

  if (rootKind !== 'object') {
    state.issues.push(
      makeIssue(
        'error',
        'invalid-config-json',
        'config',
        configEntry.path,
        null,
        `${configEntry.path} is not a JSON object`
      )
    );
    return sections;
  }

  if (duplicates.length > 0) {
    const positionOf = createPositionFormatter(content);
    for (const duplicate of duplicates) {
      state.issues.push(
        makeIssue(
          'error',
          'duplicate-definition',
          'config',
          `${configEntry.path}#${duplicate.path}`,
          null,
          `Duplicate property "${duplicate.path}" at ${positionOf(duplicate.firstOffset)} and ${positionOf(duplicate.secondOffset)} in ${configEntry.path}; import is ambiguous`
        )
      );
    }
    if (hasOmittedDuplicates) {
      state.issues.push(
        makeIssue(
          'error',
          'duplicate-definition',
          'config',
          configEntry.path,
          null,
          `Additional duplicate properties after the first ${MAX_IMPORT_CONFIG_DUPLICATE_ISSUES} in ${configEntry.path} are omitted; import is ambiguous`
        )
      );
    }
    return sections;
  }

  readEntrySection(parsed, state, configEntry, {
    keys: AGENT_SECTION_KEYS,
    category: 'agents',
    noun: 'Agent',
    expected: 'an object of agent definitions',
    target: sections.agentEntries,
  });
  readEntrySection(parsed, state, configEntry, {
    keys: COMMAND_SECTION_KEYS,
    category: 'commands',
    noun: 'Command',
    expected: 'an object of command definitions',
    target: sections.commandEntries,
  });

  const instructions = parsed.instructions;
  if (typeof instructions === 'string') {
    collectInstructionGlob(sections, state, configEntry, instructions, null);
  } else if (Array.isArray(instructions)) {
    const read = Math.min(instructions.length, MAX_IMPORT_INSTRUCTION_GLOBS);
    for (let index = 0; index < read; index += 1) {
      const glob: unknown = instructions[index];
      if (typeof glob === 'string') {
        collectInstructionGlob(sections, state, configEntry, glob, index);
      }
    }
    if (instructions.length > read) {
      state.issues.push(
        makeIssue(
          'error',
          'instruction-globs-exceeded',
          'config',
          configEntry.path,
          'instructions',
          `Only the first ${MAX_IMPORT_INSTRUCTION_GLOBS} instruction globs are read; the other ${instructions.length - read} are ignored`
        )
      );
    }
  } else if (instructions !== undefined) {
    reportMalformedSection(
      state,
      configEntry,
      'instructions',
      'config',
      'a string glob or an array of string globs'
    );
  }

  return sections;
}
