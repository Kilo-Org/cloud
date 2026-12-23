import { Fragment } from 'react';
import { AlarmClock } from 'lucide-react';
import { ToolCardShell } from './ToolCardShell';
import { ToolCodeBlock } from './ToolOutput';
import { normalizeTerminalOutput } from './normalize-terminal-output';
import type { ToolPart } from './types';

const MAX_LIST_ROWS = 20;

type ScheduledRow = {
  id: string;
  schedule: string;
  prompt?: string;
};

type ParsedOutput = {
  id?: string;
  schedule?: string;
  prompt?: string;
  rows?: ScheduledRow[];
  leftover?: string;
};

function text(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim()) return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return undefined;
}

function title(tool: string, input: Record<string, unknown>): string {
  if (tool === 'cancel_wakeup') {
    return text(input.action) === 'cancel' ? 'Cancel wakeup' : 'List wakeups';
  }
  switch (tool) {
    case 'schedule_wakeup':
      return 'Schedule wakeup';
    case 'cron_create':
      return 'Create cron task';
    case 'cron_list':
      return 'List cron tasks';
    case 'cron_delete':
      return 'Delete cron task';
    default:
      return 'Scheduled task';
  }
}

const WHITESPACE = /\s/;
const RESUME_PHRASE = 'When it fires this session resumes with:';

type ParsedDatedTail = {
  value: string;
  inValue: string;
  prompt?: string;
};

function isWhitespaceAt(s: string, index: number): boolean {
  return index >= 0 && index < s.length && WHITESPACE.test(s[index]);
}

function isLineTerminator(char: string): boolean {
  return char === '\n' || char === '\r' || char === '\u2028' || char === '\u2029';
}

function readTokenEnd(s: string, start: number): number {
  let index = start;
  while (index < s.length && !isWhitespaceAt(s, index)) index++;
  return index;
}

function skipWhitespace(s: string, start: number): number {
  let index = start;
  while (index < s.length && isWhitespaceAt(s, index)) index++;
  return index;
}

function hasLineTerminatorBetween(s: string, start: number, end: number): boolean {
  for (let index = start; index < end; index++) {
    if (isLineTerminator(s[index])) return true;
  }
  return false;
}

function nextLineTerminatorAt(s: string, start: number): number {
  let index = start;
  while (index < s.length && !isLineTerminator(s[index])) index++;
  return index;
}

function buildNextLineTerminator(s: string): Int32Array {
  const end = s.length;
  const next = new Int32Array(end + 1);
  next[end] = end;
  for (let index = end - 1; index >= 0; index--) {
    next[index] = isLineTerminator(s[index]) ? index : next[index + 1];
  }
  return next;
}

function resumeSuffix(s: string, start: number): { prompt?: string } | undefined {
  if (start === s.length) return {};
  const phraseStart = skipWhitespace(s, start);
  if (!s.startsWith(RESUME_PHRASE, phraseStart)) return undefined;
  const prompt = s.slice(phraseStart + RESUME_PHRASE.length).trim();
  return { prompt: prompt || undefined };
}

function parseDatedTail(s: string, valueStart: number): ParsedDatedTail | undefined {
  const limit = nextLineTerminatorAt(s, valueStart);
  let searchFrom = valueStart;
  let nextClose = -1;
  for (;;) {
    const position = s.indexOf(' (in ', searchFrom);
    if (position === -1 || position >= limit) return undefined;
    if (position > valueStart) {
      const inStart = position + 5;
      if (nextClose < inStart) nextClose = s.indexOf(')', inStart);
      if (nextClose === -1) return undefined;
      if (nextClose > inStart && s[nextClose + 1] === '.') {
        const suffix = resumeSuffix(s, nextClose + 2);
        if (suffix) {
          return {
            value: s.slice(valueStart, position),
            inValue: s.slice(inStart, nextClose),
            prompt: suffix.prompt,
          };
        }
      }
      // Every remaining occurrence before nextClose shares this same closing
      // parenthesis and therefore the same failed suffix check.
      searchFrom = nextClose + 1;
    } else {
      searchFrom = position + 1;
    }
  }
}

function wakeupConfirmation(output: string): ParsedOutput | undefined {
  const trimmed = output.trim();
  const prefix = 'Scheduled wakeup ';
  if (!trimmed.startsWith(prefix)) return undefined;
  const tokenStart = prefix.length;
  const tokenEnd = readTokenEnd(trimmed, tokenStart);
  if (
    tokenEnd - 1 <= tokenStart ||
    trimmed[tokenEnd - 1] !== ',' ||
    !trimmed.startsWith(' due ', tokenEnd)
  ) {
    return undefined;
  }
  const tail = parseDatedTail(trimmed, tokenEnd + 5);
  if (!tail) return undefined;
  return {
    id: trimmed.slice(tokenStart, tokenEnd - 1),
    schedule: `due ${tail.value} (in ${tail.inValue})`,
    prompt: tail.prompt,
  };
}

function cronConfirmation(output: string): ParsedOutput | undefined {
  const trimmed = output.trim();
  const prefix = 'Scheduled cron task ';
  if (!trimmed.startsWith(prefix)) return undefined;
  const tokenStart = prefix.length;
  const tokenEnd = readTokenEnd(trimmed, tokenStart);
  if (
    tokenEnd - 1 <= tokenStart ||
    trimmed[tokenEnd - 1] !== ',' ||
    !trimmed.startsWith(' schedule ', tokenEnd)
  ) {
    return undefined;
  }
  const scheduleStart = tokenEnd + ' schedule '.length;
  let separator = trimmed.indexOf(', next fire ', scheduleStart);
  while (separator !== -1 && separator <= scheduleStart) {
    separator = trimmed.indexOf(', next fire ', separator + 1);
  }
  if (separator === -1) return undefined;
  if (hasLineTerminatorBetween(trimmed, scheduleStart, separator)) return undefined;
  const tail = parseDatedTail(trimmed, separator + ', next fire '.length);
  if (!tail) return undefined;
  return {
    id: trimmed.slice(tokenStart, tokenEnd - 1),
    schedule: `${trimmed.slice(scheduleStart, separator)} · next ${tail.value} (in ${tail.inValue})`,
    prompt: tail.prompt,
  };
}

function cancelConfirmation(output: string): ParsedOutput | undefined {
  const trimmed = output.trim();
  const prefix = 'Cancelled wakeup ';
  if (!trimmed.startsWith(prefix)) return undefined;
  const tokenStart = prefix.length;
  const tokenEnd = readTokenEnd(trimmed, tokenStart);
  if (tokenEnd === tokenStart || !trimmed.startsWith(' (', tokenEnd)) return undefined;
  if (!trimmed.endsWith(').')) return undefined;
  const contentStart = tokenEnd + 2;
  const contentEnd = trimmed.length - 2;
  if (contentEnd <= contentStart) return undefined;
  if (hasLineTerminatorBetween(trimmed, contentStart, contentEnd)) return undefined;
  return {
    id: trimmed.slice(tokenStart, tokenEnd),
    schedule: `due ${trimmed.slice(contentStart, contentEnd)}`,
  };
}

function deleteConfirmation(output: string): ParsedOutput | undefined {
  const trimmed = output.trim();
  const prefix = 'Deleted cron task ';
  if (!trimmed.startsWith(prefix)) return undefined;
  const tokenStart = prefix.length;
  const tokenEnd = readTokenEnd(trimmed, tokenStart);
  if (tokenEnd === tokenStart || !trimmed.startsWith(' (next ', tokenEnd)) return undefined;
  if (!trimmed.endsWith(').')) return undefined;
  const contentStart = tokenEnd + ' (next '.length;
  const contentEnd = trimmed.length - 2;
  if (contentEnd <= contentStart) return undefined;
  if (hasLineTerminatorBetween(trimmed, contentStart, contentEnd)) return undefined;
  return {
    id: trimmed.slice(tokenStart, tokenEnd),
    schedule: `next ${trimmed.slice(contentStart, contentEnd)}`,
  };
}

const emptyListMessages = new Map([
  ['wakeup', 'No pending wakeups for this session.'],
  ['cron', 'No scheduled cron tasks for this session.'],
]);

type SuffixOccurrence = {
  open: number;
  runStart: number;
  groupStart: number;
  groupEnd: number;
  promptStart: number;
};

type SuffixOccurrences = {
  list: SuffixOccurrence[];
  byOpen: Map<number, SuffixOccurrence>;
};

type NextOccurrence = {
  idx: number;
  runStart: number;
  wsEnd: number;
};

type OccurrenceCursor = {
  index: number;
};

function analyzeSuffixOccurrences(s: string, nextLineTerminator: Int32Array): SuffixOccurrences {
  const end = s.length;
  const list: SuffixOccurrence[] = [];
  const byOpen = new Map<number, SuffixOccurrence>();
  let nextClose = -1;
  let searchFrom = 0;
  let promptClose = -1;
  let promptStart = -1;
  while (searchFrom < end) {
    const open = s.indexOf('(in', searchFrom);
    if (open === -1) break;
    searchFrom = open + 1;
    if (open === 0 || !isWhitespaceAt(s, open - 1)) continue;
    const inStart = open + 3;
    if (inStart >= end || !isWhitespaceAt(s, inStart)) continue;
    if (nextClose < inStart) nextClose = s.indexOf(')', inStart);
    if (nextClose === -1) break;
    const close = nextClose;
    if (promptClose !== close) {
      promptClose = close;
      if (close + 1 === end) {
        promptStart = end;
      } else if (!isWhitespaceAt(s, close + 1)) {
        promptStart = -1;
      } else {
        const restStart = skipWhitespace(s, close + 1);
        promptStart = nextLineTerminator[restStart] === end ? restStart : -1;
      }
    }
    if (promptStart === -1) continue;
    let groupStart = inStart;
    while (groupStart < close && isWhitespaceAt(s, groupStart)) groupStart++;
    if (groupStart === close) {
      if (close - inStart < 2) continue;
      groupStart = close - 1;
    }
    let runStart = open;
    while (runStart > 0 && isWhitespaceAt(s, runStart - 1)) runStart--;
    const occurrence = { open, runStart, groupStart, groupEnd: close, promptStart };
    list.push(occurrence);
    byOpen.set(open, occurrence);
  }
  return { list, byOpen };
}

function collectNextOccurrences(s: string): NextOccurrence[] {
  const end = s.length;
  const occurrences: NextOccurrence[] = [];
  let searchFrom = 0;
  while (searchFrom < end) {
    const idx = s.indexOf('next', searchFrom);
    if (idx === -1) break;
    searchFrom = idx + 1;
    if (idx === 0 || !isWhitespaceAt(s, idx - 1)) continue;
    const nextEnd = idx + 4;
    if (nextEnd >= end || !isWhitespaceAt(s, nextEnd)) continue;
    const wsEnd = skipWhitespace(s, nextEnd);
    if (wsEnd >= end) continue;
    let runStart = idx;
    while (runStart > 0 && isWhitespaceAt(s, runStart - 1)) runStart--;
    occurrences.push({ idx, runStart, wsEnd });
  }
  return occurrences;
}

function matchNextOccurrence(
  s: string,
  next: NextOccurrence,
  occurrences: SuffixOccurrences,
  nextLineTerminator: Int32Array,
  cursor: OccurrenceCursor
): { nextFire: string; occurrence: SuffixOccurrence } | undefined {
  const fullFireStart = next.wsEnd;
  while (
    cursor.index < occurrences.list.length &&
    occurrences.list[cursor.index].open <= fullFireStart + 1
  ) {
    cursor.index++;
  }
  if (cursor.index < occurrences.list.length) {
    const occurrence = occurrences.list[cursor.index];
    const boundary = Math.max(fullFireStart + 1, occurrence.runStart);
    if (nextLineTerminator[fullFireStart] >= boundary) {
      return { nextFire: s.slice(fullFireStart, boundary), occurrence };
    }
  }
  const immediateOpen = next.wsEnd;
  const immediate = occurrences.byOpen.get(immediateOpen);
  if (!immediate) return undefined;
  const minFireStart = next.idx + 5;
  let fireStart = immediateOpen - 2;
  while (fireStart >= minFireStart && isLineTerminator(s[fireStart])) fireStart--;
  if (fireStart < minFireStart) return undefined;
  return { nextFire: s.slice(fireStart, fireStart + 1), occurrence: immediate };
}

function rowPrompt(s: string, promptStart: number): string | undefined {
  if (promptStart >= s.length) return undefined;
  return s.slice(promptStart).trim() || undefined;
}

function parseCronRow(s: string): ScheduledRow | undefined {
  const end = s.length;
  const tokenEnd = readTokenEnd(s, 0);
  if (tokenEnd === 0 || tokenEnd >= end || !isWhitespaceAt(s, tokenEnd)) return undefined;
  const scheduleStart = skipWhitespace(s, tokenEnd);
  if (scheduleStart >= end) return undefined;
  const nextLineTerminator = buildNextLineTerminator(s);
  const occurrences = analyzeSuffixOccurrences(s, nextLineTerminator);
  const nextOccurrences = collectNextOccurrences(s);
  const cursor: OccurrenceCursor = { index: 0 };
  for (const next of nextOccurrences) {
    const boundary = Math.max(scheduleStart + 1, next.runStart);
    if (boundary > next.idx - 1) continue;
    if (nextLineTerminator[scheduleStart] < boundary) break;
    const matched = matchNextOccurrence(s, next, occurrences, nextLineTerminator, cursor);
    if (matched) {
      return {
        id: s.slice(0, tokenEnd),
        schedule: `${s.slice(scheduleStart, boundary)} · next ${matched.nextFire} (in ${s.slice(matched.occurrence.groupStart, matched.occurrence.groupEnd)})`,
        prompt: rowPrompt(s, matched.occurrence.promptStart),
      };
    }
  }
  const immediate = nextOccurrences.find(next => next.idx === scheduleStart);
  if (!immediate) return undefined;
  let schedulePosition = scheduleStart - 2;
  while (schedulePosition >= tokenEnd + 1 && isLineTerminator(s[schedulePosition])) {
    schedulePosition--;
  }
  if (schedulePosition < tokenEnd + 1) return undefined;
  const matched = matchNextOccurrence(s, immediate, occurrences, nextLineTerminator, { index: 0 });
  if (!matched) return undefined;
  return {
    id: s.slice(0, tokenEnd),
    schedule: `${s.slice(schedulePosition, schedulePosition + 1)} · next ${matched.nextFire} (in ${s.slice(matched.occurrence.groupStart, matched.occurrence.groupEnd)})`,
    prompt: rowPrompt(s, matched.occurrence.promptStart),
  };
}

function parseWakeupRow(s: string): ScheduledRow | undefined {
  const end = s.length;
  const tokenEnd = readTokenEnd(s, 0);
  if (tokenEnd === 0 || tokenEnd >= end) return undefined;
  const dueStart = skipWhitespace(s, tokenEnd);
  if (!s.startsWith('due', dueStart)) return undefined;
  const dueEnd = dueStart + 3;
  if (dueEnd >= end || !isWhitespaceAt(s, dueEnd)) return undefined;
  const timeStart = skipWhitespace(s, dueEnd);
  if (timeStart >= end) return undefined;
  const nextLineTerminator = buildNextLineTerminator(s);
  const occurrences = analyzeSuffixOccurrences(s, nextLineTerminator);
  const cursor: OccurrenceCursor = { index: 0 };
  while (
    cursor.index < occurrences.list.length &&
    occurrences.list[cursor.index].open <= timeStart + 1
  ) {
    cursor.index++;
  }
  if (cursor.index < occurrences.list.length) {
    const occurrence = occurrences.list[cursor.index];
    const boundary = Math.max(timeStart + 1, occurrence.runStart);
    if (nextLineTerminator[timeStart] >= boundary) {
      return {
        id: s.slice(0, tokenEnd),
        schedule: `due ${s.slice(timeStart, boundary)} (in ${s.slice(occurrence.groupStart, occurrence.groupEnd)})`,
        prompt: rowPrompt(s, occurrence.promptStart),
      };
    }
  }
  const immediate = occurrences.byOpen.get(timeStart);
  if (!immediate) return undefined;
  let timePosition = timeStart - 2;
  while (timePosition >= dueEnd + 1 && isLineTerminator(s[timePosition])) timePosition--;
  if (timePosition < dueEnd + 1) return undefined;
  return {
    id: s.slice(0, tokenEnd),
    schedule: `due ${s.slice(timePosition, timePosition + 1)} (in ${s.slice(immediate.groupStart, immediate.groupEnd)})`,
    prompt: rowPrompt(s, immediate.promptStart),
  };
}

function listRows(output: string, kind: 'wakeup' | 'cron'): ParsedOutput {
  const rows: ScheduledRow[] = [];
  const leftover: string[] = [];
  for (const line of output.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const row = kind === 'cron' ? parseCronRow(trimmed) : parseWakeupRow(trimmed);
    if (!row) {
      leftover.push(trimmed);
      continue;
    }
    rows.push(row);
  }
  if (rows.length > 0) return { rows, leftover: leftover.join('\n') || undefined };
  const trimmed = output.trim();
  if (trimmed === emptyListMessages.get(kind)) return { rows, leftover: trimmed };
  return { leftover: trimmed };
}

function parseOutput(tool: string, input: Record<string, unknown>, output: string): ParsedOutput {
  switch (tool) {
    case 'schedule_wakeup':
      return wakeupConfirmation(output) ?? { leftover: output.trim() };
    case 'cron_create':
      return cronConfirmation(output) ?? { leftover: output.trim() };
    case 'cron_delete':
      return deleteConfirmation(output) ?? { leftover: output.trim() };
    case 'cancel_wakeup':
      return text(input.action) === 'cancel'
        ? (cancelConfirmation(output) ?? { leftover: output.trim() })
        : listRows(output, 'wakeup');
    case 'cron_list':
      return listRows(output, 'cron');
    default:
      return { leftover: output.trim() };
  }
}

export function ScheduledTaskToolCard({ toolPart }: { toolPart: ToolPart }) {
  const state = toolPart.state;
  const input: Record<string, unknown> =
    state.input && typeof state.input === 'object' ? state.input : {};
  const output = state.status === 'completed' ? normalizeTerminalOutput(state.output) : '';
  const parsed = state.status === 'completed' ? parseOutput(toolPart.tool, input, output) : {};
  const prompt = text(input.prompt) ?? parsed.prompt;
  const schedule =
    parsed.schedule ??
    text(input.cron) ??
    (text(input.when) ? `at ${text(input.when)}` : undefined) ??
    (text(input.delay) ? `in ${text(input.delay)}` : undefined);
  const id = parsed.id ?? text(input.id);
  const reason = text(input.reason);
  const rows: [string, string | undefined][] = [
    ['Schedule', schedule],
    ['Task id', id],
    ['Reason', reason],
  ];
  const count = parsed.rows?.length;
  const subtitle =
    count !== undefined
      ? count === 0
        ? 'None scheduled'
        : `${count} ${count === 1 ? 'task' : 'tasks'}`
      : (schedule ?? id ?? prompt);
  const visibleRows = parsed.rows?.slice(0, MAX_LIST_ROWS) ?? [];
  const hiddenRows = (parsed.rows?.length ?? 0) - visibleRows.length;

  return (
    <ToolCardShell
      icon={AlarmClock}
      title={title(toolPart.tool, input)}
      subtitle={subtitle}
      status={state.status}
    >
      <div
        role="region"
        tabIndex={0}
        aria-label="Scheduled task details"
        className="focus-visible:ring-ring max-h-96 min-w-0 space-y-2 overflow-auto focus-visible:ring-2 focus-visible:outline-none"
      >
        {prompt && <ToolCodeBlock content={prompt} label="Prompt" />}
        {rows.some(([, value]) => value !== undefined) && (
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs">
            {rows.map(([label, value]) =>
              value !== undefined ? (
                <Fragment key={label}>
                  <dt className="text-muted-foreground">{label}</dt>
                  <dd className="min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]">{value}</dd>
                </Fragment>
              ) : null
            )}
          </dl>
        )}
        {visibleRows.length > 0 && (
          <ul aria-label="Scheduled tasks" className="space-y-1 text-xs">
            {visibleRows.map(row => (
              <li key={row.id} className="min-w-0">
                <code className="[overflow-wrap:anywhere]">{row.id}</code>
                <div className="text-muted-foreground [overflow-wrap:anywhere]">{row.schedule}</div>
                {row.prompt && <div className="[overflow-wrap:anywhere]">{row.prompt}</div>}
              </li>
            ))}
            {hiddenRows > 0 && <li className="text-muted-foreground">+{hiddenRows} more</li>}
          </ul>
        )}
        {count === 0 && (
          <div className="text-muted-foreground text-xs">
            {parsed.leftover || 'No scheduled tasks.'}
          </div>
        )}
        {count !== 0 && parsed.leftover && (
          <ToolCodeBlock content={parsed.leftover} label="Output" />
        )}
        {state.status === 'completed' && !output.trim() && (
          <div className="text-muted-foreground text-xs">No output.</div>
        )}
        {state.status === 'error' && (
          <ToolCodeBlock
            content={normalizeTerminalOutput(state.error)}
            label="Error"
            className="[&_pre]:text-destructive"
          />
        )}
        {state.status === 'running' && (
          <div className="text-muted-foreground text-xs">Waiting for scheduler result...</div>
        )}
        {state.status === 'pending' && (
          <div className="text-muted-foreground text-xs">Waiting...</div>
        )}
      </div>
    </ToolCardShell>
  );
}
