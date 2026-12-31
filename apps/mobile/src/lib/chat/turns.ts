/* eslint-disable max-lines -- the transcript builder owns turn conversion, tool matching, and its per-reference caches. */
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

type ToolResultPart = Extract<TurnPart, { kind: 'toolResult' }>;

type BuiltTurn = {
  readonly message: StoredMessage;
  /** The result part each tool call matched when the message was built. */
  readonly matched: readonly (readonly [string, ToolResultPart | undefined])[];
};

function buildMessage(turn: Turn, results?: ReadonlyMap<string, ToolResultPart>): BuiltTurn {
  const parts: Part[] = [];
  const matched: [string, ToolResultPart | undefined][] = [];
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
        matched.push([part.id, result]);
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
  return { message: { info: infoFor(turn), parts }, matched };
}

function asMessage(turn: Turn, results?: ReadonlyMap<string, ToolResultPart>): StoredMessage {
  return buildMessage(turn, results).message;
}

/**
 * One built message per turn reference. A streamed answer publishes a new
 * `answering` array while the stored turns stay the same objects, so reusing
 * the built message keeps every settled bubble referentially identical and
 * avoids rebuilding its parts for every chunk.
 *
 * A turn with a tool call still depends on whether a later result turn answered
 * it. The result part it matched is kept beside the message, and the message is
 * rebuilt when that part changes.
 */
const builtTurns = new WeakMap<Turn, BuiltTurn>();

function cachedTurnMessage(turn: Turn, results: ReadonlyMap<string, ToolResultPart>): BuiltTurn {
  const cached = builtTurns.get(turn);
  if (cached?.matched.every(([id, part]) => results.get(id) === part)) {
    return cached;
  }
  const built = buildMessage(turn, results);
  builtTurns.set(turn, built);
  return built;
}

type TurnsCache = {
  readonly turns: readonly Turn[];
  readonly messages: readonly (StoredMessage | null)[];
  /** Unmatched tool calls at the end of the scan, by call id. */
  readonly calls: ReadonlyMap<string, string>;
  /** The result each matched tool call part found. */
  readonly results: ReadonlyMap<string, ToolResultPart>;
  /** The turn each tool call part lives in. */
  readonly owners: ReadonlyMap<string, number>;
};

const scanCache = new WeakMap<readonly Turn[], TurnsCache>();
/**
 * Recent scans that started with the same first turn. Appending to a
 * conversation keeps the first turn object, so a later turns array can reuse
 * the shared prefix instead of rescanning every settled part. Bounded so a
 * transcript with many forks cannot accumulate old arrays.
 */
const scansByFirstTurn = new WeakMap<Turn, TurnsCache[]>();
const MAX_PREFIX_CANDIDATES = 4;

const messageOrNull = (message: StoredMessage): StoredMessage | null =>
  message.parts.some(part => part.type !== 'reasoning') ? message : null;

type ScanState = {
  readonly calls: Map<string, string>;
  readonly results: Map<string, ToolResultPart>;
  readonly owners: Map<string, number>;
  readonly changed?: Set<string>;
};

function scanParts(turn: Turn, index: number, state: ScanState): void {
  for (const part of turn.parts) {
    if (part.kind === 'toolCall') {
      state.calls.set(part.callId, part.id);
      state.owners.set(part.id, index);
    }
    if (part.kind === 'toolResult') {
      const id = state.calls.get(part.callId);
      if (id !== undefined) {
        state.results.set(id, part);
        state.calls.delete(part.callId);
        state.changed?.add(id);
      }
    }
  }
}

function rememberTurns(turns: readonly Turn[], built: TurnsCache): TurnsCache {
  scanCache.set(turns, built);
  if (turns.length === 0) {
    return built;
  }
  const first = turns[0];
  if (first === undefined) {
    return built;
  }
  const candidates = scansByFirstTurn.get(first);
  if (candidates === undefined) {
    scansByFirstTurn.set(first, [built]);
    return built;
  }
  const existing = candidates.findIndex(candidate => candidate.turns === turns);
  if (existing !== -1) {
    candidates[existing] = built;
  } else {
    candidates.push(built);
    if (candidates.length > MAX_PREFIX_CANDIDATES) {
      candidates.shift();
    }
  }
  return built;
}

function fullScanTurns(turns: readonly Turn[]): TurnsCache {
  const state: ScanState = {
    calls: new Map<string, string>(),
    results: new Map<string, ToolResultPart>(),
    owners: new Map<string, number>(),
  };
  for (let index = 0; index < turns.length; index += 1) {
    const turn = turns[index];
    if (turn !== undefined) {
      scanParts(turn, index, state);
    }
  }
  const messages = turns.map(turn => messageOrNull(cachedTurnMessage(turn, state.results).message));
  return rememberTurns(turns, {
    turns,
    messages,
    calls: state.calls,
    results: state.results,
    owners: state.owners,
  });
}

function matchingPrefix(turns: readonly Turn[]): TurnsCache | undefined {
  const first = turns[0];
  if (first === undefined) {
    return undefined;
  }
  const candidates = scansByFirstTurn.get(first);
  if (candidates === undefined) {
    return undefined;
  }
  let best: TurnsCache | undefined = undefined;
  for (const candidate of candidates) {
    const isLonger = best === undefined || candidate.turns.length > best.turns.length;
    if (isLonger && candidate.turns.length <= turns.length) {
      let matches = true;
      for (let index = 0; index < candidate.turns.length; index += 1) {
        if (turns[index] !== candidate.turns[index]) {
          matches = false;
          break;
        }
      }
      if (matches) {
        best = candidate;
      }
    }
  }
  return best;
}

function appendScanTurns(turns: readonly Turn[], base: TurnsCache): TurnsCache {
  const changed = new Set<string>();
  const state: ScanState = {
    calls: new Map(base.calls),
    results: new Map(base.results),
    owners: new Map(base.owners),
    changed,
  };
  const results = state.results;
  const owners = state.owners;
  const prefixLength = base.turns.length;
  for (let index = prefixLength; index < turns.length; index += 1) {
    const turn = turns[index];
    if (turn !== undefined) {
      scanParts(turn, index, state);
    }
  }
  const messages = base.messages.slice(0, prefixLength);
  const rebuilt = new Set<number>();
  for (const id of changed) {
    const owner = owners.get(id);
    if (owner !== undefined && owner < prefixLength && !rebuilt.has(owner)) {
      rebuilt.add(owner);
      const turn = turns[owner];
      if (turn !== undefined) {
        messages[owner] = messageOrNull(cachedTurnMessage(turn, results).message);
      }
    }
  }
  for (let index = prefixLength; index < turns.length; index += 1) {
    const turn = turns[index];
    if (turn !== undefined) {
      messages.push(messageOrNull(cachedTurnMessage(turn, results).message));
    }
  }
  return rememberTurns(turns, {
    turns,
    messages,
    calls: state.calls,
    results,
    owners,
  });
}

function cachedTurns(turns: readonly Turn[]): TurnsCache {
  const cached = scanCache.get(turns);
  if (cached !== undefined) {
    return cached;
  }
  const prefix = matchingPrefix(turns);
  return prefix === undefined ? fullScanTurns(turns) : appendScanTurns(turns, prefix);
}

type QuestionCacheEntry = {
  readonly sessionId: string;
  readonly id: string;
  readonly text: string;
  readonly message: StoredMessage;
};

type QuestionKey = LocalImage | readonly LocalImage[] | Displaced | Question;

const questionMessages = new WeakMap<QuestionKey, QuestionCacheEntry>();

function cachedQuestionMessage(
  key: QuestionKey,
  turn: Pick<Turn, 'id' | 'sessionId'>,
  question: Question
): StoredMessage {
  const cached = questionMessages.get(key);
  if (
    cached !== undefined &&
    cached.sessionId === turn.sessionId &&
    cached.id === turn.id &&
    cached.text === question.text
  ) {
    return cached.message;
  }
  const message = questionMessage(turn, question);
  questionMessages.set(key, {
    sessionId: turn.sessionId,
    id: turn.id,
    text: question.text,
    message,
  });
  return message;
}

type PartialAnswerCacheEntry = {
  readonly sessionId: string;
  readonly id: string;
  readonly text: string;
  readonly message: StoredMessage;
};

const partialAnswers = new WeakMap<QuestionKey, PartialAnswerCacheEntry>();

function cachedPartialAnswer(
  key: QuestionKey,
  turn: Pick<Turn, 'id' | 'sessionId'>,
  text: string
): StoredMessage {
  const cached = partialAnswers.get(key);
  if (cached?.sessionId === turn.sessionId && cached.id === turn.id && cached.text === text) {
    return cached.message;
  }
  const message = partialAnswerMessage(turn.id, turn.sessionId, text);
  partialAnswers.set(key, { sessionId: turn.sessionId, id: turn.id, text, message });
  return message;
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

export type ChatTranscriptInput = {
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

type LiveAnswerCacheEntry = {
  readonly sessionId: string;
  readonly message: StoredMessage;
};

const liveAnswerMessages = new WeakMap<readonly Part[], LiveAnswerCacheEntry>();

/**
 * The live answer bubble, or null while it has only folded reasoning (which is
 * drawn once the answer also carries visible text or a tool). Keeping it
 * separate lets the settled transcript stay untouched while tokens arrive.
 */
export function liveAnswerMessage(
  sessionId: string,
  answering: readonly Part[]
): StoredMessage | null {
  if (!answering.some(part => part.type !== 'reasoning')) {
    return null;
  }
  const cached = liveAnswerMessages.get(answering);
  if (cached?.sessionId === sessionId) {
    return cached.message;
  }
  const message: StoredMessage = {
    info: infoFor({
      id: `${sessionId}:answering`,
      sessionId,
      role: 'assistant',
      parts: [],
    }),
    parts: [...answering],
  };
  liveAnswerMessages.set(answering, { sessionId, message });
  return message;
}

/**
 * The settled transcript cached for one turns array and its pending-question
 * inputs, so appending turns or streaming answer parts reuses the settled rows
 * instead of rebuilding every bubble.
 */
type SettledPrefix = {
  readonly sessionId: string;
  readonly asked: string | null;
  readonly askedImages: readonly LocalImage[];
  readonly askedFrom: string | null;
  readonly askedAnswer: string | null;
  readonly displaced: readonly Displaced[];
  readonly prefix: readonly StoredMessage[];
  readonly heldKept: ReadonlySet<string>;
};

const NO_DISPLACED: readonly Displaced[] = [];
const settledPrefixes = new WeakMap<readonly Turn[], SettledPrefix>();

function sameInputList<T>(a: readonly T[], b: readonly T[]): boolean {
  if (a === b) {
    return true;
  }
  return a.length === 0 && b.length === 0;
}

function settledPrefixFor(input: ChatTranscriptInput): SettledPrefix {
  const displaced = input.displaced ?? NO_DISPLACED;
  const askedFrom = input.askedFrom ?? null;
  const askedAnswer = input.askedAnswer ?? null;
  const cached = settledPrefixes.get(input.turns);
  if (
    cached !== undefined &&
    cached.sessionId === input.sessionId &&
    cached.asked === input.asked &&
    sameInputList(cached.askedImages, input.askedImages) &&
    cached.askedFrom === askedFrom &&
    cached.askedAnswer === askedAnswer &&
    sameInputList(cached.displaced, displaced)
  ) {
    return cached;
  }
  const keptAfter = new Map<number, Displaced[]>();
  for (const question of displaced) {
    const at = Math.min(question.afterTurns, input.turns.length);
    const held = keptAfter.get(at);
    if (held === undefined) {
      keptAfter.set(at, [question]);
    } else {
      held.push(question);
    }
  }
  const prefix: StoredMessage[] = [];
  const heldKept = new Set<string>();
  const drawKept = (after: number) => {
    for (const question of keptAfter.get(after) ?? []) {
      heldKept.add(question.id);
      const id = displacedMessageId(input.sessionId, question.id);
      prefix.push(cachedQuestionMessage(question, { id, sessionId: input.sessionId }, question));
      /* The slot asking it again is its latest attempt, so that attempt's words
         stand under it rather than the ones an earlier Stop left. */
      const answer =
        question.id === input.askedFrom ? (input.askedAnswer ?? null) : (question.answer ?? null);
      if (answer !== null) {
        prefix.push(cachedPartialAnswer(question, { id, sessionId: input.sessionId }, answer));
      }
    }
  };
  const turns = cachedTurns(input.turns);
  for (const [index, message] of turns.messages.entries()) {
    drawKept(index);
    if (message !== null) {
      prefix.push(message);
    }
  }
  drawKept(turns.messages.length);
  /* The slot's question is drawn on its own only when the transcript does not
     already hold it. A retry of a kept question names it, and that bubble — at
     the place it was said — is the attempt on screen. */
  if (input.asked !== null && !(input.askedFrom != null && heldKept.has(input.askedFrom))) {
    const id = askedMessageId(input.sessionId);
    const asked = { text: input.asked, images: input.askedImages };
    prefix.push(
      cachedQuestionMessage(input.askedImages, { id, sessionId: input.sessionId }, asked)
    );
    if (input.askedAnswer != null) {
      prefix.push(
        cachedPartialAnswer(
          input.askedImages,
          { id, sessionId: input.sessionId },
          input.askedAnswer
        )
      );
    }
  }
  const settled: SettledPrefix = {
    sessionId: input.sessionId,
    asked: input.asked,
    askedImages: input.askedImages,
    askedFrom,
    askedAnswer,
    displaced,
    prefix,
    heldKept,
  };
  settledPrefixes.set(input.turns, settled);
  return settled;
}

/**
 * The settled transcript in the pieces a screen needs to insert the live
 * answer without rebuilding the settled rows: everything before the live
 * answer, the live answer itself, and the questions queued after it.
 */
export type ChatTranscript = {
  readonly base: StoredMessage[];
  readonly answering: StoredMessage | null;
  readonly waiting: StoredMessage[];
};

export function asTranscript(input: ChatTranscriptInput): ChatTranscript {
  const settled = settledPrefixFor(input);
  const waiting: StoredMessage[] = [];
  for (const [index, question] of input.waiting.entries()) {
    /* A question waiting to be asked again is already in the transcript: a
       second bubble under it would say the same thing twice. */
    const alreadyDrawn = question.from != null && settled.heldKept.has(question.from);
    if (!alreadyDrawn) {
      const id = `${input.sessionId}:waiting:${index}`;
      waiting.push(cachedQuestionMessage(question, { id, sessionId: input.sessionId }, question));
    }
  }
  return {
    base: [...settled.prefix],
    answering: liveAnswerMessage(input.sessionId, input.answering),
    waiting,
  };
}

/**
 * The whole transcript, plus what is not in the store yet: the question being
 * answered right now, the answer as it arrives, and anything typed while that
 * was happening.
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
export function asMessages(input: ChatTranscriptInput): StoredMessage[] {
  const { base, answering, waiting } = asTranscript(input);
  return answering === null ? [...base, ...waiting] : [...base, answering, ...waiting];
}
