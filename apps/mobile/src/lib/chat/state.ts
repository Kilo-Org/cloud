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

const watchers = new Map<string, Set<() => void>>();

/**
 * Which watched ids currently resolve to each session, so a change notifies
 * only the watchers of that session rather than scanning every watcher. Moves
 * are rare, so the index is rebuilt on a move and read on every change.
 */
const watchersByTarget = new Map<string, Set<string>>();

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

function indexWatcher(sessionId: string): void {
  const target = resolveSessionId(sessionId);
  const watched = watchersByTarget.get(target) ?? new Set<string>();
  watched.add(sessionId);
  watchersByTarget.set(target, watched);
}

function unindexWatcher(sessionId: string): void {
  const target = resolveSessionId(sessionId);
  const watched = watchersByTarget.get(target);
  if (watched === undefined) {
    return;
  }
  watched.delete(sessionId);
  if (watched.size === 0) {
    watchersByTarget.delete(target);
  }
}

function reindexWatchers(): void {
  watchersByTarget.clear();
  for (const sessionId of watchers.keys()) {
    indexWatcher(sessionId);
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
 * Who draws one chat's header, rather than the list of them.
 *
 * A summary watcher follows only the chat it named, including through moves,
 * so another chat's streamed deltas or working transitions never make it read
 * its row again.
 */
const summaryWatchers = new Map<string, Set<() => void>>();

const pendingSummaryWatchers = new Set<() => void>();

let summaryNotificationScheduled = false;

function scheduleSummaryNotification(sessionId: string): void {
  const target = resolveSessionId(sessionId);
  for (const [watchedId, watchersOfId] of summaryWatchers) {
    if (resolveSessionId(watchedId) === target) {
      for (const watcher of watchersOfId) {
        pendingSummaryWatchers.add(watcher);
      }
    }
  }
  if (summaryNotificationScheduled) {
    return;
  }
  summaryNotificationScheduled = true;
  queueMicrotask(() => {
    summaryNotificationScheduled = false;
    const pending = [...pendingSummaryWatchers];
    pendingSummaryWatchers.clear();
    const live = new Set<() => void>();
    for (const watchersOfId of summaryWatchers.values()) {
      for (const watcher of watchersOfId) {
        live.add(watcher);
      }
    }
    for (const watcher of pending) {
      if (live.has(watcher)) {
        watcher();
      }
    }
  });
}

/** Tells one chat's summary to read again after its row or title changed. */
export function notifyChatSummaryChanged(sessionId: string): void {
  scheduleSummaryNotification(sessionId);
}

export function watchChatSummary(sessionId: string, watcher: () => void): () => void {
  const held = summaryWatchers.get(sessionId) ?? new Set<() => void>();
  held.add(watcher);
  summaryWatchers.set(sessionId, held);
  return () => {
    held.delete(watcher);
    if (held.size === 0) {
      summaryWatchers.delete(sessionId);
    }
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

function publish(sessionId: string): void {
  const target = resolveSessionId(sessionId);
  const watched = watchersByTarget.get(target);
  if (watched === undefined) {
    return;
  }
  /* A watcher stays registered under the id it first watched, so the index
     has to follow any chain of moves onto the chat the id resolves to now.
     Snapshot the ids and skip a watcher removed by an earlier subscriber in
     this pass, so reentrant unsubscribes cannot receive stale notifications. */
  // oxlint-disable-next-line unicorn/no-useless-spread -- snapshot so reentrant watcher edits are safe
  for (const watchedId of [...watched]) {
    const group = watchers.get(watchedId);
    if (group !== undefined) {
      // oxlint-disable-next-line unicorn/no-useless-spread -- snapshot so reentrant unsubscribes are safe
      for (const watcher of [...group]) {
        if (group.has(watcher)) {
          watcher();
        }
      }
    }
  }
}

/** A streamed answer waiting for its frame, and how to cancel that frame. */
type PendingAnswer = {
  answering: readonly Part[];
  cancel: () => void;
};

const pendingAnswers = new Map<string, PendingAnswer>();

/** Schedules one cancellable frame callback, with a timer fallback outside the app. */
function scheduleFrame(frame: () => void): () => void {
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- environment probe: node tests have no requestAnimationFrame
  if (typeof globalThis.requestAnimationFrame === 'function') {
    const id = globalThis.requestAnimationFrame(() => {
      frame();
    });
    return () => {
      // oxlint-disable-next-line anti-slop/no-runtime-typeof -- environment probe: the native pair is installed together
      if (typeof globalThis.cancelAnimationFrame === 'function') {
        globalThis.cancelAnimationFrame(id);
      }
    };
  }
  const id = setTimeout(frame, 16);
  return () => {
    clearTimeout(id);
  };
}

/** Cancels a pending streamed answer and gives its parts back, if it had any. */
function retirePendingAnswer(target: string): readonly Part[] | undefined {
  const pending = pendingAnswers.get(target);
  if (pending === undefined) {
    return undefined;
  }
  pendingAnswers.delete(target);
  pending.cancel();
  return pending.answering;
}

/**
 * Materializes a pending streamed answer for a synchronous read without
 * cancelling its frame, so watchers still receive the notification.
 */
function materializePendingAnswer(target: string): void {
  const pending = pendingAnswers.get(target);
  if (pending === undefined) {
    return;
  }
  const held = states.get(target);
  if (held === undefined || held.answering === pending.answering) {
    return;
  }
  states.set(target, { ...held, answering: pending.answering });
}

/** The held state for a target, creating the opening state when none exists. */
function stateFor(target: string): ChatState {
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

/**
 * Publishes streamed answer text and reasoning at most once per animation
 * frame. The latest parts are kept synchronously for readers; a later ordinary
 * change publishes them immediately instead of waiting for the cancelled frame.
 */
export function changeAnswer(sessionId: string, answering: readonly Part[]): void {
  const target = resolveSessionId(sessionId);
  const held = pendingAnswers.get(target);
  if (held !== undefined) {
    held.answering = answering;
    return;
  }
  stateFor(target);
  const pending: PendingAnswer = { answering, cancel: () => undefined };
  pendingAnswers.set(target, pending);
  pending.cancel = scheduleFrame(() => {
    /* A frame left over from before a move, forget or reopen must not touch
       whichever chat now lives under this id. */
    if (pendingAnswers.get(target) !== pending) {
      return;
    }
    pendingAnswers.delete(target);
    const current = states.get(target);
    if (current === undefined) {
      return;
    }
    if (current.answering !== pending.answering) {
      states.set(target, { ...current, answering: pending.answering });
    }
    publish(target);
  });
}

/** Changes what a chat looks like, and tells whoever is watching. */
export function change(sessionId: string, into: Partial<ChatState>): void {
  const target = resolveSessionId(sessionId);
  const pending = retirePendingAnswer(target);
  const previous = stateFor(target);
  const base = pending === undefined ? previous : { ...previous, answering: pending };
  const next = { ...base, ...into };
  states.set(target, next);
  publish(target);
  // Only when a chat starts or stops working: every word of an answer is a
  // change too, and a list that read the database once per word would read it
  // hundreds of times for one answer. Opening a chat settles to idle without
  // changing anything the list shows, so that transition is left alone too.
  const startedOrStoppedWorking =
    previous.status !== next.status && (previous.status === 'working' || next.status === 'working');
  if (startedOrStoppedWorking) {
    scheduleListNotification();
    scheduleSummaryNotification(target);
  }
}

/**
 * Points a chat that moved at the one it became, and drops the state it left.
 *
 * A move renames and reorders the list row even when the chat stays idle, so
 * the list is told here rather than waiting for a working transition.
 */
export function moveState(from: string, to: string): void {
  retirePendingAnswer(from);
  movedTo.set(from, to);
  states.delete(from);
  // Rebuild before publishing: the index is what tells publish which watched
  // ids now follow the moved chat.
  reindexWatchers();
  publish(from);
  scheduleListNotification();
  scheduleSummaryNotification(to);
}

/** The state a screen draws, whether or not the chat has opened yet. */
export function snapshotOf(sessionId: string): ChatState {
  const target = resolveSessionId(sessionId);
  materializePendingAnswer(target);
  return stateFor(target);
}

export function watch(sessionId: string, watcher: () => void): () => void {
  let held = watchers.get(sessionId);
  if (held === undefined) {
    held = new Set<() => void>();
    watchers.set(sessionId, held);
    indexWatcher(sessionId);
  }
  held.add(watcher);
  return () => {
    if (!held.delete(watcher)) {
      return;
    }
    /* A chat that nothing watches any more holds nothing here. Without this the
       map keeps one empty set for every session a screen ever visited, and a
       second cleanup must not remove a set registered after this one went. */
    if (held.size === 0 && watchers.get(sessionId) === held) {
      watchers.delete(sessionId);
      unindexWatcher(sessionId);
    }
  };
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
    movedTo.delete(from);
  }
  retirePendingAnswer(sessionId);
  states.delete(sessionId);
  if (stale.length > 0) {
    reindexWatchers();
  }
}
