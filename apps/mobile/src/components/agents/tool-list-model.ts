// Pure models that turn grep/glob/list and todo tool output into display
// rows for the tool detail sheet.
//
// Result rows (D6): grep keeps its `path:` headers as emphasized rows and
// trims the indented match rows; glob drops the trailing `---` separator and
// folds the `[N files truncated]` marker into the model's flag; list is one
// plain row per line. All kinds lift a leading `Found N ...` summary into a
// muted caption. Glob and grep lift `No files found` into the caption and
// drop a whole-line parenthetical note (`^\(.*\)$`); a dropped note that
// contains `truncated` (any case) sets the flag.
//
// Task rows (D8): the task array comes from `state.metadata.todos`, then
// `state.input.todos`, then a JSON parse of `state.output`. Unknown status
// strings map to `pending`. Entries without a non-empty trimmed content are
// dropped before the cap applies. No parseable array means null and the caller
// keeps its raw-output fallback.
//
// Row and character caps bound the rendered size. The models are cheap
// per-render computations, so the tool-card bodies call them without a hook.

import { type ToolPart } from '@kilocode/cloud-agent-sdk';
import {
  normalizeSessionLiveTodoStatus,
  type SessionLiveTodoStatus,
} from '@kilocode/session-ingest-contracts';

import { toolPartInput } from './tool-part-input';
import { getToolPresentationKind } from './tool-presentation';

/** Rows kept per result output. Longer outputs flag `truncated`. */
export const RESULT_ROW_CAP = 500;

/** Characters kept per row. Longer rows are sliced and flag `truncated`. */
export const RESULT_ROW_CHARACTER_CAP = 2000;

/** Tasks kept per todo list. Longer lists flag `truncated`. */
export const TODO_TASK_CAP = 500;

/** Characters kept per task. Longer tasks are sliced and flag `truncated`. */
export const TODO_CONTENT_CHARACTER_CAP = 500;

export type ResultRow = {
  text: string;
  /** True for grep file-header rows (`path:`), rendered with medium weight. */
  emphasis: boolean;
};

export type ResultRowsModel = {
  /** The lifted `Found N ...` summary line. Undefined when absent. */
  caption: string | undefined;
  rows: ResultRow[];
  truncated: boolean;
};

export type ResultRowsKind = 'grep' | 'glob' | 'list';

/** Result-row kind for a tool name, derived from the canonical presentation mapping. */
export function resultRowsKindForTool(tool: string): ResultRowsKind | null {
  const kind = getToolPresentationKind(tool);
  return kind === 'grep' || kind === 'glob' || kind === 'list' ? kind : null;
}

export function toolResultRowsOwnViewport(
  tool: string,
  resultModel: ResultRowsModel | undefined
): boolean {
  return resultRowsKindForTool(tool) !== null && Boolean(resultModel?.rows.length);
}

const EMPTY_RESULT_LINE = 'No files found';
const TRUNCATED_LINE_PATTERN = /\[\d+ files truncated\]/y;
const TRUNCATED_WORD = 'truncated';
const STATUS_NOTE_PATTERN = /\(.*\)/y;

function hasCaptionPrefix(output: string, start: number, end: number): boolean {
  const digit = output.codePointAt(start + 6) ?? 0;
  return end - start >= 7 && output.startsWith('Found ', start) && digit >= 48 && digit <= 57;
}

function isGlobTruncatedLine(output: string, start: number, end: number): boolean {
  if (end - start < 19 || output.codePointAt(start) !== 91) {
    return false;
  }
  TRUNCATED_LINE_PATTERN.lastIndex = start;
  return TRUNCATED_LINE_PATTERN.test(output) && TRUNCATED_LINE_PATTERN.lastIndex === end;
}

function isStatusNoteLine(output: string, start: number, end: number): boolean {
  if (end - start < 2 || output.codePointAt(start) !== 40 || output.codePointAt(end - 1) !== 41) {
    return false;
  }
  STATUS_NOTE_PATTERN.lastIndex = start;
  return STATUS_NOTE_PATTERN.test(output) && STATUS_NOTE_PATTERN.lastIndex === end;
}

function includesTruncatedIgnoreCase(output: string, start: number, end: number): boolean {
  const lastStart = end - TRUNCATED_WORD.length;
  if (lastStart < start) {
    return false;
  }
  for (let index = start; index <= lastStart; index += 1) {
    const first = output.codePointAt(index) ?? 0;
    if (first === 116 || first === 84) {
      let matches = true;
      for (let offset = 1; offset < TRUNCATED_WORD.length; offset += 1) {
        const expected = TRUNCATED_WORD.codePointAt(offset) ?? 0;
        const actual = output.codePointAt(index + offset) ?? 0;
        if (actual !== expected && actual !== expected - 32) {
          matches = false;
          break;
        }
      }
      if (matches) {
        return true;
      }
    }
  }
  return false;
}

type ResultRowsBuilder = {
  output: string;
  kind: ResultRowsKind;
  caption: string | undefined;
  rows: ResultRow[];
  truncated: boolean;
  sawFirstNonBlankLine: boolean;
};

/** Consume one non-blank line. Returns false once the row cap stops scanning. */
function consumeResultLine(builder: ResultRowsBuilder, start: number, end: number): boolean {
  const { output, kind } = builder;
  if (!builder.sawFirstNonBlankLine) {
    builder.sawFirstNonBlankLine = true;
    if (hasCaptionPrefix(output, start, end)) {
      builder.caption = output.slice(start, Math.min(end, start + RESULT_ROW_CHARACTER_CAP));
      builder.truncated = end - start > RESULT_ROW_CHARACTER_CAP;
      return true;
    }
  }

  const isGlobSeparator = kind === 'glob' && end - start === 3 && output.startsWith('---', start);
  const isGlobTruncation = kind === 'glob' && isGlobTruncatedLine(output, start, end);
  if (isGlobTruncation) {
    builder.truncated = true;
  }

  const isLiveKind = kind === 'glob' || kind === 'grep';
  const isEmptyResult =
    isLiveKind &&
    end - start === EMPTY_RESULT_LINE.length &&
    output.startsWith(EMPTY_RESULT_LINE, start);
  const isStatusNote = isLiveKind && isStatusNoteLine(output, start, end);

  if (isEmptyResult && builder.caption === undefined) {
    builder.caption = output.slice(start, Math.min(end, start + RESULT_ROW_CHARACTER_CAP));
  }
  if (isStatusNote && includesTruncatedIgnoreCase(output, start, end)) {
    builder.truncated = true;
  }
  if (isGlobSeparator || isGlobTruncation || isEmptyResult || isStatusNote) {
    return true;
  }
  if (builder.rows.length >= RESULT_ROW_CAP) {
    builder.truncated = true;
    return false;
  }

  let textStart = start;
  let emphasis = false;
  if (kind === 'grep') {
    const startsWithWhitespace = isTrimWhitespace(output.codePointAt(start) ?? 0);
    emphasis = !startsWithWhitespace && output.codePointAt(end - 1) === 58;
    if (!emphasis) {
      while (textStart < end && isTrimWhitespace(output.codePointAt(textStart) ?? 0)) {
        textStart += 1;
      }
    }
  }

  const textLength = end - textStart;
  if (textLength > RESULT_ROW_CHARACTER_CAP) {
    builder.rows.push({
      text: output.slice(textStart, textStart + RESULT_ROW_CHARACTER_CAP),
      emphasis,
    });
    builder.truncated = true;
    return true;
  }
  builder.rows.push({ text: output.slice(textStart, end), emphasis });
  return true;
}

/**
 * Convert a tool output string into display rows. Every line becomes at most
 * one row; blank-only lines are dropped. Returns the rows plus the optional
 * caption and the truncation flag (never throws).
 */
export function buildResultRowsModel(output: string, kind: ResultRowsKind): ResultRowsModel {
  const builder: ResultRowsBuilder = {
    output,
    kind,
    caption: undefined,
    rows: [],
    truncated: false,
    sawFirstNonBlankLine: false,
  };
  let start = 0;

  while (start <= output.length) {
    const newline = output.indexOf('\n', start);
    const end = newline === -1 ? output.length : newline;
    if (hasNonWhitespace(output, start, end) && !consumeResultLine(builder, start, end)) {
      break;
    }
    if (newline === -1) {
      break;
    }
    start = newline + 1;
  }

  return { caption: builder.caption, rows: builder.rows, truncated: builder.truncated };
}

function isTrimWhitespace(codeUnit: number): boolean {
  return (
    codeUnit === 9 ||
    codeUnit === 10 ||
    codeUnit === 11 ||
    codeUnit === 12 ||
    codeUnit === 13 ||
    codeUnit === 32 ||
    codeUnit === 160 ||
    codeUnit === 5760 ||
    (codeUnit >= 8192 && codeUnit <= 8202) ||
    codeUnit === 8232 ||
    codeUnit === 8233 ||
    codeUnit === 8239 ||
    codeUnit === 8287 ||
    codeUnit === 12288 ||
    codeUnit === 65279
  );
}

function hasNonWhitespace(output: string, start: number, end: number): boolean {
  for (let index = start; index < end; index += 1) {
    if (!isTrimWhitespace(output.codePointAt(index) ?? 0)) {
      return true;
    }
  }
  return false;
}

type CountContext = {
  output: string;
  kind: ResultRowsKind;
};

function isCountedResultLine(context: CountContext, start: number, end: number): boolean {
  const { output, kind } = context;
  const length = end - start;
  if (
    (kind === 'glob' && length === 3 && output.startsWith('---', start)) ||
    (kind === 'glob' && isGlobTruncatedLine(output, start, end))
  ) {
    return false;
  }

  if (kind === 'glob' || kind === 'grep') {
    return (
      !(length === EMPTY_RESULT_LINE.length && output.startsWith(EMPTY_RESULT_LINE, start)) &&
      !isStatusNoteLine(output, start, end)
    );
  }

  return true;
}

/**
 * Count the display rows `buildResultRowsModel` would produce without
 * allocating a row model. Stops at `RESULT_ROW_CAP`.
 */
export function countResultRows(output: string, kind: ResultRowsKind): number {
  const context: CountContext = { output, kind };
  let count = 0;
  let sawFirstNonBlankLine = false;
  let start = 0;

  while (start <= output.length) {
    const newline = output.indexOf('\n', start);
    const end = newline === -1 ? output.length : newline;

    if (hasNonWhitespace(output, start, end)) {
      const isCaption = !sawFirstNonBlankLine && hasCaptionPrefix(output, start, end);
      sawFirstNonBlankLine = true;
      if (!isCaption && isCountedResultLine(context, start, end)) {
        count += 1;
        if (count >= RESULT_ROW_CAP) {
          return RESULT_ROW_CAP;
        }
      }
    }

    if (newline === -1) {
      break;
    }
    start = newline + 1;
  }

  return count;
}

export type TodoTask = {
  content: string;
  status: SessionLiveTodoStatus;
};

export type TodoListModel = {
  tasks: TodoTask[];
  truncated: boolean;
};

type TodoItemObject = { content?: unknown; status?: unknown };

function isTodoItemObject(value: unknown): value is TodoItemObject {
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- todo entries arrive as decoded JSON, so the object shape is checked at runtime
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Convert a todo tool part into task rows. Source priority: metadata.todos,
 * then input.todos, then a JSON parse of the output. Entries without a
 * non-empty trimmed content are dropped before the cap applies, so a trailing
 * invalid entry never flags truncation by itself. Returns null when no source
 * is a parseable array, so the caller keeps its raw-output fallback.
 */
export function buildTodoListModel(part: ToolPart): TodoListModel | null {
  const todos = findTodoList(part);
  if (todos === null) {
    return null;
  }

  let truncated = false;
  const tasks: TodoTask[] = [];
  for (const item of todos) {
    if (isTodoItemObject(item)) {
      const rawContent = item.content;
      // oxlint-disable-next-line anti-slop/no-runtime-typeof -- content arrives decoded from tool metadata, input, or output
      if (typeof rawContent === 'string' && rawContent.trim().length > 0) {
        if (tasks.length >= TODO_TASK_CAP) {
          truncated = true;
          break;
        }

        let content = rawContent;
        if (content.length > TODO_CONTENT_CHARACTER_CAP) {
          content = content.slice(0, TODO_CONTENT_CHARACTER_CAP);
          truncated = true;
        }
        tasks.push({ content, status: normalizeSessionLiveTodoStatus(item.status) });
      }
    }
  }

  return { tasks, truncated };
}

function findTodoList(part: ToolPart): unknown[] | null {
  const state = part.state;

  if (state.status !== 'pending') {
    const metadataTodos = state.metadata?.todos;
    if (Array.isArray(metadataTodos)) {
      return metadataTodos;
    }
  }

  const inputTodos = toolPartInput(part).todos;
  if (Array.isArray(inputTodos)) {
    return inputTodos;
  }

  if (state.status === 'completed' && state.output) {
    try {
      const parsed: unknown = JSON.parse(state.output);
      if (Array.isArray(parsed)) {
        return parsed;
      }
    } catch {
      // Not a JSON array; fall through to the null fallback.
    }
  }

  return null;
}
