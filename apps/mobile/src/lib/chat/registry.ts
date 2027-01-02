/* eslint-disable max-lines -- the registry owns the live chats: opening one, answering in it, moving it onto another model or tool set, and releasing it all share one map of running sessions, so the operations stay together. */
import { Cause, Effect, Exit, Fiber, ManagedRuntime, Option, Scope, Stream } from 'effect';
import {
  type CloneOptions,
  cloneSession,
  continueSession,
  type Effort,
  type ModelEvent,
  type ModelUsage,
  openSession,
  type PartDraft,
  type SessionHandle,
  ToolMissingError,
  type Turn,
} from '@kilocode/harness-sdk';
import { promptedOf } from '@kilocode/harness-sdk/core';
import { type Part } from '@kilocode/cloud-agent-sdk';
import { type SQLiteDatabase } from 'expo-sqlite';

import { KILO_MCP_URL } from '@/lib/config';
import { encryptedDatabase } from '@/lib/persist/encrypted-kv';
import {
  change,
  CHAT_UNAVAILABLE_KEY,
  type ChatTarget,
  type Displaced,
  forgetState,
  moveState,
  NOTHING,
  notifyChatsChanged,
  type Question,
  resolveSessionId,
  snapshotOf,
} from './state';
import {
  type ChatFlag,
  type ChatFlagApplication,
  chatFlagBehind,
  chatFlagMoving,
  type ChatFlagName,
  chatFlagValueOf,
  flagApplication,
  flagPersisted,
  flagPicked,
  flagRefused,
} from './chat-flag';
import { type ChatToolGate, chatToolGate } from './chat-tool-gate';
import { chatLayers, type ChatOrg, organizationIdOf } from './layers';
import { answerParts } from './answer-parts';
import { countSessionUsage } from './chat-usage';
import {
  ensureKiloMcp,
  forgetMcpEnabled,
  kiloMcpToolNames,
  mcpChoiceFor,
  mcpEnabledFor,
  moveMcpEnabled,
  setMcpEnabled as persistMcpEnabled,
  watchKiloMcp,
} from './kilo-mcp';
import { releaseNativeModelRound } from './native-round-slot';
import { ensureRemoteMcp, remoteServerToolNames, subscribeRemoteMcp } from './remote-mcp';
import { type ChatPlace } from './scope';
import { isSettingsToolsEnabled } from './settings-tools-switch';
import {
  type QuestionSearchBudget,
  questionSearchBudget,
  questionSearches,
} from './web-search-budget';
import {
  type Asked,
  askedIn,
  firstQuestionIn,
  forgetAsked,
  forgetQuestions,
  keptIn,
  migrateAsked,
  moveQuestions,
  newKeptId,
  recordAskedAnswer,
  recordAskedFailure,
  rememberAsked,
  rememberFirstQuestion,
  replaceKept,
} from './pending';
import { chatToolNames, chatToolNamesStarting } from './tools';
import {
  forgetWebSearchEnabled,
  moveWebSearchEnabled,
  setWebSearchEnabled as persistWebSearchEnabled,
  webSearchChoiceFor,
  webSearchDefault,
} from './web-search-setting';
import { waitForChatBackends } from './backend-store';
import { targetSupportsTools } from './backend-capabilities';
import { backendFailureKey } from './backend-target';
import {
  deleteChat,
  effortOfSession,
  forgetSession,
  modelOfSession,
  moveChat,
  recordOfChat,
  recordUsage,
  rememberChat,
  scopeOfChat,
  toolsOfSession,
  touchChat,
} from './store';

/**
 * The chats that are running, for as long as they run.
 *
 * A chat is not tied to the screen showing it: a person asks something, leaves
 * for another tab, and comes back to the answer. So the live sessions live here,
 * in the module, and a screen subscribes to one rather than owning it.
 *
 * Everything a screen draws is in `ChatState`, and every change to one is
 * published to whoever is watching. Nothing here draws anything and nothing
 * here reads React.
 */

const openRuntime = (database: SQLiteDatabase, org: ChatOrg) =>
  ManagedRuntime.make(chatLayers(database, org));

type ChatRuntime = ReturnType<typeof openRuntime>;

/** Every plugin the runtime holds, which is what a session may still ask for. */
type ChatContext = ManagedRuntime.ManagedRuntime.Services<ChatRuntime>;

/**
 * A question typed while an answer was arriving, and the model and effort it
 * was meant for. They are carried because a person can change them between the
 * two, and the question was asked of the ones that were on screen.
 */
type Waiting = Question & ChatTarget;

/**
 * What the screen draws of the line: the questions, without the models they go
 * to. A question asked again keeps the record it came from, so its bubble stays
 * the one already in the transcript rather than a second copy at the bottom.
 */
const questionsIn = (waiting: readonly Waiting[]): readonly Question[] =>
  waiting.map(one => ({
    text: one.text,
    images: one.images,
    ...(one.from == null ? {} : { from: one.from }),
  }));

/**
 * A tool-set change waiting for the chat to be free.
 *
 * `seq` identifies one change. A move copies the chat into a new object, so the
 * acknowledgement must find the installed chat and must not clear a newer
 * change raised while the move ran. The intent is left in place until the move
 * that consumes it succeeds, so a failed move keeps it for the retry.
 */
type ToolSetIntent = { readonly kind: 'none' } | { readonly kind: 'pending'; readonly seq: number };

let toolSetSeq = 0;

const pendingToolsChange = (): ToolSetIntent => {
  toolSetSeq += 1;
  return { kind: 'pending', seq: toolSetSeq };
};

/** A fragment waiting to be reduced into the answer's parts. */
type PendingFragment = {
  readonly kind: 'delta' | 'reasoning';
  text: string;
  /** When the first fragment of this reasoning segment arrived. */
  readonly at: number;
};

/**
 * The fragments of one reading attempt that have not been reduced yet.
 *
 * Adjacent text or reasoning fragments merge in `pending` and become one
 * answer part on a commit, so token-rate streams do not copy the parts array
 * and notify every screen for each token.
 */
type AnswerBuffer = {
  readonly sessionId: string;
  parts: readonly Part[];
  pending: PendingFragment[];
  pendingChars: number;
  timer: ReturnType<typeof setTimeout> | undefined;
};

type ChatRevocations = Record<ChatFlagName, Set<() => void>>;

const freshRevocations = () =>
  ({
    webSearch: new Set<() => void>(),
    kiloTools: new Set<() => void>(),
  }) satisfies ChatRevocations;

/**
 * What a session is given when it opens: the chat gate and question budget
 * that every tool call must see, including background rounds the SDK runs
 * after the answer stream has ended.
 */
type ChatSessionBinding = {
  readonly gate: ChatToolGate;
  readonly searches: QuestionSearchBudget;
  readonly revocations: ChatRevocations;
  bind(sessionId: string): void;
};

/** A chat that is open: the session behind it, and what it is doing. */
type Chat = {
  readonly handle: SessionHandle;
  readonly scope: Scope.Closeable;
  /** The session's tool gate, shared with the SDK's background rounds. */
  readonly gate: ChatToolGate;
  /** The question budgets, shared with background rounds. */
  readonly searches: QuestionSearchBudget;
  answering: Fiber.Fiber<void, unknown> | undefined;
  /** The attempt's buffered fragments, while its answer is being read. */
  answer: AnswerBuffer | undefined;
  /** What was typed while `answering` was running. Drained when it ends well. */
  readonly waiting: Waiting[];
  /** Tool calls waiting for this chat to turn web search or the Kilo tools off. */
  revocations: ChatRevocations;
  /**
   * A tool-set change made while an answer was arriving — the Kilo MCP switch,
   * the web search switch, a Retry, or the settings group switch — applied
   * when it settles. The tool set is frozen for the life of a session, so it is
   * never changed under an answer that is still coming.
   */
  tools: ToolSetIntent;
  /**
   * The session's own total when the chat's usage last took from it. The SDK
   * counts from zero each time a session opens, so a new session starts here
   * at zero too.
   */
  counted: ReadonlyMap<string, ModelUsage>;
  /**
   * Set while the chat is being let go: it has left the live ones and its scope
   * is closing. Nothing asks it anything more, and an answer that is still
   * settling drops what was queued instead of opening a round on it.
   */
  closing: boolean;
  readonly chatScope: string;
  readonly org: ChatOrg;
};

const chats = new Map<string, Chat>();

/** Whether the chat on this session currently allows the tool group. */
function flagEnabled(sessionId: string | undefined, flag: ChatFlagName): boolean {
  if (sessionId === undefined) {
    return false;
  }
  const id = resolveSessionId(sessionId);
  if (!chats.has(id)) {
    return false;
  }
  const held = snapshotOf(id);
  return flag === 'webSearch'
    ? chatFlagValueOf(held.webSearch, webSearchDefault(held.model))
    : chatFlagValueOf(held.kiloTools, true);
}

/**
 * What a tool call sees of the chat that is running it: the flags as the
 * registry currently holds them, and a place to listen for a flag turning off.
 */
function gateFor(sessionId: () => string | undefined, revocations: ChatRevocations): ChatToolGate {
  return {
    webSearchEnabled: () => flagEnabled(sessionId(), 'webSearch'),
    kiloToolsEnabled: () => flagEnabled(sessionId(), 'kiloTools'),
    onRevoked: (flag, listener) => {
      const listeners = revocations[flag];
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

/**
 * Builds the context a session runs with before its id is known. Binding the
 * id after opening lets the session and its background driver share the same
 * gate and question budget as the answer that asked for it.
 */
function makeSessionBinding(): ChatSessionBinding {
  let sessionId: string | undefined = undefined;
  const revocations = freshRevocations();
  const searches = questionSearchBudget();
  return {
    gate: gateFor(() => sessionId, revocations),
    searches,
    revocations,
    bind: id => {
      sessionId = id;
    },
  };
}

/**
 * Tells the active answer's tool calls that a switch went off. The listeners
 * are copied first, because a resumed call unsubscribes while this runs.
 */
function notifyToolRevoked(sessionId: string, flag: ChatFlagName): void {
  const chat = chats.get(resolveSessionId(sessionId));
  if (chat === undefined) {
    return;
  }
  for (const listener of new Set(chat.revocations[flag])) {
    listener();
  }
}

function clearRevocations(chat: Chat): void {
  chat.revocations.webSearch.clear();
  chat.revocations.kiloTools.clear();
}

/**
 * A comparison of a live session's stored tool names with the names its
 * switches and target model resolve to now. Sending repeats this comparison on
 * every tool-capable question, reading two encrypted preferences and querying
 * SQLCipher each time; a recent successful comparison lets an unchanged send
 * reuse it. Entries are bounded in count and age, scoped to the session and its
 * account/place, and invalidated whenever any input that could change the
 * comparison moves.
 */
type ToolComparison = {
  readonly sessionId: string;
  readonly chatScope: string;
  readonly orgKey: string;
  readonly model: string;
  readonly supportsTools: boolean;
  readonly settingsEnabled: boolean;
  readonly names: readonly string[];
  readonly expiresAt: number;
};

const TOOL_COMPARISON_MAX_ENTRIES = 16;
const TOOL_COMPARISON_TTL_MS = 60_000;
let toolComparisonRevision = 0;
const toolComparisons = new Map<string, ToolComparison>();

const orgKeyOf = (org: ChatOrg): string =>
  org.kind === 'organization' ? `organization:${org.id}` : 'personal';

type ToolComparisonKey = {
  readonly sessionId: string;
  readonly chatScope: string;
  readonly orgKey: string;
  readonly model: string;
  readonly supportsTools: boolean;
  readonly settingsEnabled: boolean;
};

function toolComparisonKey(input: ToolComparisonKey): string {
  return `${input.sessionId}\u0000${input.chatScope}\u0000${input.orgKey}\u0000${input.model}\u0000${input.supportsTools ? '1' : '0'}${input.settingsEnabled ? '1' : '0'}`;
}

/** Drops every remembered comparison, fencing any resolution already in flight. */
function invalidateToolComparisons(): void {
  toolComparisonRevision += 1;
  toolComparisons.clear();
}

/** Drops one session's remembered comparisons, fencing any resolution in flight. */
function invalidateToolComparisonsForSession(sessionId: string): void {
  toolComparisonRevision += 1;
  for (const [key, entry] of toolComparisons) {
    if (entry.sessionId === sessionId) {
      toolComparisons.delete(key);
    }
  }
}

/** Runs a discovery with both sides of its state change fenced. */
async function withToolComparisonInvalidation<T>(work: () => Promise<T>): Promise<T> {
  invalidateToolComparisons();
  try {
    return await work();
  } finally {
    invalidateToolComparisons();
  }
}

function cachedToolComparison(input: ToolComparisonKey, chat: Chat): ToolComparison | undefined {
  const key = toolComparisonKey(input);
  const entry = toolComparisons.get(key);
  if (entry === undefined) {
    return undefined;
  }
  if (
    entry.expiresAt <= Date.now() ||
    chats.get(input.sessionId) !== chat ||
    entry.sessionId !== input.sessionId ||
    entry.chatScope !== chat.chatScope ||
    entry.orgKey !== input.orgKey
  ) {
    toolComparisons.delete(key);
    return undefined;
  }
  return entry;
}

function rememberToolComparison(entry: Omit<ToolComparison, 'expiresAt'>): void {
  const key = toolComparisonKey(entry);
  toolComparisons.delete(key);
  if (toolComparisons.size >= TOOL_COMPARISON_MAX_ENTRIES) {
    const oldest = toolComparisons.keys().next().value;
    if (oldest !== undefined) {
      toolComparisons.delete(oldest);
    }
  }
  toolComparisons.set(key, { ...entry, expiresAt: Date.now() + TOOL_COMPARISON_TTL_MS });
}

/** Whether an async resolution still describes the live chat and its current inputs. */
function toolComparisonCurrent(input: {
  readonly revision: number;
  readonly sessionId: string;
  readonly chat: Chat;
  readonly orgKey: string;
  readonly settingsEnabled: boolean;
}): boolean {
  return (
    toolComparisonRevision === input.revision &&
    chats.get(input.sessionId) === input.chat &&
    !input.chat.closing &&
    resolveSessionId(input.sessionId) === input.sessionId &&
    orgKeyOf(input.chat.org) === input.orgKey &&
    isSettingsToolsEnabled() === input.settingsEnabled
  );
}

watchKiloMcp(() => {
  invalidateToolComparisons();
});
subscribeRemoteMcp(() => {
  invalidateToolComparisons();
});

/**
 * The kept questions a press is asking right now.
 *
 * Asking one is asynchronous before the slot holds it, and two presses in quick
 * succession would otherwise queue the same question behind itself. It is the
 * record's identifier rather than its words: two attempts can say the same
 * thing, and only one of them was pressed.
 */
const askingKept = new Set<string>();

/**
 * A chat's operations, one at a time, in the order they were asked for.
 *
 * An open that ran beside a close would install a session the close then writes
 * the old state over: the closing chat has already left the live ones, so the
 * open reads none, opens one, and the close that lands afterwards forgets its
 * state and settles it unavailable — a live chat saying it is not here. Queued,
 * the open reads the live ones only after the close is done, which is the only
 * moment its answer is final.
 *
 * Everything else that changes a chat takes the same turn: a flag's write and
 * the move it causes, the move a question needs, and the move an answer's settle
 * applies. One per logical conversation, so a chat that moved keeps one order,
 * and nothing runs between a preference's read and its delete during a move.
 */
type ChatTurn = {
  /** Resolves when the last queued operation has finished, so a caller can wait for it. */
  tail: Promise<void>;
  /** Operations waiting for their turn; a close skips the ones that may be skipped. */
  readonly waiting: Set<{
    readonly skippable: boolean;
    readonly flag: boolean;
    skip: () => void;
  }>;
  forgotten: boolean;
};

const chatTurns = new Map<string, ChatTurn>();
let flagAccount = new AbortController();
let releasingChats: Promise<void> | undefined = undefined;

function isFlagAccountActive(signal: AbortSignal): boolean {
  return !signal.aborted;
}

function checkFlagAccount(signal: AbortSignal): void {
  if (!isFlagAccountActive(signal)) {
    throw new Error('The chat flag account changed');
  }
}

/**
 * One runtime per scope, because whose credit pays is part of the wiring and a
 * person switching organizations is asking for the other one. Each builds its
 * layers once and holds them for as long as the app runs, which is what keeps a
 * session alive between two visits to the screen.
 */
const runtimes = new Map<string, ChatRuntime>();

let sqlite: SQLiteDatabase | undefined = undefined;

async function open(): Promise<SQLiteDatabase> {
  sqlite ??= await encryptedDatabase();
  return sqlite;
}

/**
 * Whether a chat belongs to a place, so an operation asked from another account
 * or organization cannot read, change or move it.
 *
 * A live chat's place is the one it was opened in; a stored one's is the row
 * the store keeps, and an id the store never recorded belongs to no place.
 */
async function belongsToPlace(place: ChatPlace, sessionId: string): Promise<boolean> {
  const held = chats.get(sessionId);
  if (held !== undefined) {
    return held.chatScope === place.chatScope;
  }
  return scopeOfChat(await open(), sessionId) === place.chatScope;
}

async function runtimeFor(place: ChatPlace): Promise<ChatRuntime> {
  await waitForChatBackends();
  const held = runtimes.get(place.chatScope);
  if (held !== undefined) {
    return held;
  }
  const made = openRuntime(await open(), place.org);
  runtimes.set(place.chatScope, made);
  return made;
}

/**
 * Opens a session in a scope of its own, which outlives the screen that asked
 * for it. Closing that scope later is what tells the store to write down
 * whatever it still holds.
 */
function withSessionTools<E, R>(
  opened: Effect.Effect<SessionHandle, E, R>,
  binding: ChatSessionBinding
): Effect.Effect<SessionHandle, E, R> {
  return opened.pipe(
    Effect.provideService(chatToolGate, binding.gate),
    Effect.provideService(questionSearches, binding.searches)
  );
}

async function inOwnScope<E>(
  runtime: ChatRuntime,
  opened: Effect.Effect<SessionHandle, E, ChatContext | Scope.Scope>
): Promise<{
  readonly handle: SessionHandle;
  readonly scope: Scope.Closeable;
  readonly binding: ChatSessionBinding;
}> {
  const scope = await runtime.runPromise(Scope.make());
  const binding = makeSessionBinding();
  try {
    const handle = await runtime.runPromise(
      Scope.provide(withSessionTools(opened, binding), scope)
    );
    binding.bind(handle.id);
    return { handle, scope, binding };
  } catch (error) {
    /* Opening the session failed after the scope was made, and every caller
       releases a chat by closing the scope it got. Nobody got one, so the
       finalizers the half-open session registered would never run. */
    await runtime.runPromise(Scope.close(scope, Exit.void));
    throw error;
  }
}

/**
 * The system prompt, frozen for the life of every session and identical across
 * them. It is the front of the cached prefix, so it is one constant here and is
 * never built out of anything that varies — which is why it speaks of web
 * search as a tool that may or may not be offered.
 */
const SYSTEM =
  'You are Kilo, a helpful assistant inside a mobile app. ' +
  'Answer briefly and in plain language, in the language the person writes in. ' +
  'One tool tells you the date and time; the date you were trained on has ' +
  'passed, so read the clock rather than assuming it. When a web_search tool is ' +
  'offered, use it for anything that can have changed since you were trained, ' +
  'such as news, prices or schedules, and name the sources you used. Without it ' +
  'you have no internet, and you never have files: when something needs one of ' +
  'those, say so rather than guessing. ' +
  'Use markdown sparingly, and code blocks for code.';

/**
 * Makes the database ready to be read.
 *
 * The SDK's store creates its own tables when its layer is built, and the list
 * joins those tables. A list drawn before any chat was ever opened would be
 * reading tables that do not exist yet, so the screen asks for the runtime
 * first and the store's own migrations run under it.
 */
export async function prepareChats(place: ChatPlace): Promise<void> {
  const runtime = await runtimeFor(place);
  await runtime.runPromise(Effect.void);
}

/**
 * Discovers the servers a chat opens with: the Kilo server when the chat uses
 * it, and the person's remote servers. Both run at once on an open's
 * four-second bound, so a slow or absent server leaves the chat opening on the
 * tools that answered rather than holding it. A restart keeps no discovered
 * tool, so without this an open after a restart would name no remote tool.
 */
async function discoverServers(place: ChatPlace, kiloEnabled: boolean): Promise<void> {
  await withToolComparisonInvalidation(() =>
    Promise.all([
      kiloEnabled && KILO_MCP_URL !== undefined ? ensureKiloMcp(place, 'automatic') : undefined,
      ensureRemoteMcp(place),
    ])
  );
}

/**
 * Discovers the servers after a stored chat has already published its local
 * history, so the open never waits on the network. Discovery runs whatever
 * model the chat holds now, so a later switch to a model that takes tools
 * still finds them ready. When discovery finishes, finds server tools, and the
 * chat is still live in this place, its tools are marked pending so the next
 * question moves onto whatever was discovered.
 */
function discoverInBackground(place: ChatPlace, sessionId: string): void {
  void (async () => {
    let kiloEnabled = false;
    try {
      kiloEnabled = await mcpEnabledFor(sessionId);
      await discoverServers(place, kiloEnabled);
    } catch {
      /* Discovery is best-effort: the chat stays usable on the tools it has. */
      return;
    }
    const current = resolveSessionId(sessionId);
    const live = chats.get(current);
    if (live === undefined || live.closing || live.chatScope !== place.chatScope) {
      return;
    }
    /* A discovery that found no server tools changes nothing about what the
       next question can name, so it does not mark the chat for a move. */
    const foundKilo = kiloEnabled && kiloMcpToolNames().length > 0;
    if (!foundKilo && remoteServerToolNames().length === 0) {
      return;
    }
    invalidateToolComparisonsForSession(current);
    live.tools = pendingToolsChange();
  })();
}

/**
 * Runs a step that gives something back, and lets it fail on its own.
 *
 * These run while a failure is already being reported, and often against the
 * very database or store that failed: one refused undo must not hide the reason
 * the work did not finish, nor skip the other undos.
 */
async function bestEffort(work: () => Promise<void> | void): Promise<void> {
  try {
    await work();
  } catch {
    /* Nothing is left to report it to: the caller is already failing. */
  }
}

/**
 * Gives back a session a start opened and could not install.
 *
 * The scope closes first: its finalizers are what tell the store to write down
 * the conversation it still holds, and a row deleted before that would be
 * written again by the close. What the start wrote is removed after it, each
 * removal on its own, because the database may be the very thing that failed
 * and one refused delete must not hide the reason the start did.
 */
async function abandonStart(
  runtime: ChatRuntime,
  sessionId: string,
  scope: Scope.Closeable
): Promise<void> {
  await bestEffort(() => runtime.runPromise(Scope.close(scope, Exit.void)));
  /* A preference is only ever written by a start that turns the tools off, so
     removing it costs nothing on the path that wrote no preference. */
  invalidateToolComparisonsForSession(sessionId);
  await bestEffort(() => forgetMcpEnabled([sessionId]));
  await bestEffort(async () => {
    await deleteChat(await open(), sessionId);
  });
}

/**
 * Starts a chat: a session of its own, and a row so the list has it.
 *
 * A new chat has the Kilo MCP on unless the caller says otherwise, because the
 * server is available to any signed-in account and there is no setting yet for
 * a chat that does not exist. The session opens on the tools the registry
 * already holds, so a slow or absent server never holds the chat opening or the
 * screen's navigation. Discovery runs in the background after the chat is
 * installed, and whatever it finds is adopted at the next question. The names
 * come from the caller's choice rather than from a stored setting, because a
 * session opens before there is an id to read one.
 */
export async function startChat(
  place: ChatPlace,
  target: ChatTarget,
  mcpEnabled = true
): Promise<string> {
  const { model, effort } = target;
  const runtime = await runtimeFor(place);
  const toolsSupported = targetSupportsTools(model, organizationIdOf(place.org));
  const { handle, scope, binding } = await inOwnScope(
    runtime,
    openSession({
      system: SYSTEM,
      model,
      ...(effort === null ? {} : { effort }),
      tools: toolsSupported
        ? chatToolNamesStarting(organizationIdOf(place.org), {
            kiloEnabled: mcpEnabled,
            webSearchEnabled: webSearchDefault(model),
          })
        : [],
    })
  );
  /* The session is open, and from here every step can fail. Nothing but this
     map reaches a close, so a step that fails between the open and the install
     leaves a live session nobody can end: the whole tail is guarded, and its
     failure gives the session back rather than reporting only the reason. */
  try {
    const database = await open();
    invalidateToolComparisonsForSession(handle.id);
    if (!mcpEnabled) {
      /* The chat was opened without the tools, so its setting says so: a chat
         that never had them is still a chat a person can turn them on for. */
      await persistMcpEnabled(handle.id, false);
    }
    /* The row is written last, immediately before the install: a failure in the
       setting above then leaves a session the list never named. */
    rememberChat(database, { sessionId: handle.id, scope: place.chatScope, at: Date.now() });
    /* Read before the install, because it is a database read and can throw: the
       rollback is only ever for a start that installed nothing, so a chat left
       in the map is never one holding a scope that was already closed. */
    const record = recordOfChat(database, handle.id);
    chats.set(handle.id, {
      handle,
      scope,
      gate: binding.gate,
      searches: binding.searches,
      answering: undefined,
      answer: undefined,
      waiting: [],
      revocations: binding.revocations,
      tools: { kind: 'none' },
      counted: new Map(),
      closing: false,
      ...place,
    });
    change(handle.id, {
      ...NOTHING,
      model,
      effort,
      selection: null,
      status: 'idle',
      record,
    });
    notifyChatsChanged([handle.id]);
    if (toolsSupported) {
      discoverInBackground(place, handle.id);
    }
    return handle.id;
  } catch (error) {
    await abandonStart(runtime, handle.id, scope);
    throw error;
  }
}

/**
 * Reopens a chat the store holds, unless it is still running from before.
 *
 * A chat that is still answering is the whole reason this registry exists, so
 * entering one twice must not restart it — and two screens entering at once
 * must not open two sessions onto one conversation.
 *
 * Which place a chat belongs to is part of the answer: the row records it, and
 * a chat is handed to that place and no other.
 */
export async function enterChat(place: ChatPlace, sessionId: string): Promise<void> {
  /* A route can name the id a chat moved off, and reading it resolves to the
     chat that carried on. Opening the moved-off id would reopen a session the
     move already deleted and report its failure onto the live chat. */
  const followed = snapshotOf(sessionId).sessionId;
  if (followed !== sessionId) {
    await enterChat(place, followed);
    return;
  }
  await runTurn(sessionId, { skippable: false }, async () => {
    const current = resolveSessionId(sessionId);
    await openIn(place, current);
    await ensureFlags(current);
  });
}

/**
 * The turn of the chat a caller named, following a move to the one it became.
 *
 * A tap made before a chat moved and one made after it are two operations on
 * one conversation, so they share one order: the record the chat moved off is
 * carried to the id it moved onto rather than a second queue starting there.
 */
function turnOf(sessionId: string): ChatTurn {
  const current = resolveSessionId(sessionId);
  const held = chatTurns.get(current);
  if (held !== undefined) {
    return held;
  }
  for (const [key, turn] of chatTurns) {
    if (resolveSessionId(key) === current) {
      chatTurns.delete(key);
      chatTurns.set(current, turn);
      return turn;
    }
  }
  const created: ChatTurn = {
    tail: Promise.resolve(),
    waiting: new Set(),
    forgotten: false,
  };
  chatTurns.set(current, created);
  return created;
}

/**
 * Runs one operation on a chat after the one before it, and never two at once.
 *
 * Answers the operation's own result, or undefined when a close opened its gate
 * as skipped. The next operation waits on this one's turn rather than on its
 * result: an operation that failed is over either way, and whoever waits on the
 * turn instead of calling — a question typed while a screen opens — is not its
 * caller and must not be left holding its failure.
 */
function runTurn<T>(
  sessionId: string,
  options: { readonly skippable: boolean; readonly flag?: boolean },
  work: () => Promise<T>
): Promise<T | undefined> {
  const turn = turnOf(sessionId);
  const previous = turn.tail;
  const gate = Promise.withResolvers<boolean>();
  const ticket = {
    skippable: options.skippable,
    flag: options.flag ?? false,
    skip: () => {
      gate.resolve(false);
    },
  };
  turn.waiting.add(ticket);
  const done = (async () => {
    if (!(await gate.promise)) {
      return undefined;
    }
    turn.waiting.delete(ticket);
    const result = await work();
    return result;
  })();
  const tail = (async () => {
    await previous;
    gate.resolve(true);
    try {
      await done;
    } catch {
      /* A waiter owns the ordering, not the preceding caller's failure. */
    } finally {
      turn.waiting.delete(ticket);
      if (turn.forgotten && turn.waiting.size === 0) {
        for (const [key, held] of chatTurns) {
          if (held === turn) {
            chatTurns.delete(key);
          }
        }
      }
    }
  })();
  /* A skipped finalizer may finish before its predecessor, but the queue must
     still wait for that predecessor before starting another operation. */
  turn.tail = tail;
  return done;
}

function skipWaitingTurns(sessionId: string): void {
  for (const ticket of turnOf(sessionId).waiting) {
    if (ticket.skippable) {
      ticket.skip();
    }
  }
}

/** Retires the queue only after its last waiter, including a reopen, finishes. */
function forgetTurn(sessionId: string): void {
  skipWaitingTurns(sessionId);
  turnOf(sessionId).forgotten = true;
}

/**
 * Opens a chat in a place, or settles one that place may not read.
 *
 * The live chats are read when it is this chat's turn rather than when the
 * screen asked, so a chat another place opened, or the one this place let go,
 * has finished changing before this decides.
 */
async function openIn(place: ChatPlace, sessionId: string): Promise<void> {
  const held = chats.get(sessionId);
  if (held !== undefined) {
    if (held.chatScope === place.chatScope) {
      return;
    }
    await settleUnavailable(sessionId);
    return;
  }
  try {
    await reopen(place, sessionId);
  } catch (error) {
    /* Opening the store, the session, or its history can fail. The chat is not
       left saying it is opening with the rejection swallowing it: it settles
       idle with the reason, so entering it again is possible rather than a
       screen that spins forever. */
    change(sessionId, {
      status: 'idle',
      failed: openReason(error),
      failureKey: backendFailureKey(error),
    });
  }
}

/**
 * Settles a chat this place may not read: a live one is ended first, so the
 * conversation is written down and nothing goes on answering under it.
 *
 * What is left is idle with nothing in it and the app's copy for something that
 * is no longer here, so a screen shows no transcript and a question asked of it
 * stops at the registry rather than reaching a session.
 *
 * Ending the live one can fail — the store writes the conversation as its
 * scope closes, and a database that is full or already shut refuses — so the
 * chat is let go before that close runs and a failed close is not allowed to
 * leave this place holding it.
 */
async function settleUnavailable(sessionId: string): Promise<void> {
  const chat = chats.get(sessionId);
  if (chat !== undefined) {
    try {
      await endChat(sessionId, chat);
    } catch {
      /* Nothing of the conversation was written down and the session is no
         longer reachable from here. The state below is what the screen draws
         either way. */
    }
  }
  /* A move can take the conversation onto another session while that close
     runs, and that session is live and belongs to whoever moved it. This
     settles an id nothing holds, so it does not blank one that does. */
  if (snapshotOf(sessionId).sessionId !== sessionId) {
    return;
  }
  change(sessionId, {
    status: 'idle',
    model: '',
    effort: null,
    selection: null,
    ...NOTHING,
    failed: 'the chat does not belong to this place',
    failureKey: CHAT_UNAVAILABLE_KEY,
  });
}

/** A session that opened, or nothing when the names it was opened with no longer resolve. */
type Opened =
  | { readonly opened: false }
  | {
      readonly opened: true;
      readonly handle: SessionHandle;
      readonly scope: Scope.Closeable;
      readonly binding: ChatSessionBinding;
    };

/**
 * Opens a session in a scope of its own, answering nothing rather than throwing
 * when the names it was opened with no longer resolve.
 *
 * A session that names a tool the registry no longer holds fails here rather
 * than opening: the names are frozen for the life of a session, so the caller
 * moves the chat onto the names it holds now instead. Reading the failure out
 * of the exit is what tells that case from every other way an open can fail —
 * a thrown failure is wrapped by the runtime and loses its type.
 */
async function openOrMissing<E>(
  runtime: ChatRuntime,
  opened: Effect.Effect<SessionHandle, E, ChatContext | Scope.Scope>
): Promise<Opened> {
  const scope = await runtime.runPromise(Scope.make());
  const binding = makeSessionBinding();
  const exit = await runtime.runPromise(
    Effect.exit(Scope.provide(withSessionTools(opened, binding), scope))
  );
  if (Exit.isSuccess(exit)) {
    binding.bind(exit.value.id);
    return { opened: true, handle: exit.value, scope, binding };
  }
  /* Opening failed after the scope was made; with nothing holding it, only
     closing it runs the finalizers the half-open session registered. */
  await runtime.runPromise(Scope.close(scope, Exit.void));
  const failure = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
  if (failure instanceof ToolMissingError) {
    return { opened: false };
  }
  throw failure instanceof Error ? failure : new Error(Cause.pretty(exit.cause).slice(0, 300));
}

/**
 * Reads the two records of a chat's unanswered questions and folds the ones the
 * conversation has already answered, writing that away.
 *
 * The kept list is written before the slot's record goes, the same order an
 * answer clears them in: a refused write leaves both records, and the next open
 * folds them again. Dropping the slot first would lose the only record that
 * names the kept one.
 */
async function openRecords(sessionId: string, turns: readonly Turn[]) {
  const [stored, written] = await Promise.all([askedIn(sessionId), keptIn(sessionId)]);
  const folded = settledRecords(turns, stored, written);
  if (folded.asked !== stored || folded.kept !== written) {
    try {
      if (folded.kept !== written) {
        await replaceKept(sessionId, folded.kept);
      }
      if (folded.asked === null) {
        await forgetAsked(sessionId);
      }
    } catch {
      /* The records stay as they were; the open still draws them folded, and the
         next open repairs them. */
    }
  }
  return folded;
}

async function reopen(place: ChatPlace, sessionId: string): Promise<void> {
  /* The row is what says whose chat this is. It is read on the same handle the
     rest of the open reads, before the session or its history is asked for
     anything: a chat this place did not record is settled as not here, and
     nothing of it is opened. */
  if (scopeOfChat(await open(), sessionId) !== place.chatScope) {
    await settleUnavailable(sessionId);
    return;
  }
  const runtime = await runtimeFor(place);
  const storedModel = modelOfSession(await open(), sessionId);
  if (storedModel !== null) {
    await migrateAsked(sessionId, storedModel);
  }
  const opened = await openOrMissing(runtime, continueSession(sessionId));
  if (!opened.opened) {
    /* The stored names no longer resolve: the server's tool list moved on, or
       the server is down while the session was stored with its tools. The chat
       opens either way, on the names the registry holds now. */
    const current = await onto(place, sessionId, {
      tools: await chatToolNames(organizationIdOf(place.org), sessionId, storedModel ?? ''),
    });
    const moved = chats.get(current);
    try {
      const history = moved === undefined ? [] : await runtime.runPromise(moved.handle.history);
      const { asked, kept } = await openRecords(current, history);
      const database = await open();
      change(current, {
        model: modelOfSession(database, current) ?? '',
        effort: effortOfSession(database, current),
        asked: asked?.text ?? null,
        askedImages: asked?.images ?? [],
        askedModel: asked?.model ?? null,
        askedEffort: asked?.effort ?? null,
        /* The slot's question names the kept record it asks again, when it is a
           retry: that record is the bubble, so it stays in the transcript where
           it was said and the slot draws no second one. */
        askedFrom: asked?.from ?? null,
        askedAnswer: asked?.answer ?? null,
        displaced: kept,
        status: 'idle',
        failed: null,
        failureKey: asked?.failureKey ?? null,
        record: recordOfChat(database, current),
      });
    } catch (error) {
      /* A failure after the move installed its session leaves nothing holding
         it: it is dropped from the live chats and its scope closed here, or the
         session leaks and a later entry finds it live without retrying. The
         move stays — the row and the pointer from the id it left — so entering
         the chat again retries on the session it moved onto. */
      chats.delete(current);
      if (moved !== undefined) {
        await bestEffort(() => runtime.runPromise(Scope.close(moved.scope, Exit.void)));
      }
      throw error;
    }
    discoverInBackground(place, current);
    return;
  }
  const { handle, scope, binding } = opened;
  try {
    const turns = await runtime.runPromise(handle.history);
    /* A question asked again can leave either of its two records behind when a
       write was refused; the stored turns say which of them the conversation has
       already answered. */
    const { asked, kept } = await openRecords(sessionId, turns);
    const database = await open();
    chats.set(sessionId, {
      handle,
      scope,
      gate: binding.gate,
      searches: binding.searches,
      answering: undefined,
      answer: undefined,
      waiting: [],
      revocations: binding.revocations,
      tools: { kind: 'none' },
      counted: new Map(),
      closing: false,
      ...place,
    });
    change(sessionId, {
      ...NOTHING,
      model: modelOfSession(database, sessionId) ?? '',
      effort: effortOfSession(database, sessionId),
      turns,
      status: 'idle',
      asked: asked?.text ?? null,
      askedImages: asked?.images ?? [],
      askedModel: asked?.model ?? null,
      askedFrom: asked?.from ?? null,
      askedAnswer: asked?.answer ?? null,
      displaced: kept,
      record: recordOfChat(database, sessionId),
      askedEffort: asked?.effort ?? null,
      failureKey: asked?.failureKey ?? null,
    });
    discoverInBackground(place, sessionId);
  } catch (error) {
    /* Reading the history or the pending question failed after the session
       opened. The screen settles idle with the reason, so entering the chat
       again is possible — but the session this open made is not one anything
       holds, so its scope is closed here or it leaks. */
    await runtime.runPromise(Scope.close(scope, Exit.void));
    throw error;
  }
}

/**
 * Keeps the question that has no answer in the transcript when a later one takes
 * its slot: the words, the images, the model it was asked of, and how many turns
 * came before it, so it is drawn where it was said rather than at the top.
 *
 * Its bubble carries the same failure footer and Copy to composer it had in the
 * slot, and a Retry that asks it again.
 *
 * One send keeps one bubble. Two sends of the same words that both failed read
 * as two bubbles, each stating the failure of its own attempt, because each
 * send is a question the person asked rather than a repeat of the last one.
 * Only asking an existing bubble again through its Retry folds into that
 * bubble, which `says` and the slot's record already handle.
 */
async function keepAsked(sessionId: string): Promise<void> {
  const held = snapshotOf(sessionId);
  /* A question that is still being answered has not failed yet: the slot holds
     the attempt in progress, and only a question the chat has stopped working
     on has a bubble to keep. */
  if (held.asked === null || held.status !== 'idle') {
    return;
  }
  /* What the question itself failed with. The record names it when the write
     that keeps it landed; a refused write leaves the state's key as the only
     copy. The state's key can also be a later tool-set move's failure, which is
     why the record wins whenever it names a cause. */
  const recorded = await askedIn(sessionId).catch(() => null);
  const failureKey = recorded?.failureKey ?? held.failureKey;
  const outcome: Displaced['outcome'] = failureKey === null ? 'stopped' : 'failed';
  const askedFrom = held.askedFrom;
  /* The words this attempt's Stop left, which replace any an earlier attempt
     left: the bubble stands for this attempt now. */
  const answer = held.askedAnswer === null ? {} : { answer: held.askedAnswer };
  if (askedFrom !== null) {
    /* It is already in the transcript, where it was said. This attempt is the
       one its bubble stands for now, so only how it ended is written down. */
    change(sessionId, {
      displaced: held.displaced.map(one => {
        if (one.id !== askedFrom) {
          return one;
        }
        const { answer: _earlier, ...question } = one;
        return { ...question, outcome, failureKey, ...answer };
      }),
      asked: null,
      askedImages: [],
      askedModel: null,
      askedEffort: null,
      askedFrom: null,
      askedAnswer: null,
    });
    try {
      await replaceKept(sessionId, snapshotOf(sessionId).displaced);
    } catch {
      /* The bubble keeps the ending it had; a refused write costs a restart. */
    }
    return;
  }
  /* The bubble goes on screen first, so a refused write cannot take it away
     from the reader. */
  const stored: Displaced = {
    id: newKeptId(),
    text: held.asked,
    images: held.askedImages,
    model: held.askedModel ?? held.model,
    effort: held.askedEffort,
    afterTurns: held.turns.length,
    outcome,
    failureKey,
    ...answer,
  };
  change(sessionId, {
    displaced: [...snapshotOf(sessionId).displaced, stored],
    asked: null,
    askedImages: [],
    askedModel: null,
    askedEffort: null,
    askedFrom: null,
    askedAnswer: null,
  });
  try {
    await replaceKept(sessionId, snapshotOf(sessionId).displaced);
  } catch {
    /* The bubble is on screen with its Retry and its words are in this chat for
       the session; a restart is what a refused write costs. */
  }
}

/**
 * Says something and reads the answer as it arrives.
 *
 * A model or an effort that is not the one the session was opened on moves the
 * conversation first, because a session freezes both. The identifier changes
 * when it does, and the state of the chat it moved off says where it went, so
 * whoever is watching follows without being told.
 */
export async function say(
  sessionId: string,
  question: Question,
  target: ChatTarget
): Promise<void> {
  const { text, images } = question;
  const { model, effort } = target;
  await runTurn(sessionId, { skippable: false }, () =>
    askInTurn(sessionId, { text, images, model, effort, from: question.from }, true)
  );
}

/**
 * Asks one question inside the chat's turn.
 *
 * A typed question never overtakes one the chat is already holding: what was
 * typed while the last answer was arriving, or during the failed attempt the
 * Retry stands for, is what the person asked first, so the send joins the end
 * of that line and the line's own first question is asked in its place.
 * An ask the registry drained from the line skips that join: it is ahead of
 * it already.
 */
async function askInTurn(
  sessionId: string,
  question: Question & ChatTarget,
  typed: boolean
): Promise<void> {
  let { text, images } = question;
  let { model, effort } = question;
  let from = question.from;
  let current = resolveSessionId(sessionId);
  let firstQuestionRemembered = false;
  try {
    const held = chats.get(current);
    if (held?.answering !== undefined) {
      held.waiting.push({
        text,
        images,
        model,
        effort,
        ...(from === undefined ? {} : { from }),
      });
      change(current, { waiting: questionsIn(held.waiting) });
      return;
    }
    if (held === undefined) {
      throw new Error('the chat is not open');
    }
    const before = snapshotOf(current);
    if (typed && from == null && before.asked !== null && held.waiting.length > 0) {
      /* A failed attempt keeps its Retry, and the line it holds is what the
         person asked before that failure. A new send joins the line rather
         than overtaking it, so questions reach the model in the order they
         were typed. A Retry names the question it asks again, so it is that
         attempt, not a newcomer: it takes the slot it already holds. */
      held.waiting.push({ text, images, model, effort });
      const next = held.waiting.shift();
      if (next !== undefined) {
        ({ text, images, model, effort, from } = next);
        change(current, { waiting: questionsIn(held.waiting) });
      }
    }
    await keepAsked(current);
    if (before.turns.length === 0 && before.asked === null && before.displaced.length === 0) {
      await rememberFirstQuestion(current, text);
      firstQuestionRemembered = true;
    }
    change(current, {
      asked: text,
      askedImages: images,
      askedModel: model,
      askedEffort: effort,
      askedFrom: from ?? null,
      askedAnswer: null,
    });
    await rememberAsked(current, {
      text,
      model,
      effort,
      images,
      ...(before.turns.length === 0 ? {} : { after: before.turns.length }),
      ...(from == null ? {} : { from }),
    });
    current = await ontoForUse(current, { model, effort }, held);
    const chat = chats.get(current);
    if (chat === undefined) {
      throw new Error('the chat is not open');
    }
    const runtime = await runtimeFor(chat);
    const at = Date.now();
    touchChat(await open(), current, at);
    change(current, {
      status: 'working',
      answering: [],
      asked: text,
      askedImages: images,
      askedModel: model,
      askedEffort: effort,
      askedFrom: from ?? null,
      askedAnswer: null,
      failed: null,
      failureKey: null,
      record: { ...snapshotOf(current).record, updatedAt: at },
    });
    chat.answering = runtime.runFork(reading(current, { text, images }, runtime));
  } catch (error) {
    current = snapshotOf(current).sessionId;
    const failureKey = backendFailureKey(error, model);
    await keepAskedFailure(current, failureKey);
    change(current, {
      status: 'idle',
      answering: [],
      asked: text,
      askedImages: images,
      askedModel: model,
      askedEffort: effort,
      askedFrom: from ?? null,
      askedAnswer: null,
      failed: reason(error),
      failureKey,
    });
    /* A question that named the chat but failed before it started working
       leaves the chat idle, so the working transition cannot tell the list. */
    if (firstQuestionRemembered) {
      notifyChatsChanged([current]);
    }
  }
}

/**
 * Keeps why the waiting question failed beside the question, so a chat opened
 * again says it instead of reading as a message the person stopped.
 *
 * Only for the screen's copy: the failure itself is already on screen, so a
 * store that refuses the write costs the reason after a restart and nothing
 * that a send reports.
 */
async function keepAskedFailure(sessionId: string, failureKey: string): Promise<void> {
  try {
    await recordAskedFailure(sessionId, failureKey);
  } catch {
    /* Nothing holds it: it stays on screen for as long as this chat is open. */
  }
}

/** A short reason for the log, from something thrown rather than from a cause. */
const reason = (error: unknown): string =>
  error instanceof Error ? error.message : 'the question could not be sent';

/** The same, for a chat that could not be reopened. */
const openReason = (error: unknown): string =>
  error instanceof Error ? error.message : 'the chat could not be opened';

/**
 * Asks again what was asked and never answered: the question in the slot, or one
 * an earlier failure kept in the transcript.
 *
 * A kept question stays where it was said and becomes the current attempt
 * there, rather than moving under everything said since: the transcript reads in
 * the order the questions were asked, oldest at the top, and one question is one
 * bubble however often it is asked. Whatever the slot holds is kept in turn, so
 * asking an older one cannot take a newer failure with it.
 */
export async function retryChat(sessionId: string, displaced?: Displaced): Promise<void> {
  if (displaced !== undefined) {
    const current = snapshotOf(sessionId).sessionId;
    const held = snapshotOf(current);
    /* It is already being asked, or waiting to be: a second press of the same
       bubble asks nothing twice. */
    if (
      askingKept.has(displaced.id) ||
      held.askedFrom === displaced.id ||
      held.waiting.some(one => one.from === displaced.id) ||
      !held.displaced.includes(displaced)
    ) {
      return;
    }
    askingKept.add(displaced.id);
    try {
      await say(
        current,
        { text: displaced.text, images: displaced.images, from: displaced.id },
        { model: displaced.model, effort: displaced.effort }
      );
    } finally {
      askingKept.delete(displaced.id);
    }
    return;
  }
  const {
    sessionId: current,
    asked,
    askedImages,
    askedModel,
    askedEffort,
    askedFrom,
  } = snapshotOf(sessionId);
  if (asked !== null && askedModel !== null) {
    /* The slot already holds it, so asking it again takes its place back rather
       than leaving a second copy of itself in the transcript. A retry of a kept
       question stays the retry of it, so its bubble stays where it was said. */
    change(current, {
      asked: null,
      askedImages: [],
      askedModel: null,
      askedEffort: null,
      askedAnswer: null,
    });
    await say(
      current,
      { text: asked, images: askedImages, ...(askedFrom === null ? {} : { from: askedFrom }) },
      { model: askedModel, effort: askedEffort }
    );
  } else {
    const chat = chats.get(current);
    if (chat !== undefined && chat.answering === undefined) {
      await drain(current, chat, false);
    }
  }
}

/**
 * What the session is asked. A question with images sends them first, the way
 * the major vision models read best, and an empty text part is left out.
 */
function partsOf({ text, images }: Question): string | readonly PartDraft[] {
  if (images.length === 0) {
    return text;
  }
  return [
    ...images.map((image): PartDraft => ({ kind: 'image', body: image.data, media: image.media })),
    ...(text === '' ? [] : [{ kind: 'text', body: text } as const]),
  ];
}

/** The tally stays in memory if persistence fails, so the next write includes it. */
async function countCall(
  sessionId: string,
  chat: Chat,
  call: {
    readonly total: ReadonlyMap<string, ModelUsage>;
    readonly last?: ModelUsage;
  }
): Promise<void> {
  const { total, last } = call;
  const { model, record } = snapshotOf(sessionId);
  const usage = countSessionUsage({
    usage: record.usage,
    requested: model,
    totals: total,
    counted: chat.counted,
  });
  chat.counted = total;
  if (usage === record.usage && last === undefined) {
    return;
  }
  change(sessionId, {
    record: {
      ...record,
      usage,
      prompted: last === undefined ? record.prompted : promptedOf(last),
    },
  });
  try {
    recordUsage(await open(), sessionId, usage);
  } catch {
    // Swallowed by design; see the doc comment above.
  }
}

/** A short, fixed trailing window: later fragments do not move its deadline. */
const STREAM_COMMIT_MS = 16;
/** A finite cap, so a stream that never pauses still flushes and stays bounded. */
const MAX_PENDING_FRAGMENTS = 32;
const MAX_PENDING_CHARS = 4096;

function clearAnswerTimer(buffer: AnswerBuffer): void {
  if (buffer.timer !== undefined) {
    clearTimeout(buffer.timer);
    buffer.timer = undefined;
  }
}

function reduceAnswer(buffer: AnswerBuffer): readonly Part[] {
  clearAnswerTimer(buffer);
  if (buffer.pending.length === 0) {
    return buffer.parts;
  }
  let parts = buffer.parts;
  for (const fragment of buffer.pending) {
    parts = answerParts({
      sessionId: buffer.sessionId,
      parts,
      event:
        fragment.kind === 'delta'
          ? { kind: 'delta', text: fragment.text }
          : { kind: 'reasoning', text: fragment.text },
      now: fragment.at,
    });
  }
  buffer.pending = [];
  buffer.pendingChars = 0;
  buffer.parts = parts;
  return parts;
}

/** Publishes an attempt's answer only while it still owns a live chat. */
function publishAnswer(chat: Chat, buffer: AnswerBuffer): void {
  if (chats.get(buffer.sessionId) !== chat || chat.answer !== buffer || chat.closing) {
    return;
  }
  change(buffer.sessionId, { answering: buffer.parts });
}

function flushAnswer(chat: Chat, buffer: AnswerBuffer): readonly Part[] {
  const hadPending = buffer.pending.length > 0;
  const parts = reduceAnswer(buffer);
  if (hadPending) {
    publishAnswer(chat, buffer);
  }
  return parts;
}

function queueFragment(chat: Chat, buffer: AnswerBuffer, fragment: PendingFragment): void {
  if (fragment.text === '') {
    return;
  }
  const last = buffer.pending.at(-1);
  if (last?.kind === fragment.kind) {
    last.text += fragment.text;
  } else {
    buffer.pending.push(fragment);
  }
  buffer.pendingChars += fragment.text.length;
  if (buffer.pending.length >= MAX_PENDING_FRAGMENTS || buffer.pendingChars >= MAX_PENDING_CHARS) {
    flushAnswer(chat, buffer);
    return;
  }
  buffer.timer ??= setTimeout(() => {
    buffer.timer = undefined;
    if (chats.get(buffer.sessionId) !== chat || chat.answer !== buffer) {
      return;
    }
    flushAnswer(chat, buffer);
  }, STREAM_COMMIT_MS);
}

/** Reads one answer to the end, however it ends. */
function reading(sessionId: string, question: Question, runtime: ChatRuntime): Effect.Effect<void> {
  const chat = chats.get(sessionId);
  if (chat === undefined) {
    return Effect.void;
  }
  chat.searches.start();
  const previous = chat.answer;
  if (previous !== undefined) {
    clearAnswerTimer(previous);
  }
  const buffer: AnswerBuffer = {
    sessionId,
    parts: snapshotOf(sessionId).answering,
    pending: [],
    pendingChars: 0,
    timer: undefined,
  };
  chat.answer = buffer;
  const answer = chat.handle.ask(partsOf(question)).pipe(
    Stream.tap(event =>
      Effect.sync(() => {
        if (event.kind === 'delta' || event.kind === 'reasoning') {
          queueFragment(chat, buffer, {
            kind: event.kind,
            text: event.text,
            at: Date.now(),
          });
          return;
        }
        if (event.kind === 'redacted') {
          return;
        }
        const hadPending = buffer.pending.length > 0;
        const next = answerParts({
          sessionId,
          parts: reduceAnswer(buffer),
          event,
          now: Date.now(),
        });
        if (hadPending || next !== buffer.parts) {
          buffer.parts = next;
          publishAnswer(chat, buffer);
        }
      })
    )
  );
  return Stream.runForEach(answer, (event: ModelEvent) => {
    if (event.kind === 'done') {
      return chat.handle.usageByModel.pipe(
        Effect.flatMap(total =>
          Effect.promise(async () => {
            await countCall(sessionId, chat, { total, last: event.usage });
          })
        )
      );
    }
    return Effect.void;
  }).pipe(
    Effect.provideService(questionSearches, chat.searches),
    Effect.provideService(chatToolGate, chat.gate),
    Effect.matchCauseEffect({
      onFailure: (cause: Cause.Cause<unknown>) =>
        Effect.promise(async () => {
          flushAnswer(chat, buffer);
          await settle(sessionId, runtime, {
            reason: why(cause),
            key: backendFailureKey(
              Option.getOrUndefined(Cause.findErrorOption(cause)),
              snapshotOf(sessionId).model
            ),
          });
        }),
      onSuccess: () =>
        Effect.promise(async () => {
          flushAnswer(chat, buffer);
          await settle(sessionId, runtime, null);
        }),
    }),
    Effect.ensuring(
      Effect.sync(() => {
        clearAnswerTimer(buffer);
        if (chat.answer === buffer) {
          chat.answer = undefined;
        }
      })
    )
  );
}

/**
 * A short reason for the log. The screen shows fixed copy for the failure instead.
 *
 * The failure itself is read rather than the cause's own text: every error this
 * package raises is a tagged value whose fields — the status, the body, the
 * tool — are what say what happened, and none of them are in its message.
 */
function why(cause: Cause.Cause<unknown>): string {
  const failure = Option.getOrUndefined(Cause.findErrorOption(cause));
  if (failure === undefined) {
    return Cause.pretty(cause).slice(0, 300);
  }
  try {
    return JSON.stringify(failure).slice(0, 300);
  } catch {
    // A value that will not serialise — a cycle, or a BigInt. The cause's own
    // text is all there is left to log.
    return Cause.pretty(cause).slice(0, 300);
  }
}

/**
 * The kept questions left once the answer to one of them is a stored turn.
 *
 * The question that was answered leaves, and the ones said after it move down
 * by the turns that exchange added: an answer stores the question's own turn and
 * the answer's, so a question said after the one it answers has to stay under
 * both of them rather than reading between them.
 */
function withoutAnswered(
  kept: readonly Displaced[],
  answeredFrom: string | null,
  addedTurns: number
): readonly Displaced[] {
  if (answeredFrom === null) {
    return kept;
  }
  const answeredIndex = kept.findIndex(one => one.id === answeredFrom);
  const answered = kept[answeredIndex];
  if (answered === undefined) {
    return kept;
  }
  return kept.flatMap((one, index) => {
    if (index === answeredIndex) {
      return [];
    }
    return [
      index > answeredIndex && one.afterTurns >= answered.afterTurns
        ? { ...one, afterTurns: one.afterTurns + addedTurns }
        : one,
    ];
  });
}

/**
 * The kept questions and the slot record an open should draw, given what the
 * store actually holds.
 *
 * A question asked again leaves two records while its answer is on its way: the
 * slot's, and the kept one its bubble is drawn from. When the answer lands the
 * kept record goes first and the slot's second, so a write that was refused — or
 * a process that stopped between them — can leave either record behind. A stored
 * turn with that question's words is what says the answer landed, so both of its
 * records are stale and the open drops them rather than drawing a failed bubble
 * beside the answer.
 *
 * The match is anchored where the question was asked: an answer is a question
 * turn after the turns the conversation already held, and it is the newest one,
 * because a retry is always the newest ask. That is what tells a repeat of the
 * same words from the attempt that was answered earlier — and it is why a turn
 * of tool results, which is stored as a user turn with no text, is not a
 * question.
 */
function settledRecords(turns: readonly Turn[], asked: Asked | null, kept: readonly Displaced[]) {
  const from = asked?.from;
  if (asked == null || from == null) {
    return { asked, kept };
  }
  const named = kept.find(one => one.id === from);
  const anchor = Math.max(named?.afterTurns ?? 0, asked.after ?? 0);
  const newest = newestQuestionTurn(turns);
  const answered =
    newest >= anchor && says(turns[newest], { text: asked.text, images: asked.images });
  if (!answered) {
    return { asked, kept };
  }
  return {
    asked: null,
    kept: named === undefined ? kept : kept.filter(one => one.id !== from),
  };
}

/** Where the newest question the conversation holds sits, or -1 when it holds none. */
function newestQuestionTurn(turns: readonly Turn[]): number {
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    const turn = turns[index];
    if (turn?.role === 'user' && asksSomething(turn)) {
      return index;
    }
  }
  return -1;
}

/** Whether a user turn is a question rather than what the tools answered with. */
function asksSomething(turn: Turn): boolean {
  return turn.parts.some(part => part.kind === 'text' || part.kind === 'image');
}

/** Whether a stored turn is that question: the same words and the same pictures. */
function says(turn: Turn | undefined, question: Question): boolean {
  if (turn?.role !== 'user') {
    return false;
  }
  const text = turn.parts.flatMap(part => (part.kind === 'text' ? [part.body] : [])).join('');
  if (text !== question.text) {
    return false;
  }
  const pictures = turn.parts.flatMap(part =>
    part.kind === 'image' ? [`${part.media}:${part.body}`] : []
  );
  const asked = question.images.map(image => `${image.media}:${image.data}`);
  return pictures.length === asked.length && pictures.every((one, index) => one === asked[index]);
}

/**
 * What is true once an answer has ended. A failure carries a reason for the log
 * and the key of the fixed copy the screen shows.
 *
 * The turns come from the session rather than from what was streamed: the store
 * holds what was written, and a question that failed was never written. That
 * question stays remembered, which is what offers the Retry, and so do the
 * words its answer had reached before it failed, as they do after a Stop.
 */
async function settle(
  sessionId: string,
  runtime: ChatRuntime,
  failure: { readonly reason: string; readonly key: string } | null
): Promise<void> {
  const chat = chats.get(sessionId);
  if (chat === undefined) {
    return;
  }
  const turns = await runtime.runPromise(chat.handle.history);
  await countCall(sessionId, chat, { total: await runtime.runPromise(chat.handle.usageByModel) });
  const failed = failure?.reason ?? null;
  /* The kept question this attempt asked again, if it was one: an answer to it
     is now a stored turn, so its kept bubble goes rather than standing beside
     the answer as a failure that never happened. A failed attempt keeps it, and
     that bubble is where the failure is shown. */
  const held = snapshotOf(sessionId);
  const answeredFrom = failed === null ? held.askedFrom : null;
  const kept = withoutAnswered(
    held.displaced,
    answeredFrom,
    Math.max(0, turns.length - held.turns.length)
  );
  if (failure !== null) {
    await keepAskedFailure(sessionId, failure.key);
  } else if (kept !== held.displaced) {
    /* The list is written before the slot's record goes: a refused write leaves
       both records, and an open folds the pair into the one bubble it already
       drew. Dropping the slot first would leave the answered question with no
       way back, drawn beside the answer for good. */
    try {
      await replaceKept(sessionId, kept);
      await forgetAsked(sessionId);
    } catch {
      /* The written list still counts the answered question, and the slot's
         record still names it, so an open folds the two into the bubble it
         drew. The next write of the list leaves one record behind. */
    }
  } else {
    await forgetAsked(sessionId);
  }
  chat.answering = undefined;
  if (failure !== null) {
    /* A failed exchange ends without `halt`: it can fail between two tool rounds
       — the model became unavailable while its tools ran — and the round left
       waiting can never be answered. It is released here, or every other chat
       on that model is refused until this one asks again. */
    await releaseNativeModelRound(sessionId);
  }
  change(sessionId, {
    turns,
    answering: [],
    status: 'idle',
    asked: failed === null ? null : held.asked,
    askedImages: failed === null ? [] : held.askedImages,
    askedModel: failed === null ? null : held.askedModel,
    askedFrom: failed === null ? null : held.askedFrom,
    askedAnswer: null,
    displaced: kept,
    failed,
    failureKey: failure?.key ?? null,
  });
  if (failure !== null) {
    /* In the same tick as the change above, so the screen never draws the
       question without the words it had already shown. */
    await keepPartialAnswer(sessionId, held.answering);
  }
  /* The line moves only when the answer landed. A question that failed keeps
     its Retry, and asking the next one would take the place that Retry hangs
     off — so what is waiting stays waiting until the person deals with it. A
     tool-set change made while the answer was arriving is different: it is
     applied either way, because the answer is no longer arriving. */
  await drain(sessionId, chat, failed !== null);
}

/**
 * Applies what was left while the answer was arriving: a tool-set change, then
 * the next question the person asked.
 *
 * They typed the question while the last answer was arriving, so it was never a
 * draft they could go back and change: it is a question they asked, and it is
 * asked as soon as the session is free. A question that failed keeps its Retry,
 * so only a question whose answer landed is asked here.
 */
async function drain(sessionId: string, chat: Chat, failed: boolean): Promise<void> {
  /* The chat was let go while it was still answering: it has left the live
     ones and its scope is closing. There is nothing left to move or to ask, and
     asking would wait on that close from inside the answer it is interrupting. */
  if (chat.closing) {
    chat.tools = { kind: 'none' };
    chat.waiting.length = 0;
    return;
  }
  let current = sessionId;
  if (chat.tools.kind === 'pending') {
    /* The names are computed from the switches as they stand now, so a choice
       made while the answer was arriving — the Kilo switch, a Retry, or the
       settings group switch — all land on the same recomputation. The intent is
       cleared only once the move lands, and on the chat the move installed. */
    try {
      /* Inside the chat's turn, and skippable: a close that is interrupting this
         very answer holds that turn, so a move queued behind it would wait on
         the close that waits on the answer's settle. The close opens the gate
         first, which is what keeps a close from deadlocking on itself. */
      const from = current;
      const moved = await runTurn(from, { skippable: true }, async () => {
        const landed = resolveSessionId(from);
        const live = chats.get(landed);
        if (live === undefined || live.closing) {
          return landed;
        }
        const consumed = live.tools;
        try {
          const result = await ontoTools(landed, live);
          const installed = chats.get(result);
          if (
            installed?.tools.kind === 'pending' &&
            consumed.kind === 'pending' &&
            installed.tools.seq === consumed.seq
          ) {
            installed.tools = { kind: 'none' };
          }
          settleFlagApplications(result, 'current');
          return result;
        } catch (error) {
          settleFlagApplications(resolveSessionId(landed), 'behind');
          throw error;
        }
      });
      current = moved ?? snapshotOf(from).sessionId;
      if (!failed) {
        change(current, { failed: null, failureKey: null });
      }
    } catch (error) {
      /* A backend can change while its answer arrives. Keep the tool change
         and the whole line for an explicit retry or a new, valid target. */
      current = snapshotOf(current).sessionId;
      change(current, {
        failed: reason(error),
        failureKey: backendFailureKey(error, snapshotOf(current).model),
      });
      return;
    }
  }
  if (failed) {
    return;
  }
  const next = chat.waiting.shift();
  if (next === undefined) {
    return;
  }
  change(current, { waiting: questionsIn(chat.waiting) });
  await runTurn(current, { skippable: false }, () =>
    askInTurn(
      current,
      {
        text: next.text,
        images: next.images,
        model: next.model,
        effort: next.effort,
        from: next.from,
      },
      false
    )
  );
}

/** What a chat can be moved onto: another model, effort or tool set, or several. */
type Onto = {
  readonly model?: string;
  /** Null clears the effort, so the session asks with the model's default. */
  readonly effort?: Effort | null;
  readonly tools?: readonly string[];
};

/**
 * Moves the chat onto another model or another tool set, and answers with the
 * session to carry on with.
 *
 * The old session goes: the copy holds every turn of it, and two rows for one
 * conversation is a list that lies. What a copy cannot carry is the thinking,
 * which is signed by the model that made it — that rule is the SDK's, and this
 * only asks for the move. A tool set is not a model, so moving onto other tools
 * keeps the thinking.
 *
 * The chat may not be open yet: a stored session whose names no longer resolve
 * is moved by reopening it, and there is no live session to close or record.
 *
 * A move onto another model keeps the tools the session was stored with, and
 * those can be names the registry has since dropped — a Kilo MCP call that did
 * not reach the server clears them — so the copy falls back to the names it
 * holds now rather than reporting the send as failed.
 */
async function onto(place: ChatPlace, sessionId: string, move: Onto): Promise<string> {
  if (!(await belongsToPlace(place, sessionId))) {
    throw new Error('the chat does not belong to this place');
  }
  const chat = chats.get(sessionId);
  const held = snapshotOf(sessionId);
  const model = move.model === undefined || move.model === '' ? held.model : move.model;
  const effort = move.effort === undefined ? held.effort : move.effort;
  const wanted: Onto = {
    ...(model === held.model ? {} : { model }),
    ...(effort === held.effort ? {} : { effort }),
    ...(move.tools === undefined ? {} : { tools: move.tools }),
  };
  if (wanted.model === undefined && wanted.effort === undefined && wanted.tools === undefined) {
    return sessionId;
  }
  invalidateToolComparisonsForSession(sessionId);
  const runtime = await runtimeFor(chat ?? place);
  const { handle, scope, binding } = await cloneOnto(runtime, sessionId, {
    move: wanted,
    organizationId: organizationIdOf(place.org),
    model,
  });
  invalidateToolComparisonsForSession(handle.id);
  const database = await open();
  /* Read before the first durable write: a copy whose history cannot be read
     costs the copy and nothing else, so the copy is given back here rather than
     moved halfway onto the chat. */
  const turns = await runtime.runPromise(handle.history).catch(async (error: unknown) => {
    await bestEffort(() => runtime.runPromise(Scope.close(scope, Exit.void)));
    /* The copy wrote its rows as the clone was made, and no row of the list
       names it, so nothing else ever reaches them: a sign-out that wipes the
       chats list would leave a copy of the conversation behind. */
    await bestEffort(async () => {
      await deleteChat(database, handle.id);
    });
    throw error;
  });
  /* Each restore that puts the session the chat stays on back as it was,
     registered before its forward step runs, so a step refused halfway is
     repaired too. */
  const restores: (() => Promise<void>)[] = [];
  const carry = async (restore: () => Promise<void>, on: () => Promise<void>) => {
    restores.push(restore);
    await on();
  };
  try {
    /* Every preference write and move below belongs to neither session's
       previous tool comparison; a failure rolls these back through writes of
       their own, so both ids are invalidated before and after the rollback. */
    invalidateToolComparisonsForSession(sessionId);
    invalidateToolComparisonsForSession(handle.id);
    /* What the session the chat stays on held before the first record moved.
       The moves are not atomic — each removes from the source and then writes
       the destination — so a half-applied step is undone by putting this back
       rather than by moving the copy's records in reverse. That reverse is what
       the moves do without it: the source's value is gone by the time the undo
       runs, so the move back carries the copy's and the person's explicit
       choice is lost. Read inside the guard because it can fail, and a copy
       left running with nothing reaching it is a session nobody can end. */
    const [askedBefore, keptBefore, nameBefore, mcpBefore, webSearchBefore] = await Promise.all([
      askedIn(sessionId),
      keptIn(sessionId),
      firstQuestionIn(sessionId),
      mcpChoiceFor(sessionId),
      webSearchChoiceFor(sessionId),
    ]);
    await carry(
      async () => {
        await forgetQuestions(sessionId);
        if (askedBefore !== null) {
          await rememberAsked(sessionId, askedBefore);
        }
        if (keptBefore.length > 0) {
          await replaceKept(sessionId, keptBefore);
        }
        if (nameBefore !== null) {
          await rememberFirstQuestion(sessionId, nameBefore);
        }
      },
      () => moveQuestions(sessionId, handle.id)
    );
    await carry(
      async () => {
        if (mcpBefore === null) {
          await forgetMcpEnabled([sessionId]);
          return;
        }
        await persistMcpEnabled(sessionId, mcpBefore);
      },
      () => moveMcpEnabled(sessionId, handle.id)
    );
    await carry(
      async () => {
        if (webSearchBefore === null) {
          await forgetWebSearchEnabled([sessionId]);
          return;
        }
        await persistWebSearchEnabled(sessionId, webSearchBefore);
      },
      () => moveWebSearchEnabled(sessionId, handle.id)
    );
    /* The row is the last durable write, and nothing between it and the map can
       throw, so a failure elsewhere never leaves the row naming a session the
       map does not hold. */
    moveChat(database, { from: sessionId, to: handle.id, at: Date.now() });
    /* The replacement chat starts with no live answer: stop the old attempt's
       commit window and drop what it had buffered, or its timer outlives the
       chat it would publish for. */
    if (chat?.answer !== undefined) {
      const live = chat.answer;
      clearAnswerTimer(live);
      live.pending = [];
      live.pendingChars = 0;
      chat.answer = undefined;
    }
    chats.delete(sessionId);
    chats.set(
      handle.id,
      chat === undefined
        ? {
            handle,
            scope,
            gate: binding.gate,
            searches: binding.searches,
            answering: undefined,
            answer: undefined,
            waiting: [],
            revocations: binding.revocations,
            tools: { kind: 'none' },
            counted: new Map(),
            closing: false,
            ...place,
          }
        : {
            ...chat,
            handle,
            scope,
            gate: binding.gate,
            searches: binding.searches,
            answering: undefined,
            answer: undefined,
            revocations: binding.revocations,
            counted: new Map(),
            closing: false,
          }
    );
  } catch (error) {
    invalidateToolComparisonsForSession(sessionId);
    invalidateToolComparisonsForSession(handle.id);
    /* The copy is live and nothing reaches it: its scope closes first, so the
       store writes down what it still holds, and only then is the row under it
       deleted. What moved off the source goes back before the copy is cleaned
       up, because the copy may hold records the source no longer does. */
    await bestEffort(() => runtime.runPromise(Scope.close(scope, Exit.void)));
    for (const restore of restores) {
      // eslint-disable-next-line no-await-in-loop -- the records go back one at a time: they share one database and no lock
      await bestEffort(restore);
    }
    invalidateToolComparisonsForSession(sessionId);
    invalidateToolComparisonsForSession(handle.id);
    await bestEffort(() => forgetQuestions(handle.id));
    await bestEffort(() => forgetMcpEnabled([handle.id]));
    await bestEffort(() => forgetWebSearchEnabled([handle.id]));
    await bestEffort(async () => {
      await deleteChat(database, handle.id);
    });
    throw error;
  }
  /* The record describes the session the chat is now, and the move changed its
     effort: carrying the one it moved off would make the details sheet report
     the effort of a session the conversation is no longer on. */
  change(handle.id, {
    ...held,
    sessionId: handle.id,
    model,
    effort,
    // The composer selection was chosen for the session the chat left; the
    // moved session shows and sends its own resolved target.
    selection: null,
    turns,
    record: { ...held.record, effort },
  });
  /* The chat it moved off is left pointing at the one it became, rather than
     forgotten. Whoever asked for the move is not always the screen — a question
     queued on another model moves the chat from inside the registry — so the
     state is what says where the conversation went. It is only the pointer: a
     screen reading the old id resolves to the session that carried on, so the
     transcript is never cleared and no second copy is kept. */
  moveState(sessionId, handle.id);
  if (chat !== undefined) {
    await runtime.runPromise(Scope.close(chat.scope, Exit.void));
  }
  invalidateToolComparisonsForSession(sessionId);
  invalidateToolComparisonsForSession(handle.id);
  await forgetSession(database, sessionId);
  return handle.id;
}

/**
 * What a copy is made of: what to move onto, whose settings defaults to name,
 * and the model it lands on, which decides web search for a chat that never
 * chose.
 */
type Clone = {
  readonly move: Onto;
  readonly organizationId?: string;
  readonly model: string;
};

/**
 * Copies the session onto another model or tool set, on names the registry can
 * still resolve.
 *
 * A copy the caller gives no tools to keeps the ones the session was stored
 * with, and those can be the Kilo MCP tools the registry has since dropped: a
 * call that did not reach the server clears them, so the next move onto another
 * model would fail with `ToolMissingError` and the question would be reported
 * as failed rather than asked. The copy then names what the registry holds now,
 * which is the same fallback an open takes for a stored session whose names no
 * longer resolve.
 */
async function cloneOnto(
  runtime: ChatRuntime,
  sessionId: string,
  clone: Clone
): Promise<{
  readonly handle: SessionHandle;
  readonly scope: Scope.Closeable;
  readonly binding: ChatSessionBinding;
}> {
  const { effort, ...move } = clone.move;
  const wanted: CloneOptions = {
    ...move,
    ...(effort === undefined ? {} : { effort: effort ?? 'default' }),
  };
  const cloned = await openOrMissing(runtime, cloneSession(sessionId, wanted));
  if (cloned.opened) {
    return cloned;
  }
  if (wanted.tools !== undefined) {
    /* The caller named the tools, so a name nothing holds is its own mistake
       rather than a stored set that moved on. */
    throw new Error('the chat was moved onto a tool the registry does not hold');
  }
  const tools = await chatToolNames(clone.organizationId, sessionId, clone.model);
  const again = await openOrMissing(runtime, cloneSession(sessionId, { ...wanted, tools }));
  if (!again.opened) {
    throw new Error('the chat names a tool the registry does not hold');
  }
  return again;
}

/**
 * Whether the names a session was opened with are the ones the switches name
 * now.
 *
 * A session freezes its tools, so this is what the live session still offers.
 * Reading it is how a chat already on the names is told from one that has to
 * move: a switch that changed another server's tools must not rewrite a chat
 * that names none of them, because a rewrite churns the session for nothing.
 */
async function holdsTools(sessionId: string, names: readonly string[]): Promise<boolean> {
  const held = toolsOfSession(await open(), sessionId);
  return (
    held !== null && held.length === names.length && held.every((name, i) => name === names[i])
  );
}

/**
 * The move a chat needs before its next question: onto the model and effort on
 * screen, and onto the names the switches name now.
 *
 * A session freezes its tools, so the list sent to the model is whatever this
 * chat was opened with until it is copied. When the store still holds those
 * names, they are compared with the switches as they stand — even if this chat
 * was not marked when the settings group switch moved — because an unmarked
 * chat would otherwise keep offering settings_set after the person turned it
 * off. A session the store has not written yet is left alone unless it was
 * marked: there are no names to compare, and copying it would churn every
 * first question. One move rather than two, because two would copy the
 * conversation twice and leave two rows for one chat. A chat already on the
 * names keeps its session.
 */
async function ontoForUse(sessionId: string, target: ChatTarget, chat: Chat): Promise<string> {
  const orgId = organizationIdOf(chat.org);
  const orgKey = orgKeyOf(chat.org);
  let consumed: ToolSetIntent = chat.tools;
  let marked = consumed.kind === 'pending';
  let names: readonly string[] = [];
  let stored: readonly string[] = [];
  let knownStored = false;
  let supportsTools = false;
  let settingsEnabled = false;
  let revision = toolComparisonRevision;

  type Resolution =
    | { readonly state: 'stale' }
    | { readonly state: 'closed' }
    | {
        readonly state: 'resolved';
        readonly names: readonly string[];
        readonly stored: readonly string[];
        readonly knownStored: boolean;
      };

  const stillOpen = (): boolean =>
    chats.get(sessionId) === chat && !chat.closing && resolveSessionId(sessionId) === sessionId;

  const resolveOnce = async (): Promise<Resolution> => {
    settingsEnabled = isSettingsToolsEnabled();
    supportsTools = targetSupportsTools(target.model, orgId);
    const cached = cachedToolComparison(
      {
        sessionId,
        chatScope: chat.chatScope,
        orgKey,
        model: target.model,
        supportsTools,
        settingsEnabled,
      },
      chat
    );
    if (cached !== undefined) {
      return {
        state: 'resolved',
        names: cached.names,
        stored: cached.names,
        knownStored: true,
      };
    }
    const resolved = supportsTools ? await chatToolNames(orgId, sessionId, target.model) : [];
    if (!toolComparisonCurrent({ revision, sessionId, chat, orgKey, settingsEnabled })) {
      return stillOpen() ? { state: 'stale' } : { state: 'closed' };
    }
    const database = await open();
    if (!toolComparisonCurrent({ revision, sessionId, chat, orgKey, settingsEnabled })) {
      return stillOpen() ? { state: 'stale' } : { state: 'closed' };
    }
    const read = toolsOfSession(database, sessionId);
    if (!toolComparisonCurrent({ revision, sessionId, chat, orgKey, settingsEnabled })) {
      return stillOpen() ? { state: 'stale' } : { state: 'closed' };
    }
    return read === null
      ? {
          /* The SDK may write the session later, so a null answer is never kept:
             the next send reads again, while this one leaves an unmarked session
             alone exactly as before. */
          state: 'resolved',
          names: resolved,
          stored: [],
          knownStored: false,
        }
      : { state: 'resolved', names: resolved, stored: read, knownStored: true };
  };

  /* Resolve against current state. An invalidation that lands while the
     preferences or SQL query are being read means the comparison this pass
     produced can no longer be used: start again with the new revision. */
  let resolution: Resolution = { state: 'stale' };
  for (;;) {
    revision = toolComparisonRevision;
    consumed = chat.tools;
    marked = consumed.kind === 'pending';
    // eslint-disable-next-line no-await-in-loop -- an invalidation during the read restarts this resolution
    resolution = await resolveOnce();
    if (resolution.state !== 'stale') {
      break;
    }
  }
  if (resolution.state === 'closed') {
    throw new Error('the chat is not open');
  }
  names = resolution.names;
  stored = resolution.stored;
  knownStored = resolution.knownStored;

  const already =
    knownStored && stored.length === names.length && stored.every((name, i) => name === names[i]);
  const tools = already || (!knownStored && !marked) ? undefined : names;
  const moved = await onto(chat, sessionId, {
    ...target,
    ...(tools === undefined ? {} : { tools }),
  });
  const installed = chats.get(moved);
  if (
    installed?.tools.kind === 'pending' &&
    consumed.kind === 'pending' &&
    installed.tools.seq === consumed.seq
  ) {
    installed.tools = { kind: 'none' };
  }
  if (
    moved === sessionId &&
    already &&
    toolComparisonCurrent({ revision, sessionId, chat, orgKey, settingsEnabled })
  ) {
    rememberToolComparison({
      sessionId,
      chatScope: chat.chatScope,
      orgKey,
      model: target.model,
      supportsTools,
      settingsEnabled,
      names,
    });
  }
  return moved;
}

/**
 * Moves the chat onto the tool set its switches name now.
 *
 * A session freezes the tools it offers, so a moved switch is a move onto a
 * session that names what is on now: the Kilo server turned off, a server's
 * enabled flag flipped, or the settings group switch moved. A chat already on
 * those names is left where it is — the switch that moved was not its own.
 */
async function ontoTools(sessionId: string, place: ChatPlace): Promise<string> {
  const { model } = snapshotOf(sessionId);
  const names = targetSupportsTools(model, organizationIdOf(place.org))
    ? await chatToolNames(organizationIdOf(place.org), sessionId, model)
    : [];
  if (await holdsTools(sessionId, names)) {
    return sessionId;
  }
  return onto(place, sessionId, { tools: names });
}

/**
 * Marks every open chat as naming the tool set the switches named before now.
 *
 * A session freezes the tools it was opened with, so flipping the settings
 * group switch, or a server's enabled flag, changes what the next session would
 * name and nothing about the one on screen. Marking is what makes the list sent
 * to the model move with the switch: each marked chat is moved onto the names
 * computed now at its next use — when a question is asked, or when the answer
 * it was arriving with settles.
 *
 * Nothing is moved here, and that is the bound. A chat stays open after its
 * screen closes, so the chats in this map are every chat visited in the run;
 * moving them all on one tap would copy each of them, and a switch that moved
 * one thing would pay for every chat ever opened. What is paid instead is the
 * chats a person actually uses, and a chat already on the names is not copied
 * even then.
 */
export async function refreshChatTools(): Promise<void> {
  invalidateToolComparisons();
  for (const chat of chats.values()) {
    chat.tools = pendingToolsChange();
  }
  /* The marking is synchronous, and that is the point: the tap moves nothing.
     The promise is what lets the sheet await the tap finishing before it
     closes. */
  await Promise.resolve();
}

/** One flag's field on a chat, chosen by name so a change stays typed. */
function readFlagOf(flag: ChatFlagName, sessionId: string): ChatFlag {
  return flag === 'webSearch' ? snapshotOf(sessionId).webSearch : snapshotOf(sessionId).kiloTools;
}

/** Writes one flag's field, the counterpart of `readFlagOf`. */
function writeFlagOf(flag: ChatFlagName, sessionId: string, value: ChatFlag): void {
  change(sessionId, flag === 'webSearch' ? { webSearch: value } : { kiloTools: value });
}

function settleFlagApplications(sessionId: string, application: 'current' | 'behind'): void {
  const { webSearch, kiloTools } = snapshotOf(sessionId);
  change(sessionId, {
    webSearch: chatFlagMoving(webSearch) ? flagApplication(webSearch, application) : webSearch,
    kiloTools: chatFlagMoving(kiloTools) ? flagApplication(kiloTools, application) : kiloTools,
  });
}

/**
 * Moves the chat onto the tool set its saved choice names.
 *
 * The choice is on disk before this runs, so a failure here is only this
 * session lagging: the flag stays saved and reports `behind`, and the retry is
 * its recovery.
 */
async function applyFlag(
  flag: ChatFlagName,
  sessionId: string,
  context: { readonly place: ChatPlace; readonly signal: AbortSignal }
): Promise<ChatFlagApplication> {
  const { place, signal } = context;
  checkFlagAccount(signal);
  const id = snapshotOf(sessionId).sessionId;
  const chat = chats.get(id);
  invalidateToolComparisonsForSession(id);
  /* Enabling a chat that never discovered tools must reach the server first. */
  if (
    flag === 'kiloTools' &&
    chat !== undefined &&
    KILO_MCP_URL !== undefined &&
    (await mcpEnabledFor(id))
  ) {
    await withToolComparisonInvalidation(() => ensureKiloMcp(chat, 'automatic'));
  }
  checkFlagAccount(signal);
  if (chat?.answering !== undefined) {
    /* Never under an answer: the tool set would change between two rounds of
       one question. The settle applies it. */
    invalidateToolComparisonsForSession(id);
    chat.tools = pendingToolsChange();
    return 'moving';
  }
  await ontoTools(id, place);
  return 'current';
}

/**
 * Turns one chat flag on or off, persist and apply as one operation of the chat.
 *
 * Runs as the chat's turn, so nothing else touches this conversation — not
 * another tap, not the other flag, not the move a tap causes — between the
 * choice being written and the session being moved onto it. Publishes each
 * step: the tap shows at once, the saved choice replaces it when the write
 * lands, and `application` reports whether the session followed.
 *
 * Rejects only when the choice was not saved (the flag is left `refused`). A
 * move that fails after the save leaves the flag `saved`/`behind` and resolves:
 * the choice is the person's and the store holds it, so only the session lags,
 * and `retryChatFlag` is its recovery.
 */
export async function setChatFlag(options: {
  readonly sessionId: string;
  /** Where the chat belongs; null when no place is signed in, which skips the move. */
  readonly place: ChatPlace | null;
  readonly flag: ChatFlagName;
  readonly next: boolean;
}): Promise<void> {
  const { sessionId, place, flag, next } = options;
  const signal = flagAccount.signal;
  await runTurn(sessionId, { skippable: true, flag: true }, async () => {
    if (!isFlagAccountActive(signal)) {
      return;
    }
    /* Resolved inside the turn rather than at the call: a chat that moved while
       this waited is the one the choice belongs to. */
    const id = resolveSessionId(sessionId);
    if (place !== null && !(await belongsToPlace(place, id))) {
      return;
    }
    if (!isFlagAccountActive(signal)) {
      return;
    }
    invalidateToolComparisonsForSession(id);
    writeFlagOf(flag, id, flagPicked(readFlagOf(flag, id), next));
    if (!next) {
      notifyToolRevoked(id, flag);
    }
    try {
      await Effect.runPromise(
        Effect.promise(() =>
          flag === 'webSearch'
            ? persistWebSearchEnabled(id, next, signal)
            : persistMcpEnabled(id, next, signal)
        ),
        { signal }
      );
    } catch (error) {
      if (!isFlagAccountActive(signal)) {
        return;
      }
      /* The write was refused: the switch goes back to the stored choice and
         the tap is reported. */
      invalidateToolComparisonsForSession(id);
      writeFlagOf(flag, id, flagRefused(readFlagOf(flag, id)));
      throw error;
    }
    if (!isFlagAccountActive(signal)) {
      return;
    }
    writeFlagOf(flag, id, flagPersisted(readFlagOf(flag, id), next));
    if (place === null) {
      writeFlagOf(flag, id, flagApplication(readFlagOf(flag, id), 'current'));
      return;
    }
    let application: ChatFlagApplication = 'current';
    try {
      application = await applyFlag(flag, id, { place, signal });
    } catch {
      if (!isFlagAccountActive(signal)) {
        return;
      }
      /* Saved, but this session is not on it. */
      application = 'behind';
    }
    if (!isFlagAccountActive(signal)) {
      return;
    }
    /* The move renamed the chat, and the flag travelled with its state. */
    const landed = resolveSessionId(id);
    writeFlagOf(flag, landed, flagApplication(readFlagOf(flag, landed), application));
  });
}

/** Applies a saved choice to the live session again, after a move that failed. */
export async function retryChatFlag(options: {
  readonly sessionId: string;
  readonly place: ChatPlace | null;
  readonly flag: ChatFlagName;
}): Promise<void> {
  const { sessionId, place, flag } = options;
  const signal = flagAccount.signal;
  await runTurn(sessionId, { skippable: true, flag: true }, async () => {
    if (!isFlagAccountActive(signal)) {
      return;
    }
    const id = resolveSessionId(sessionId);
    if (place === null || !chatFlagBehind(readFlagOf(flag, id))) {
      return;
    }
    if (!(await belongsToPlace(place, id))) {
      return;
    }
    if (!isFlagAccountActive(signal)) {
      return;
    }
    writeFlagOf(flag, id, flagApplication(readFlagOf(flag, id), 'moving'));
    let application: ChatFlagApplication = 'current';
    try {
      application = await applyFlag(flag, id, { place, signal });
    } catch {
      if (!isFlagAccountActive(signal)) {
        return;
      }
      application = 'behind';
    }
    if (!isFlagAccountActive(signal)) {
      return;
    }
    const landed = resolveSessionId(id);
    writeFlagOf(flag, landed, flagApplication(readFlagOf(flag, landed), application));
  });
}

/** The phases that still owe a read of the stored choice. */
const awaitingRead = (flag: ChatFlag): boolean => flag.kind === 'reading' || flag.kind === 'unread';

/** A stored choice, or the fact that reading it failed. */
type ReadChoice = { readonly ok: true; readonly choice: boolean | null } | { readonly ok: false };

async function readChoice(read: () => Promise<boolean | null>): Promise<ReadChoice> {
  try {
    return { ok: true, choice: await read() };
  } catch {
    return { ok: false };
  }
}

/** A flag whose read settled: the stored choice, or `unread` when it failed. */
function readFlag(flag: ChatFlag, read: ReadChoice): ChatFlag {
  if (!awaitingRead(flag)) {
    return flag;
  }
  if (!read.ok) {
    return { kind: 'unread' };
  }
  return { kind: 'saved', choice: read.choice, application: 'current' };
}

/**
 * Reads both stored choices once, for a chat whose flags are `reading`/`unread`.
 *
 * Called inside the turn an open holds, which is what makes the read safe: a
 * tap that was enqueued before it has already written, so the read is skipped
 * rather than putting the stored value over the tap, and a tap enqueued after it
 * runs behind the read.
 */
async function ensureFlags(sessionId: string): Promise<void> {
  const id = resolveSessionId(sessionId);
  const held = snapshotOf(id);
  const wantWeb = awaitingRead(held.webSearch);
  const wantKilo = awaitingRead(held.kiloTools);
  if (!wantWeb && !wantKilo) {
    return;
  }
  const [web, kilo] = await Promise.all([
    wantWeb ? readChoice(() => webSearchChoiceFor(id)) : null,
    wantKilo ? readChoice(() => mcpChoiceFor(id)) : null,
  ]);
  if (web !== null) {
    change(id, { webSearch: readFlag(snapshotOf(id).webSearch, web) });
  }
  if (kilo !== null) {
    change(id, { kiloTools: readFlag(snapshotOf(id).kiloTools, kilo) });
  }
}

/**
 * Asks the Kilo server again, and moves the chat onto the tools that answered.
 *
 * A Retry is a person asking, so it gets the longer deadline the module keeps
 * for one. The tool set is frozen for the life of a session, so tools that were
 * not there when the chat opened need a session that names them: the chat is
 * moved onto one, the way turning the setting on moves it. A server that still
 * refuses leaves the chat where it is, because the failure is already on screen
 * and a move onto the same tools would only churn the session.
 *
 * A chat that is answering is not moved under the answer, for the same reason
 * the setting is not: the tool set would change between two rounds of one
 * question. The recovered tools are applied when the answer settles, unless the
 * person turned the setting off while it was arriving.
 */
export async function retryKiloMcp(sessionId: string): Promise<void> {
  const current = snapshotOf(sessionId).sessionId;
  const chat = chats.get(current);
  if (chat === undefined) {
    return;
  }
  const state = await withToolComparisonInvalidation(() => ensureKiloMcp(chat, 'retry'));
  if (state.status !== 'ready' || state.tools.length === 0) {
    return;
  }
  await runTurn(current, { skippable: true }, async () => {
    const landed = resolveSessionId(current);
    const live = chats.get(landed);
    if (live === undefined || live.closing) {
      return;
    }
    if (live.answering !== undefined) {
      invalidateToolComparisonsForSession(landed);
      live.tools = pendingToolsChange();
      return;
    }
    await ontoTools(landed, live);
  });
}

/**
 * Stops the answer that is arriving.
 *
 * Interrupting the reading aborts the request, so the provider stops sending.
 * The question stays remembered, with the words the answer had reached under
 * it: the person is left with what they asked, what they already read, and a
 * Retry, rather than with a message that vanished.
 *
 * What the session counted before the Stop is billed, so it is counted now, as
 * a failed answer's is in `settle`: a summary, or a round whose end the reading
 * had not passed on yet. The round the Stop cut off reported no usage, so it
 * adds nothing.
 */
export async function stopChat(sessionId: string): Promise<void> {
  const current = resolveSessionId(sessionId);
  const chat = chats.get(current);
  if (chat === undefined) {
    return;
  }
  const stopped = await halt(current, chat);
  if (stopped !== null) {
    await keepPartialAnswer(current, stopped);
    const runtime = await runtimeFor(chat);
    await countCall(current, chat, { total: await runtime.runPromise(chat.handle.usageByModel) });
    await drain(current, chat, false);
  }
}

/**
 * Keeps the words an answer had reached when it was stopped or failed, beside
 * the question it answers.
 *
 * They go on screen first, so a refused write costs only a restart. Only the
 * words are kept: a tool call the end cut off has no result to show, and the
 * reasoning is folded away on screen already.
 */
async function keepPartialAnswer(sessionId: string, parts: readonly Part[]): Promise<void> {
  const answer = parts
    .flatMap(part => (part.type === 'text' && part.text.trim() !== '' ? [part.text] : []))
    .join('\n\n');
  if (answer === '') {
    return;
  }
  change(sessionId, { askedAnswer: answer });
  try {
    await recordAskedAnswer(sessionId, answer);
  } catch {
    /* The words stay on screen for as long as this chat is open. */
  }
}

/**
 * Interrupts the answer arriving, and answers with what of it was on screen,
 * or null when no answer was arriving.
 *
 * Interrupting the reading aborts the request, so the provider stops sending.
 * It is deliberately only the interrupt: a chat being stopped goes on to keep
 * what arrived and ask what is waiting, and a chat being closed does neither.
 */
async function halt(sessionId: string, chat: Chat): Promise<readonly Part[] | null> {
  if (chat.answering === undefined) {
    return null;
  }
  const runtime = await runtimeFor(chat);
  const buffer = chat.answer;
  await runtime.runPromise(Fiber.interrupt(chat.answering));
  chat.answering = undefined;
  /* Fragments still inside the commit window arrived before the Stop: reduce
     and keep them with the words already on screen. */
  const arrived =
    buffer === undefined ? snapshotOf(sessionId).answering : flushAnswer(chat, buffer);
  if (buffer !== undefined) {
    clearAnswerTimer(buffer);
    if (chat.answer === buffer) {
      chat.answer = undefined;
    }
  }
  change(sessionId, { status: 'idle', answering: [] });
  /* An answer interrupted while its tools ran leaves an on-device generation
     waiting for results nothing will supply. It is released here, the one place
     Stop, a close, a deletion and a sign-out all pass through. */
  await releaseNativeModelRound(sessionId);
  return arrived;
}

/**
 * Ends one chat's session and forgets it. Closing the scope is what tells the
 * store to write down whatever it still holds.
 *
 * The chat is dropped from the live ones first, because that close can fail:
 * the store writes the conversation as the scope closes, and a database that is
 * full or already shut refuses. Whatever is left of the attempt is then not
 * something the registry answers with.
 *
 * Every caller runs this as the chat's one operation at a time, so an open
 * queued behind it installs its session after this has finished rather than
 * under a close that would then forget it.
 */
async function endChat(sessionId: string, chat: Chat): Promise<void> {
  chat.closing = true;
  chats.delete(sessionId);
  invalidateToolComparisonsForSession(sessionId);
  /* A move queued behind this close would wait for the turn this close holds,
     so its gate is opened first: it resolves without running, the answer's
     settle finishes, and the interrupt returns. Without this the close waits on
     a turn only it can release. */
  skipWaitingTurns(sessionId);
  await halt(sessionId, chat);
  clearRevocations(chat);
  /* Whatever was still waiting goes with the chat. Asking it now would open a
     round on a session whose scope is closing under it. */
  chat.waiting.length = 0;
  const runtime = await runtimeFor(chat);
  try {
    await runtime.runPromise(Scope.close(chat.scope, Exit.void));
  } finally {
    /* The chat has left the live ones, and nothing reaches this again: a queue
       or a state left behind would never be retired. A refused close still
       reports itself; what it forgot is not the caller's to see. */
    invalidateToolComparisonsForSession(sessionId);
    forgetTurn(sessionId);
    forgetState(sessionId);
  }
}

/**
 * Ends a chat, whether it is being deleted or the account is going.
 *
 * The id may be one a chat moved off — a route or a list row can still name it.
 * It resolves to the chat that carried on, or releasing it would leave that
 * chat running and the old id pointing at one nobody ended.
 */
export async function releaseChat(sessionId: string): Promise<void> {
  await runTurn(sessionId, { skippable: false }, async () => {
    const current = resolveSessionId(sessionId);
    invalidateToolComparisonsForSession(current);
    const chat = chats.get(current);
    if (chat === undefined) {
      /* Deleting a chat that was never opened still has a state subscribed by
         the row that was tapped, so it is forgotten here too. */
      forgetTurn(current);
      forgetState(current);
      return;
    }
    await endChat(current, chat);
  });
}

/**
 * Ends every chat, which is what signing out does before the wipe.
 *
 * Each chat and each runtime is let go on its own, because sign-out runs what
 * comes next: a store that refuses one close must not leave every later chat
 * live, nor the runtimes undisposed, nor reach the caller as a failed sign-out
 * that never wipes the chats — the sessions the wipe is meant to outlive.
 */
async function closeAccountChats(): Promise<void> {
  invalidateToolComparisons();
  for (const sessionId of chats.keys()) {
    try {
      // eslint-disable-next-line no-await-in-loop -- one scope closes after another: the store has no lock, and two closes at once would write over each other
      await releaseChat(sessionId);
    } catch (error) {
      // eslint-disable-next-line no-console -- sign-out runs with no screen left to report a refused close on
      console.warn(`[chats] ${sessionId} could not be closed: ${reason(error)}`);
    }
  }
  /* A chat with a queued flag write but no live session is drained too: the
     preferences are deleted after this returns, and a write that landed after
     that would restore a choice the sign-out just removed. */
  for (const sessionId of chatTurns.keys()) {
    try {
      // eslint-disable-next-line no-await-in-loop -- each chat's queue finishes before the next is waited on: their writes share one database
      await releaseChat(sessionId);
    } catch (error) {
      // eslint-disable-next-line no-console -- sign-out runs with no screen left to report a refused close on
      console.warn(`[chats] ${sessionId} could not be closed: ${reason(error)}`);
    }
  }
  for (const runtime of runtimes.values()) {
    try {
      // eslint-disable-next-line no-await-in-loop -- close each runtime after all of its sessions
      await runtime.dispose();
    } catch (error) {
      // eslint-disable-next-line no-console -- sign-out runs with no screen left to report a refused dispose on
      console.warn(`[chats] a runtime could not be disposed: ${reason(error)}`);
    }
  }
  invalidateToolComparisons();
  runtimes.clear();
}

export async function releaseEveryChat(): Promise<void> {
  if (releasingChats !== undefined) {
    await releasingChats;
    return;
  }
  flagAccount.abort();
  for (const turn of chatTurns.values()) {
    for (const ticket of turn.waiting) {
      if (ticket.flag) {
        ticket.skip();
      }
    }
  }
  releasingChats = closeAccountChats();
  try {
    await releasingChats;
  } finally {
    flagAccount = new AbortController();
    releasingChats = undefined;
  }
}
