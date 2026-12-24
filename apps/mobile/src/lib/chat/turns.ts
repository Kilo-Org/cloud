/* eslint-disable max-lines -- the transcript cache, its compiled turns, and the drawing rules stay together so a cached entry cannot drift from the output it stands for. */
import {
  type FilePart,
  type MessageInfo,
  type Part,
  type StoredMessage,
} from '@kilocode/cloud-agent-sdk';
import { type Turn, type TurnPart } from '@kilocode/harness-sdk';

import { type LocalImage } from '@/lib/agent-attachments/local-image';
import { type Displaced, type Question } from './state';
import { pendingTool, resolvedTool } from './answer-parts';

/**
 * A harness turn, as the bubble that draws an agent message.
 *
 * `MessageBubble` renders the cloud agent's shape, and every screen in this app
 * that shows a conversation goes through it. A chat is a conversation, so it
 * goes through it too rather than growing a second bubble that drifts from the
 * first.
 *
 * The fields a chat has no answer for are filled with neutral values: there is
 * no path, no cost and no token accounting on the device, and inventing numbers
 * for them would put wrong ones on the screen.
 *
 * The model and the time are left blank too, and the details sheet then leaves
 * out their rows. A turn does not say which model wrote it, and a session
 * freezes its model: a switch copies every turn into a session on the new one.
 * Naming the model the chat is on now would credit the new model with what the
 * old one wrote. The copy gives every turn a new identifier, so the time inside
 * that identifier is the time of the switch, not the time the turn was said.
 */

const infoFor = (turn: Turn): MessageInfo =>
  turn.role === 'user'
    ? {
        id: turn.id,
        sessionID: turn.sessionId,
        role: 'user',
        time: { created: 0 },
        agent: 'chat',
        model: { providerID: '', modelID: '' },
      }
    : {
        id: turn.id,
        sessionID: turn.sessionId,
        role: 'assistant',
        time: { created: 0 },
        parentID: '',
        modelID: '',
        providerID: '',
        mode: 'ask',
        agent: 'chat',
        path: { cwd: '', root: '' },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      };

type StoredImage = Extract<TurnPart, { kind: 'image' }>;

/**
 * One data URL per image, built once. The URL is the whole image, and the
 * transcript is drawn again for every word of an answer, so it is keyed by the
 * stored part or the question image it came from rather than built on every draw.
 */
const urls = new WeakMap<StoredImage | LocalImage, string>();

function imagePart(
  image: StoredImage | LocalImage,
  id: string,
  turn: Pick<Turn, 'id' | 'sessionId'>
): FilePart {
  let url = urls.get(image);
  if (url === undefined) {
    url = `data:${image.media};base64,${'body' in image ? image.body : image.data}`;
    urls.set(image, url);
  }
  return {
    id,
    sessionID: turn.sessionId,
    messageID: turn.id,
    type: 'file',
    mime: image.media,
    url,
  };
}

function asMessage(
  turn: Turn,
  results?: ReadonlyMap<string, Extract<TurnPart, { kind: 'toolResult' }>>
): StoredMessage {
  const parts: Part[] = [];
  for (const part of turn.parts) {
    const identity = { id: part.id, sessionID: turn.sessionId, messageID: turn.id };
    switch (part.kind) {
      case 'text': {
        if (part.body !== '') {
          parts.push({ ...identity, type: 'text', text: part.body });
        }
        break;
      }
      case 'image': {
        parts.push(imagePart(part, part.id, turn));
        break;
      }
      case 'reasoning': {
        if (part.body !== '') {
          parts.push({
            ...identity,
            type: 'reasoning',
            text: part.body,
            time: { start: 0, end: 0 },
          });
        }
        break;
      }
      case 'toolCall': {
        const tool = pendingTool({
          ...identity,
          callID: part.callId,
          tool: part.name,
          raw: part.body,
        });
        const result = results?.get(part.id);
        parts.push(result === undefined ? tool : resolvedTool(tool, result));
        break;
      }
      case 'summary':
      case 'redacted':
      case 'toolResult': {
        break;
      }
      default: {
        break;
      }
    }
  }
  return { info: infoFor(turn), parts };
}

/** The identifier of the question that has no answer yet. Its Retry hangs off it. */
export const askedMessageId = (sessionId: string): string => `${sessionId}:asked`;

/**
 * The identifier of a question a later send kept, which is what its bubble is
 * drawn under and what its Retry finds it by.
 */
export const displacedMessageId = (sessionId: string, id: string): string =>
  `${sessionId}:displaced:${id}`;

/**
 * The identifier of the words an answer had reached before it was stopped or
 * failed, drawn under the question with that identifier. How it ended, and its
 * Retry, hang off it.
 */
export const partialAnswerMessageId = (questionId: string): string => `${questionId}:partial`;

/** The words an answer had reached before it ended, as the assistant bubble under its question. */
function partialAnswerMessage(questionId: string, sessionId: string, text: string): StoredMessage {
  const id = partialAnswerMessageId(questionId);
  return asMessage({
    id,
    sessionId,
    role: 'assistant',
    parts: [{ id: `${id}:text`, kind: 'text', body: text }],
  });
}

/** A question that is not in the store yet, as the bubble a person sees. */
function questionMessage(turn: Pick<Turn, 'id' | 'sessionId'>, question: Question): StoredMessage {
  const message = asMessage({
    ...turn,
    role: 'user',
    parts:
      question.text === '' ? [] : [{ id: `${turn.id}:text`, kind: 'text', body: question.text }],
  });
  const images = question.images.map((image, index) =>
    imagePart(image, `${turn.id}:image:${index}`, turn)
  );
  return { ...message, parts: [...images, ...message.parts] };
}

/**
 * The whole transcript, plus what is not in the store yet: the question being
 * answered right now, the answer as it arrives, and anything typed while that
 * was happening.
 *
 * The array fields are immutable snapshots: callers replace the array or its
 * entries rather than mutating them in place, because the cache fingerprints
 * them by length, reference, and boundary entries.
 *
 * The pending question is drawn from what the app remembers rather than from the
 * store, because the store holds a question and its answer together or neither.
 * It is what the Retry hangs off, and it is on screen from the moment it is
 * asked rather than when its answer lands. When its answer was stopped or
 * failed after words arrived, those words are drawn under it.
 *
 * A question a later send kept is drawn among the turns as well, after the ones
 * that came before it, so the conversation reads in the order it happened: a
 * failure can sit above the answer that came after it, rather than being pushed
 * to the bottom under everything said since.
 *
 * A kept question asked again is one bubble, not two: the slot names it, and it
 * stays where it was said while it is being asked, so a later question never
 * reads above an earlier one. Only a question the transcript does not hold is
 * drawn from the slot.
 */
type TranscriptInput = {
  readonly sessionId: string;
  readonly turns: readonly Turn[];
  readonly answering: readonly Part[];
  readonly asked: string | null;
  /** The images the pending question carries. */
  readonly askedImages: readonly LocalImage[];
  /** The kept question the slot is asking again, when it is one. */
  readonly askedFrom?: string | null;
  /** The words the slot's stopped or failed answer had reached, when it has any. */
  readonly askedAnswer?: string | null;
  /** The questions a later send took the slot from, oldest first. */
  readonly displaced?: readonly Displaced[];
  /** Questions typed while an answer was arriving, in the order they go. */
  readonly waiting: readonly Question[];
};

/**
 * A cheap fingerprint of an array that catches replacements, length changes
 * and boundary changes without walking its entries. Empty arrays compare by
 * shape alone so a fresh `[]` matches the cached one.
 *
 * This relies on the arrays being immutable snapshots (see `TranscriptInput`):
 * an interior element replaced or mutated in place keeps the same fingerprint.
 */
type ListSignature<T> = {
  readonly length: number;
  readonly ref: readonly T[] | null;
  readonly first: T | undefined;
  readonly last: T | undefined;
};

function listSignature<T>(list: readonly T[]): ListSignature<T> {
  const length = list.length;
  if (length === 0) {
    return { length, ref: null, first: undefined, last: undefined };
  }
  return { length, ref: list, first: list[0], last: list[length - 1] };
}

function sameList<T>(a: ListSignature<T>, b: ListSignature<T>): boolean {
  return a.length === b.length && a.ref === b.ref && a.first === b.first && a.last === b.last;
}

type CompiledTurns = {
  readonly signature: ListSignature<Turn>;
  /** One entry per stored turn, or null when the turn draws no bubble. */
  readonly perTurn: readonly (StoredMessage | null)[];
};

type PrefixKey = {
  readonly asked: string | null;
  readonly askedFrom: string | null;
  readonly askedAnswer: string | null;
  readonly askedImages: ListSignature<LocalImage>;
  readonly displaced: ListSignature<Displaced>;
};

type PrefixCache = {
  readonly key: PrefixKey;
  readonly messages: readonly StoredMessage[];
  readonly heldKept: ReadonlySet<string>;
};

type TailKey = {
  readonly waiting: ListSignature<Question>;
  readonly displaced: ListSignature<Displaced>;
};

type TailCache = {
  readonly key: TailKey;
  readonly messages: readonly StoredMessage[];
};

type SessionCache = {
  readonly cachedAt: number;
  compiled: CompiledTurns | null;
  prefix: PrefixCache | null;
  tail: TailCache | null;
};

const TRANSCRIPT_CACHE_MAX = 32;
const TRANSCRIPT_CACHE_TTL_MS = 5 * 60_000;
const transcriptCaches = new Map<string, SessionCache>();

/** Drops cached transcripts, for one session or for every session on sign-out. */
export function invalidateTranscriptCache(sessionId?: string): void {
  if (sessionId === undefined) {
    transcriptCaches.clear();
  } else {
    transcriptCaches.delete(sessionId);
  }
}

function sweepExpired(now: number): void {
  for (const [id, entry] of transcriptCaches) {
    if (now - entry.cachedAt >= TRANSCRIPT_CACHE_TTL_MS) {
      transcriptCaches.delete(id);
    }
  }
}

function cacheFor(sessionId: string, now: number): SessionCache {
  const existing = transcriptCaches.get(sessionId);
  if (existing !== undefined) {
    if (now - existing.cachedAt < TRANSCRIPT_CACHE_TTL_MS) {
      /* Re-insert so the map's insertion order is the LRU order. */
      transcriptCaches.delete(sessionId);
      transcriptCaches.set(sessionId, existing);
      return existing;
    }
    transcriptCaches.delete(sessionId);
  }
  sweepExpired(now);
  const created: SessionCache = { cachedAt: now, compiled: null, prefix: null, tail: null };
  transcriptCaches.set(sessionId, created);
  while (transcriptCaches.size > TRANSCRIPT_CACHE_MAX) {
    const oldest = transcriptCaches.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    transcriptCaches.delete(oldest);
  }
  return created;
}

function compileTurns(turns: readonly Turn[], signature: ListSignature<Turn>): CompiledTurns {
  const calls = new Map<string, string>();
  const results = new Map<string, Extract<TurnPart, { kind: 'toolResult' }>>();
  for (const turn of turns) {
    for (const part of turn.parts) {
      if (part.kind === 'toolCall') {
        calls.set(part.callId, part.id);
      }
      if (part.kind === 'toolResult') {
        const id = calls.get(part.callId);
        if (id !== undefined) {
          results.set(id, part);
          calls.delete(part.callId);
        }
      }
    }
  }
  const perTurn: (StoredMessage | null)[] = [];
  for (const turn of turns) {
    const message = asMessage(turn, results);
    perTurn.push(message.parts.some(part => part.type !== 'reasoning') ? message : null);
  }
  return { signature, perTurn };
}

function compiledFor(cache: SessionCache, turns: readonly Turn[]): CompiledTurns {
  const signature = listSignature(turns);
  if (cache.compiled !== null && sameList(signature, cache.compiled.signature)) {
    return cache.compiled;
  }
  const compiled = compileTurns(turns, signature);
  cache.compiled = compiled;
  cache.prefix = null;
  cache.tail = null;
  return compiled;
}

function prefixKeyOf(input: TranscriptInput): PrefixKey {
  return {
    asked: input.asked,
    askedFrom: input.askedFrom ?? null,
    askedAnswer: input.askedAnswer ?? null,
    askedImages: listSignature(input.askedImages),
    displaced: listSignature(input.displaced ?? []),
  };
}

function samePrefixKey(a: PrefixKey, b: PrefixKey): boolean {
  return (
    a.asked === b.asked &&
    a.askedFrom === b.askedFrom &&
    a.askedAnswer === b.askedAnswer &&
    sameList(a.askedImages, b.askedImages) &&
    sameList(a.displaced, b.displaced)
  );
}

function buildPrefix(input: TranscriptInput, compiled: CompiledTurns, key: PrefixKey): PrefixCache {
  const displaced = input.displaced ?? [];
  /* Where each kept question goes: the count of turns before it is an index
     into the stored ones, and a count the store has since shrunk below — a
     compacted conversation — puts it after all of them rather than nowhere. */
  const keptAfter = new Map<number, Displaced[]>();
  for (const question of displaced) {
    const at = Math.min(question.afterTurns, compiled.perTurn.length);
    const held = keptAfter.get(at);
    if (held === undefined) {
      keptAfter.set(at, [question]);
    } else {
      held.push(question);
    }
  }
  const drawn: StoredMessage[] = [];
  const heldKept = new Set<string>();
  const drawKept = (after: number) => {
    for (const question of keptAfter.get(after) ?? []) {
      heldKept.add(question.id);
      const id = displacedMessageId(input.sessionId, question.id);
      drawn.push(questionMessage({ id, sessionId: input.sessionId }, question));
      /* The slot asking it again is its latest attempt, so that attempt's words
         stand under it rather than the ones an earlier Stop left. */
      const answer =
        question.id === input.askedFrom ? (input.askedAnswer ?? null) : (question.answer ?? null);
      if (answer !== null) {
        drawn.push(partialAnswerMessage(id, input.sessionId, answer));
      }
    }
  };
  for (const [index, message] of compiled.perTurn.entries()) {
    drawKept(index);
    if (message !== null) {
      drawn.push(message);
    }
  }
  drawKept(compiled.perTurn.length);
  /* The slot's question is drawn on its own only when the transcript does not
     already hold it. A retry of a kept question names it, and that bubble — at
     the place it was said — is the attempt on screen. */
  if (input.asked !== null && !(input.askedFrom != null && heldKept.has(input.askedFrom))) {
    const id = askedMessageId(input.sessionId);
    drawn.push(
      questionMessage(
        { id, sessionId: input.sessionId },
        { text: input.asked, images: input.askedImages }
      )
    );
    if (input.askedAnswer != null) {
      drawn.push(partialAnswerMessage(id, input.sessionId, input.askedAnswer));
    }
  }
  return { key, messages: drawn, heldKept };
}

function tailKeyOf(input: TranscriptInput): TailKey {
  return {
    waiting: listSignature(input.waiting),
    displaced: listSignature(input.displaced ?? []),
  };
}

function sameTailKey(a: TailKey, b: TailKey): boolean {
  return sameList(a.waiting, b.waiting) && sameList(a.displaced, b.displaced);
}

function buildTail(
  input: TranscriptInput,
  heldKept: ReadonlySet<string>
): readonly StoredMessage[] {
  const drawn: StoredMessage[] = [];
  for (const [index, question] of input.waiting.entries()) {
    /* A question waiting to be asked again is already in the transcript: a
       second bubble under it would say the same thing twice. */
    const alreadyDrawn = question.from != null && heldKept.has(question.from);
    if (!alreadyDrawn) {
      drawn.push(
        questionMessage(
          { id: `${input.sessionId}:waiting:${index}`, sessionId: input.sessionId },
          question
        )
      );
    }
  }
  return drawn;
}

export function asMessages(input: TranscriptInput): StoredMessage[] {
  const cache = cacheFor(input.sessionId, Date.now());
  const compiled = compiledFor(cache, input.turns);

  const prefixKey = prefixKeyOf(input);
  let prefix = cache.prefix;
  if (prefix === null || !samePrefixKey(prefix.key, prefixKey)) {
    prefix = buildPrefix(input, compiled, prefixKey);
    cache.prefix = prefix;
  }

  const tailKey = tailKeyOf(input);
  let tail = cache.tail;
  if (tail === null || !sameTailKey(tail.key, tailKey)) {
    tail = { key: tailKey, messages: buildTail(input, prefix.heldKept) };
    cache.tail = tail;
  }

  /* Always hand back a fresh array: a caller may sort or splice the transcript
     it was given without touching the cached prefix or tail. */
  const drawn = [...prefix.messages];
  if (input.answering.some(part => part.type !== 'reasoning')) {
    drawn.push({
      info: infoFor({
        id: `${input.sessionId}:answering`,
        sessionId: input.sessionId,
        role: 'assistant',
        parts: [],
      }),
      parts: [...input.answering],
    });
  }
  for (const message of tail.messages) {
    drawn.push(message);
  }
  return drawn;
}
