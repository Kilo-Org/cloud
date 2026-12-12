import type { Kilo2Message } from '@kilocode/session-ingest-contracts';

/**
 * A compact text digest of one turn: the user message, then each answer's text and tool calls in
 * order. It reads the native graph (the user message and the assistant messages whose `parentID`
 * is that message), never `events.execution_id`, which is empty on native rows. The newest lines
 * are kept within the caller's character budget.
 *
 * Every tool line names a stable ref. `GET /v1/chats/:id/tools/:ref` resolves it to the complete
 * stored output of that one call.
 */

export const DIGEST_MIN_CHARS = 1000;
export const DIGEST_MAX_CHARS = 64_000;
export const DIGEST_DEFAULT_CHARS = 6000;
/** The most answer messages one digest reads, newest first. */
export const DIGEST_MAX_MESSAGES = 500;

const USER_CHARS = 300;
const AGENT_CHARS = 1200;
const TOOL_INPUT_CHARS = 300;
const TOOL_OUTPUT_CHARS = 1200;
const FAILURE_CHARS = 300;

const REF_PREFIX = 'part/';
const MAX_ID_LENGTH = 256;

/**
 * The public tool ref: the entity of one tool call (`part/<assistantMessageId>/<callId>`) in
 * base64url. It is opaque and URL-safe, so a call id with `/` or `:` stays one path segment.
 */
export function encodeToolRef(assistantMessageId: string, callId: string): string {
  const bytes = new TextEncoder().encode(`${REF_PREFIX}${assistantMessageId}/${callId}`);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

export function decodeToolRef(ref: string): { assistantMessageId: string; callId: string } | null {
  if (ref.length === 0 || ref.length > 1024 || !/^[A-Za-z0-9_-]+$/.test(ref)) return null;
  let text: string;
  try {
    const binary = atob(ref.replaceAll('-', '+').replaceAll('_', '/'));
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(
      Uint8Array.from(binary, char => char.charCodeAt(0))
    );
  } catch {
    return null;
  }
  if (!text.startsWith(REF_PREFIX)) return null;
  const rest = text.slice(REF_PREFIX.length);
  const slash = rest.indexOf('/');
  if (slash <= 0) return null;
  const assistantMessageId = rest.slice(0, slash);
  const callId = rest.slice(slash + 1);
  if (callId.length === 0 || assistantMessageId.length > MAX_ID_LENGTH) return null;
  if (callId.length > MAX_ID_LENGTH) return null;
  return { assistantMessageId, callId };
}

function singleLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** Keeps the start of the text. */
function clip(text: string, max: number): string {
  const line = singleLine(text);
  return line.length <= max ? line : `${line.slice(0, max - 1)}…`;
}

/** Keeps the end of the text, where command output usually ends with its result. */
function clipStart(text: string, max: number): string {
  const line = singleLine(text);
  return line.length <= max ? line : `…${line.slice(line.length - max + 1)}`;
}

type ToolItem = NonNullable<Kilo2Message['content']>[number];

/** The complete text output of one tool call, in content order. */
export function toolOutputText(tool: ToolItem): string {
  const content = tool.state?.content ?? [];
  return content
    .map(entry => {
      if (entry.type === 'file') {
        const file = entry as { name?: string; uri?: string };
        return `[file ${file.name ?? file.uri ?? ''}]`;
      }
      return typeof entry.text === 'string' ? entry.text : '';
    })
    .filter(text => text.length > 0)
    .join('\n');
}

function toolInputText(tool: ToolItem): string {
  const input = tool.state?.input;
  if (input === undefined) return '';
  return typeof input === 'string' ? input : JSON.stringify(input);
}

function longerThan(text: string, max: number): boolean {
  return singleLine(text).length > max;
}

function answerLines(message: Kilo2Message): { lines: string[]; clipped: boolean } {
  const lines: string[] = [];
  let clipped = false;
  for (const item of message.content ?? []) {
    if (item.type === 'text' && typeof item.text === 'string' && item.text.trim().length > 0) {
      clipped ||= longerThan(item.text, AGENT_CHARS);
      lines.push(`agent: ${clip(item.text, AGENT_CHARS)}`);
      continue;
    }
    if (item.type !== 'tool' || typeof item.id !== 'string') continue;
    const input = toolInputText(item);
    clipped ||= longerThan(input, TOOL_INPUT_CHARS);
    lines.push(`tool ${item.name ?? 'unknown'} ${clip(input, TOOL_INPUT_CHARS)}`);
    const ref = encodeToolRef(message.id, item.id);
    const status = item.state?.status;
    if (status === 'error') {
      const error = item.state?.error?.message ?? toolOutputText(item);
      clipped ||= longerThan(error, TOOL_OUTPUT_CHARS);
      lines.push(`  error: ${clipStart(error, TOOL_OUTPUT_CHARS) || '(none)'} [ref=${ref}]`);
    } else if (status === 'completed') {
      const output = toolOutputText(item);
      clipped ||= longerThan(output, TOOL_OUTPUT_CHARS);
      const shown = clipStart(output, TOOL_OUTPUT_CHARS);
      const full = shown === singleLine(output) ? '' : ` [full output: ref=${ref}]`;
      lines.push(`  output: ${shown || '(none)'}${full}`);
    } else {
      lines.push(`  status: running [ref=${ref}]`);
    }
  }
  if (message.error !== undefined) {
    clipped ||= longerThan(message.error.message, FAILURE_CHARS);
    lines.push(`failed: ${clip(message.error.message, FAILURE_CHARS)}`);
  }
  return { lines, clipped };
}

export type TurnDigestInput = {
  /** The user message text, or null when the native user row is not stored yet. */
  userText: string | null;
  /** Answer messages, newest first. Reading stops once the budget is full. */
  answersNewestFirst: Iterable<Kilo2Message>;
  /** The turn's terminal failure, if it failed. */
  failure: string | null;
  /** The turn was answered together with a later message of the same batch. */
  answeredWithLaterMessage: boolean;
  max: number;
};

/**
 * The head line stays first. Older answer lines leave first when the budget is full, and a
 * marker line says that they were left out.
 */
export function buildTurnDigest(input: TurnDigestInput): { text: string; truncated: boolean } {
  const max = Math.min(Math.max(Math.trunc(input.max), DIGEST_MIN_CHARS), DIGEST_MAX_CHARS);
  const userClipped = input.userText !== null && longerThan(input.userText, USER_CHARS);
  const failureClipped = input.failure !== null && longerThan(input.failure, FAILURE_CHARS);
  const head = `user: ${input.userText === null ? '(not stored yet)' : clip(input.userText, USER_CHARS)}`;
  const footer: string[] = [];
  if (input.answeredWithLaterMessage) footer.push('note: answered together with a later message');
  if (input.failure !== null) footer.push(`failed: ${clip(input.failure, FAILURE_CHARS)}`);
  const size = (lines: readonly string[]) => lines.reduce((sum, line) => sum + line.length + 1, 0);
  // The left-out marker line is at most this long.
  let budget = max - size([head, ...footer]) - 32;
  const tail: string[] = [];
  let leftOut = 0;
  let stoppedEarly = false;
  let clippedLine = false;
  let read = 0;
  for (const message of input.answersNewestFirst) {
    if (budget <= 0 || read >= DIGEST_MAX_MESSAGES) {
      stoppedEarly = true;
      break;
    }
    read += 1;
    const answer = answerLines(message);
    if (answer.clipped) clippedLine = true;
    for (let index = answer.lines.length - 1; index >= 0; index -= 1) {
      const line = answer.lines[index] ?? '';
      if (budget - (line.length + 1) < 0) {
        // Fit part of the newest line rather than dropping it entirely; the rest of this
        // message and every older line are left out.
        const room = budget - 2;
        if (room > 0 && line.length > 0) {
          tail.unshift(`${line.slice(0, room)}…`);
          clippedLine = true;
        }
        leftOut += index + (room > 0 ? 0 : 1);
        budget = 0;
        break;
      }
      budget -= line.length + 1;
      tail.unshift(line);
    }
  }
  const truncated = userClipped || failureClipped || leftOut > 0 || stoppedEarly || clippedLine;
  const marker = stoppedEarly
    ? '… earlier lines left out'
    : leftOut > 0
      ? `… ${leftOut} earlier ${leftOut === 1 ? 'line' : 'lines'} left out`
      : null;
  const lines = [head, ...(marker === null ? [] : [marker]), ...tail, ...footer];
  return { text: lines.join('\n'), truncated };
}
