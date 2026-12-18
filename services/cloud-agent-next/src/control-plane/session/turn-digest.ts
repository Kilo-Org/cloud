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

/** Matches ECMAScript `\s`, used by `singleLine`, without running a regex per character. */
function isWhitespaceCode(code: number): boolean {
  if (code <= 0x20) return code === 0x20 || (code >= 0x09 && code <= 0x0d);
  if (code < 0xa0) return false;
  if (code === 0xa0) return true;
  if (code < 0x1680) return false;
  return (
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000 ||
    code === 0xfeff
  );
}

function hasNonWhitespace(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    if (!isWhitespaceCode(text.charCodeAt(index))) return true;
  }
  return false;
}

/** Collapses whitespace and keeps the start of the text, bounded by `max`. */
function clipHead(text: string, max: number): { text: string; clipped: boolean } {
  if (text.length <= max) return { text: singleLine(text), clipped: false };
  const len = text.length;
  let out = '';
  let i = 0;
  while (i < len) {
    while (i < len && isWhitespaceCode(text.charCodeAt(i))) i += 1;
    if (i >= len) break;
    if (out.length > 0) {
      if (out.length >= max) return { text: `${out.slice(0, max - 1)}…`, clipped: true };
      out += ' ';
      if (out.length >= max) return { text: `${out.slice(0, max - 1)}…`, clipped: true };
    }
    const available = max - out.length;
    const wordStart = i;
    const scanEnd = Math.min(len, wordStart + available + 1);
    while (i < scanEnd && !isWhitespaceCode(text.charCodeAt(i))) i += 1;
    if (i - wordStart > available) {
      const keep = max - 1 - out.length;
      return {
        text: `${out}${keep > 0 ? text.slice(wordStart, wordStart + keep) : ''}…`,
        clipped: true,
      };
    }
    out += text.slice(wordStart, i);
  }
  return { text: out, clipped: false };
}

/** Collapses whitespace and keeps the end of `parts`, where command output usually ends. */
function clipTailParts(parts: Iterable<string>, max: number): { text: string; clipped: boolean } {
  const words: string[] = [];
  let total = 0;
  for (const part of parts) {
    let i = part.length;
    while (i > 0) {
      while (i > 0 && isWhitespaceCode(part.charCodeAt(i - 1))) i -= 1;
      if (i === 0) break;
      const wordEnd = i;
      const hasWords = words.length > 0;
      const allowed = max - total - (hasWords ? 1 : 0);
      if (hasWords && allowed <= 0) {
        const forward = words.reverse().join(' ');
        return { text: `…${forward.slice(total - (max - 1))}`, clipped: true };
      }
      const limit = Math.max(0, wordEnd - (allowed + 1));
      let j = wordEnd;
      while (j > limit && !isWhitespaceCode(part.charCodeAt(j - 1))) j -= 1;
      const wordLength = wordEnd - j;
      if (wordLength > allowed) {
        if (!hasWords) {
          const keep = max - 1;
          return {
            text: `…${keep > 0 ? part.slice(wordEnd - keep, wordEnd) : ''}`,
            clipped: true,
          };
        }
        const keep = max - 1 - total - 1;
        const forward = words.reverse().join(' ');
        return {
          text: `…${
            keep > 0 ? `${part.slice(wordEnd - keep, wordEnd)} ${forward}` : ` ${forward}`
          }`,
          clipped: true,
        };
      }
      words.push(part.slice(j, wordEnd));
      total += (hasWords ? 1 : 0) + wordLength;
      i = j;
    }
  }
  if (words.length === 0) return { text: '', clipped: false };
  return { text: words.reverse().join(' '), clipped: false };
}

/** Collapses whitespace and keeps the end of the text, bounded by `max`. */
function clipTail(text: string, max: number): { text: string; clipped: boolean } {
  if (text.length <= max) return { text: singleLine(text), clipped: false };
  return clipTailParts([text], max);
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

function* toolOutputPartsNewestFirst(tool: ToolItem): Generator<string> {
  const content = tool.state?.content ?? [];
  for (let index = content.length - 1; index >= 0; index -= 1) {
    const entry = content[index];
    if (entry === undefined) continue;
    if (entry.type === 'file') {
      const file = entry as { name?: string; uri?: string };
      yield `[file ${file.name ?? file.uri ?? ''}]`;
    } else if (typeof entry.text === 'string' && entry.text.length > 0) {
      yield entry.text;
    }
  }
}

/** Counts an answer's lines without formatting any of them. */
function countAnswerLines(message: Kilo2Message): number {
  let count = message.error === undefined ? 0 : 1;
  for (const item of message.content ?? []) {
    if (item.type === 'text') {
      if (typeof item.text === 'string' && hasNonWhitespace(item.text)) count += 1;
      continue;
    }
    if (item.type === 'tool' && typeof item.id === 'string') count += 2;
  }
  return count;
}

type AnswerLine = { line: string; clipped: boolean };

/** Yields an answer's lines newest-first, formatting each only when it is reached. */
function* answerLinesNewestFirst(message: Kilo2Message): Generator<AnswerLine> {
  if (message.error !== undefined) {
    const clipped = clipHead(message.error.message, FAILURE_CHARS);
    yield { line: `failed: ${clipped.text}`, clipped: clipped.clipped };
  }
  const content = message.content ?? [];
  for (let index = content.length - 1; index >= 0; index -= 1) {
    const item = content[index];
    if (item === undefined) continue;
    if (item.type === 'text') {
      if (typeof item.text === 'string' && hasNonWhitespace(item.text)) {
        const clipped = clipHead(item.text, AGENT_CHARS);
        yield { line: `agent: ${clipped.text}`, clipped: clipped.clipped };
      }
      continue;
    }
    if (item.type !== 'tool' || typeof item.id !== 'string') continue;
    const status = item.state?.status;
    if (status === 'error') {
      const messageError = item.state?.error?.message;
      const error =
        typeof messageError === 'string'
          ? clipTail(messageError, TOOL_OUTPUT_CHARS)
          : clipTailParts(toolOutputPartsNewestFirst(item), TOOL_OUTPUT_CHARS);
      const ref = encodeToolRef(message.id, item.id);
      yield {
        line: `  error: ${error.text || '(none)'} [ref=${ref}]`,
        clipped: error.clipped,
      };
    } else if (status === 'completed') {
      const output = clipTailParts(toolOutputPartsNewestFirst(item), TOOL_OUTPUT_CHARS);
      const full = output.clipped
        ? ` [full output: ref=${encodeToolRef(message.id, item.id)}]`
        : '';
      yield { line: `  output: ${output.text || '(none)'}${full}`, clipped: output.clipped };
    } else {
      yield {
        line: `  status: running [ref=${encodeToolRef(message.id, item.id)}]`,
        clipped: false,
      };
    }
    const input = clipHead(toolInputText(item), TOOL_INPUT_CHARS);
    yield {
      line: `tool ${item.name ?? 'unknown'} ${input.text}`,
      clipped: input.clipped,
    };
  }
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
  const user = input.userText === null ? null : clipHead(input.userText, USER_CHARS);
  const head = `user: ${user === null ? '(not stored yet)' : user.text}`;
  const footer: string[] = [];
  if (input.answeredWithLaterMessage) footer.push('note: answered together with a later message');
  const failure = input.failure === null ? null : clipHead(input.failure, FAILURE_CHARS);
  if (failure !== null) footer.push(`failed: ${failure.text}`);
  let headAndFooterSize = head.length + 1;
  for (const line of footer) headAndFooterSize += line.length + 1;
  // The left-out marker line is at most this long.
  let budget = max - headAndFooterSize - 32;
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
    const lines = answerLinesNewestFirst(message);
    let accepted = 0;
    for (;;) {
      if (budget <= 0) {
        const remaining = countAnswerLines(message) - accepted;
        if (remaining > 0) leftOut += remaining;
        budget = 0;
        break;
      }
      const next = lines.next();
      if (next.done) break;
      const { line, clipped } = next.value;
      if (budget - (line.length + 1) < 0) {
        // Fit part of the newest line rather than dropping it entirely; the rest of this
        // message and every older line are left out.
        const room = budget - 2;
        if (room > 0 && line.length > 0) {
          tail.push(`${line.slice(0, room)}…`);
          clippedLine = true;
        }
        leftOut += countAnswerLines(message) - accepted - (room > 0 ? 1 : 0);
        budget = 0;
        break;
      }
      if (clipped) clippedLine = true;
      budget -= line.length + 1;
      tail.push(line);
      accepted += 1;
    }
  }
  tail.reverse();
  const truncated =
    (user !== null && user.clipped) ||
    (failure !== null && failure.clipped) ||
    leftOut > 0 ||
    stoppedEarly ||
    clippedLine;
  const marker = stoppedEarly
    ? '… earlier lines left out'
    : leftOut > 0
      ? `… ${leftOut} earlier ${leftOut === 1 ? 'line' : 'lines'} left out`
      : null;
  const lines = [head, ...(marker === null ? [] : [marker]), ...tail, ...footer];
  return { text: lines.join('\n'), truncated };
}
