/* eslint-disable max-lines -- the chat state store keeps its authoritative snapshots, sync/coalesced watcher channels, move index, and list notification together. */
import { type Part } from '@kilocode/cloud-agent-sdk';
import { type Effort, type Turn } from '@kilocode/harness-sdk';

import { type LocalImage } from '@/lib/agent-attachments/local-image';

import { type ChatFlag } from './chat-flag';
import { type ChatRecord, NO_RECORD } from './store';

/** Something a person asked: the words and the images that go with them. */
export type Question = {
  readonly text: string;
  readonly images: readonly LocalImage[];
  /**
   * The kept question this asks again, when it is a retry of one: its record is
   * the one the ask drops once the slot holds the question, so two attempts that
   * say the same words never take each other's place.
   */
  readonly from?: string | null;
};

/** Where a question goes: the model, and the effort it is asked with. Null is the model's default. */
export type ChatTarget = { readonly model: string; readonly effort: Effort | null };

/**
 * The composer's pending target for the next question: the resolved model and
 * effort, and the exact variant the person picked. Null names no picked
 * variant, so the variant is derived from the effort until a pick names one.
 */
export type ChatSelection = ChatTarget & { readonly variant: string | null };

/**
 * A question that was asked and never answered, and one asked later took its
 * place in the one slot a chat keeps.
 *
 * It stays in the transcript where it was said rather than going with the slot:
 * the words may be all that is left of what the person pasted, so they keep
 * their bubble, their Retry and their Copy to composer.
 */
export type Displaced = Question &
  ChatTarget & {
    /** Names its bubble, so its Retry finds it after another failure moved the list. */
    readonly id: string;
    /**
     * How many stored turns came before it. The store appends a turn per
     * answered question, so this places the bubble among the turns that were
     * said after it and keeps the conversation in the order it happened.
     */
    readonly afterTurns: number;
    /** Why it has no answer: the answer failed, or the person stopped it. */
    readonly outcome: 'failed' | 'stopped';
    /**
     * The fixed copy key the slot's failure had when this question left it, so
     * the bubble states the same cause where it was said: a send the account's
     * balance refused keeps its statement and Add credits, and no Retry that
     * would meet the same balance. A question kept before this was recorded, or
     * one the person stopped, says nothing about a cause.
     */
    readonly failureKey?: string | null;
    /**
     * The words the answer had reached when it was stopped or failed. Absent
     * when it ended before any words arrived.
     */
    readonly answer?: string;
  };

/** What a chat screen draws. */
export type ChatState = {
  readonly sessionId: string;
  readonly model: string;
  /** The effort the session asks with. Null asks with the model's own default. */
  readonly effort: Effort | null;
  /**
   * The composer's pending target for the next question, when it differs from
   * the session's own model and effort. Kept here so a screen can subscribe to
   * it, and cleared whenever a move changes the session it was chosen for.
   */
  readonly selection: ChatSelection | null;
  /** Every turn the store holds, oldest first. */
  readonly turns: readonly Turn[];
  /** The answer arriving right now, empty when none is. */
  readonly answering: readonly Part[];
  readonly status: 'opening' | 'idle' | 'working';
  /**
   * A question with no answer: still being asked, or asked and nothing came
   * back. `status` tells the two apart, and an idle chat holding one is what
   * puts a Retry under the last thing the person said.
   */
  readonly asked: string | null;
  /** The images that question carries. Empty when it carries none. */
  readonly askedImages: readonly LocalImage[];
  /**
   * The kept question the slot is asking again, when it is a retry of one.
   *
   * That question is already in the transcript, so the slot does not draw a
   * second bubble for it: the bubble where it was said is the current attempt,
   * and everything said after it stays after it.
   */
  readonly askedFrom: string | null;
  /**
   * The words the answer to that question had reached when the person stopped
   * it or it failed. They stay on screen, with how it ended under them, instead
   * of going with the answer. Null while the question is being asked, and when
   * it ended before any words arrived.
   */
  readonly askedAnswer: string | null;
  /**
   * The questions asked before that one and never answered, oldest first. A
   * later send takes the one slot, and what it took the place of is kept here.
   */
  readonly displaced: readonly Displaced[];
  /** The target that question was asked of, even if moving onto it failed. */
  readonly askedModel: string | null;
  /** The effort that question was asked with. */
  readonly askedEffort: Effort | null;
  /**
   * Questions typed while an answer was arriving, in the order they will be
   * asked. The composer stays open while the model works, so a person can ask
   * twice; a session answers one question at a time, so the second waits here
   * rather than racing the first.
   */
  readonly waiting: readonly Question[];
  /** Why the last question ended with no answer, for the log rather than the screen. */
  readonly failed: string | null;
  /** A fixed localization key safe to display, never a provider's raw error. */
  readonly failureKey: string | null;
  /**
   * What the chat used, how full the last call was, and when it started and
   * last moved. Changed when a call ends, not on every word of an answer.
   */
  readonly record: ChatRecord;
  /**
   * The web-search switch, with the choice on disk and how far this session is
   * from it. The two flags live here rather than in a store of their own, so a
   * tap, its write and the move it causes are one operation of the chat, and a
   * chat that moves carries them with it.
   */
  readonly webSearch: ChatFlag;
  /** The Kilo MCP switch, the same way. */
  readonly kiloTools: ChatFlag;
};

/**
 * What every chat looks like, open or not.
 *
 * It is kept apart from the sessions the registry holds, so a screen can
 * subscribe to a chat before it has opened and read the same object every time
 * it asks: a snapshot built fresh on each read would tell React the screen had
 * changed, forever.
 */
const states = new Map<string, ChatState>();

type WatcherChannel = {
  readonly watchers: Map<string, Set<() => void>>;
  readonly byTarget: Map<string, Set<string>>;
};

function createWatcherChannel(): WatcherChannel {
  return { watchers: new Map(), byTarget: new Map() };
}

/** Every synchronous subscriber, including non-UI readers. */
const syncWatchers: WatcherChannel = { watchers: new Map(), byTarget: new Map() };

/** Subscribers to everything except answer-only deltas (the settled screen). */
const settledWatchers = createWatcherChannel();

/** Subscribers to the live answer, coalesced to at most one frame. */
const answerWatchers = createWatcherChannel();

const watcherChannels = [syncWatchers, settledWatchers, answerWatchers];

const pendingAnswerFrames = new Map<string, () => void>();
/**
 * Where a chat that moved points, so a screen watching the one it left follows
 * to the one it became.
 *
 * Kept apart from the states, and carrying no copy of the conversation: a
 * screen reading the id it left has to see the moved chat's turns, not an
 * empty transcript, without a second copy of them being held per model switch.
 */
const movedTo = new Map<string, string>();

/**
 * Follows a chain of moves to the chat a screen should read now.
 *
 * Exported for the registry's own queue, which orders operations by the chat
 * that carried on rather than by the id the caller still holds.
 */
export function resolveSessionId(sessionId: string): string {
  let current = sessionId;
  let next = movedTo.get(current);
  if (next === undefined) {
    return current;
  }
  // Only a moved id pays for cycle detection: nearly every call reads a chat
  // that never moved, and answer deltas make those calls frequent.
  const seen = new Set<string>([current]);
  current = next;
  while (!seen.has(current)) {
    seen.add(current);
    next = movedTo.get(current);
    if (next === undefined) {
      return current;
    }
    current = next;
  }
  // A cycle cannot happen — a chat only ever moves onto a new session — but a
  // malformed one must not spin, so the id it came back to is the answer.
  return current;
}

/**
 * Each channel indexes watched ids by the session they resolve to, so a change
 * notifies only that session's subscribers rather than scanning every watcher.
 * Moves are rare, so each index is rebuilt on a move and read on every change.
 */
function indexWatcherIn(channel: WatcherChannel, sessionId: string, target: string): void {
  const watched = channel.byTarget.get(target) ?? new Set<string>();
  watched.add(sessionId);
  channel.byTarget.set(target, watched);
}

function unindexWatcherIn(channel: WatcherChannel, sessionId: string): void {
  const target = resolveSessionId(sessionId);
  const watched = channel.byTarget.get(target);
  if (watched === undefined) {
    return;
  }
  watched.delete(sessionId);
  if (watched.size === 0) {
    channel.byTarget.delete(target);
  }
}

function indexWatcher(sessionId: string): void {
  const target = resolveSessionId(sessionId);
  for (const channel of watcherChannels) {
    indexWatcherIn(channel, sessionId, target);
  }
}

function reindexWatchers(): void {
  for (const channel of watcherChannels) {
    channel.byTarget.clear();
    for (const sessionId of channel.watchers.keys()) {
      indexWatcherIn(channel, sessionId, resolveSessionId(sessionId));
    }
  }
}

/**
 * Whoever draws the list of chats, rather than one of them.
 *
 * A chat writes its turns when the answer ends, and the title of a row is the
 * first thing said in it — so a list drawn before that is a list with a row it
 * cannot name yet. The screen showing the list is not the screen the answer
 * arrived on, and may not even be mounted, so the registry says when a chat
 * changed and the list reads the database again.
 */
const listWatchers = new Set<() => void>();

let listNotificationScheduled = false;

function scheduleListNotification(): void {
  if (listNotificationScheduled) {
    return;
  }
  listNotificationScheduled = true;
  queueMicrotask(() => {
    listNotificationScheduled = false;
    for (const watcher of listWatchers) {
      watcher();
    }
  });
}

/**
 * Tells the list of chats to read the database again, for a change that is not
 * a working transition: a chat started, moved, or named for the first time.
 */
export function notifyChatsChanged(): void {
  scheduleListNotification();
}

export function watchChats(watcher: () => void): () => void {
  listWatchers.add(watcher);
  return () => {
    listWatchers.delete(watcher);
  };
}

/**
 * The copy a chat shows when it is not one this place may read: the app's own
 * key for something that is no longer here.
 *
 * The screen withholds the Retry for it, because entering the chat again cannot
 * change the answer.
 */
export const CHAT_UNAVAILABLE_KEY = 'queryError.notFoundDescription';

/**
 * A chat with nothing in it, which is what every chat starts as.
 *
 * The pending composer selection is left out on purpose: reopening a chat
 * merges this into the state it already holds, and a pick made while the chat
 * was still opening must survive the open.
 */
export const NOTHING = {
  turns: [] as readonly Turn[],
  answering: [] as readonly Part[],
  asked: null,
  askedImages: [] as readonly LocalImage[],
  askedFrom: null,
  askedAnswer: null,
  displaced: [] as readonly Displaced[],
  askedModel: null,
  askedEffort: null,
  waiting: [] as readonly Question[],
  failed: null,
  failureKey: null,
  record: NO_RECORD,
  webSearch: { kind: 'reading' },
  kiloTools: { kind: 'reading' },
} satisfies Omit<ChatState, 'sessionId' | 'model' | 'effort' | 'selection' | 'status'>;

function notifyChannel(channel: WatcherChannel, sessionId: string): void {
  const target = resolveSessionId(sessionId);
  const watched = channel.byTarget.get(target);
  if (watched === undefined) {
    return;
  }
  /* A watcher stays registered under the id it first watched, so the index
     has to follow any chain of moves onto the chat the id resolves to now. */
  for (const watchedId of watched) {
    for (const watcher of channel.watchers.get(watchedId) ?? []) {
      watcher();
    }
  }
}

function cancelPendingAnswerFrame(target: string): void {
  const cancel = pendingAnswerFrames.get(target);
  if (cancel === undefined) {
    return;
  }
  pendingAnswerFrames.delete(target);
  cancel();
}

function schedulePendingAnswerFrame(target: string): void {
  if (pendingAnswerFrames.has(target)) {
    return;
  }
  if ((answerWatchers.byTarget.get(target)?.size ?? 0) === 0) {
    return;
  }
  const run = () => {
    pendingAnswerFrames.delete(target);
    notifyChannel(answerWatchers, target);
  };
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- environment probe: node tests have no requestAnimationFrame
  if (typeof requestAnimationFrame === 'function') {
    const frame = requestAnimationFrame(run);
    pendingAnswerFrames.set(target, () => {
      cancelAnimationFrame(frame);
    });
  } else {
    const timer = setTimeout(run, 0);
    pendingAnswerFrames.set(target, () => {
      clearTimeout(timer);
    });
  }
}

function publish(sessionId: string, answerOnly: boolean): void {
  const target = resolveSessionId(sessionId);
  notifyChannel(syncWatchers, target);
  if (!answerOnly) {
    notifyChannel(settledWatchers, target);
  }
  if (answerOnly) {
    schedulePendingAnswerFrame(target);
  } else {
    cancelPendingAnswerFrame(target);
    notifyChannel(answerWatchers, target);
  }
}

function sameStreamingTail(previous: Part, next: Part): boolean {
  if (
    previous.id !== next.id ||
    previous.sessionID !== next.sessionID ||
    previous.messageID !== next.messageID ||
    previous.type !== next.type
  ) {
    return false;
  }
  if (previous.type === 'text' && next.type === 'text') {
    return next.text.startsWith(previous.text);
  }
  if (previous.type === 'reasoning' && next.type === 'reasoning') {
    // A delta spreads the previous reasoning part and keeps its start time;
    // closing the reasoning at done replaces the time object and is structural.
    return next.text.startsWith(previous.text) && previous.time === next.time;
  }
  return false;
}

/**
 * Whether an answering update is a streaming delta: a text or reasoning tail
 * grew (or the first text/reasoning part arrived), with every earlier part
 * untouched. Tool calls, tool results, closing timestamps and replaced parts
 * are structural and notify immediately.
 */
function isAnsweringDelta(previous: readonly Part[], next: readonly Part[]): boolean {
  if (previous === next) {
    return true;
  }
  if (next.length === previous.length) {
    if (next.length === 0) {
      return true;
    }
    for (let index = 0; index < next.length - 1; index += 1) {
      if (previous[index] !== next[index]) {
        return false;
      }
    }
    const previousTail = previous.at(-1);
    const nextTail = next.at(-1);
    return (
      previousTail !== undefined &&
      nextTail !== undefined &&
      sameStreamingTail(previousTail, nextTail)
    );
  }
  if (next.length === previous.length + 1) {
    for (let index = 0; index < previous.length; index += 1) {
      if (previous[index] !== next[index]) {
        return false;
      }
    }
    const added = next[previous.length];
    return added?.type === 'text' || added?.type === 'reasoning';
  }
  return false;
}

/** Changes what a chat looks like, and tells whoever is watching. */
export function change(sessionId: string, into: Partial<ChatState>): void {
  const target = resolveSessionId(sessionId);
  const previous = snapshotOf(target);
  const next = { ...previous, ...into };
  const keys = Object.keys(into);
  const answerOnly =
    keys.length === 1 &&
    keys[0] === 'answering' &&
    isAnsweringDelta(previous.answering, next.answering);
  states.set(target, next);
  publish(target, answerOnly);
  // Only when a chat starts or stops working: every word of an answer is a
  // change too, and a list that read the database once per word would read it
  // hundreds of times for one answer. Opening a chat settles to idle without
  // changing anything the list shows, so that transition is left alone too.
  const startedOrStoppedWorking =
    previous.status !== next.status && (previous.status === 'working' || next.status === 'working');
  if (startedOrStoppedWorking) {
    scheduleListNotification();
  }
}

/**
 * Points a chat that moved at the one it became, and drops the state it left.
 *
 * A move renames and reorders the list row even when the chat stays idle, so
 * the list is told here rather than waiting for a working transition.
 */
export function moveState(from: string, to: string): void {
  cancelPendingAnswerFrame(from);
  cancelPendingAnswerFrame(to);
  movedTo.set(from, to);
  states.delete(from);
  // Rebuild before publishing: the index is what tells publish which watched
  // ids now follow the moved chat.
  reindexWatchers();
  publish(from, false);
  scheduleListNotification();
}

/** The state a screen draws, whether or not the chat has opened yet. */
export function snapshotOf(sessionId: string): ChatState {
  const target = resolveSessionId(sessionId);
  const held = states.get(target);
  if (held !== undefined) {
    return held;
  }
  const fresh: ChatState = {
    sessionId: target,
    model: '',
    effort: null,
    selection: null,
    status: 'opening',
    ...NOTHING,
  };
  states.set(target, fresh);
  return fresh;
}

function subscribe(channel: WatcherChannel, sessionId: string, watcher: () => void): () => void {
  let held = channel.watchers.get(sessionId);
  if (held === undefined) {
    held = new Set<() => void>();
    channel.watchers.set(sessionId, held);
    indexWatcher(sessionId);
  }
  held.add(watcher);
  return () => {
    held.delete(watcher);
    /* A chat that nothing watches any more holds nothing here. Without this the
       map keeps one empty set for every session a screen ever visited. */
    if (held.size === 0) {
      channel.watchers.delete(sessionId);
      unindexWatcherIn(channel, sessionId);
      if (
        channel === answerWatchers &&
        (answerWatchers.byTarget.get(resolveSessionId(sessionId))?.size ?? 0) === 0
      ) {
        cancelPendingAnswerFrame(resolveSessionId(sessionId));
      }
    }
  };
}

/** Subscribes to every change, synchronously. Existing non-UI readers use this. */
export function watch(sessionId: string, watcher: () => void): () => void {
  return subscribe(syncWatchers, sessionId, watcher);
}

/**
 * Subscribes to every change except answer-only deltas. A screen drawing the
 * settled transcript uses this so streaming tokens never re-render it.
 */
export function watchSettled(sessionId: string, watcher: () => void): () => void {
  return subscribe(settledWatchers, sessionId, watcher);
}

/**
 * Subscribes to the live answer. Streaming deltas coalesce to at most one
 * notification per animation frame; structural and terminal changes notify
 * immediately, and a pending frame is cancelled or superseded on move/unmount.
 */
export function watchAnswer(sessionId: string, watcher: () => void): () => void {
  return subscribe(answerWatchers, sessionId, watcher);
}

/** Forgets a chat, which is what closing or deleting one does. */
export function forgetState(sessionId: string): void {
  /* A chat nothing points at any more needs no pointer to it: left behind, it
     would resolve a stale id onto a chat that no longer exists. The pointers
     are read before any is removed, so a chain resolves as it was. */
  const stale: string[] = [];
  for (const from of movedTo.keys()) {
    if (resolveSessionId(from) === sessionId) {
      stale.push(from);
    }
  }
  for (const from of stale) {
    cancelPendingAnswerFrame(from);
    movedTo.delete(from);
  }
  cancelPendingAnswerFrame(sessionId);
  states.delete(sessionId);
  if (stale.length > 0) {
    reindexWatchers();
  }
}
