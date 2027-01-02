/* eslint-disable max-lines -- the registry suite pins one question at a time, the moves onto another model or tool set, and the MCP discovery around an open on one fake SDK harness. */
import { type ModelEvent, type ModelUsage, type PartDraft, type Turn } from '@kilocode/harness-sdk';
import type * as HarnessCore from '@kilocode/harness-sdk/core';
import type * as AnswerPartsModule from './answer-parts';
import { Cause, Effect, Layer, Queue, Stream } from 'effect';
import { type StoredChatBackend } from './backend-store';
import { backendTargetId, CREDITS_FAILURE_KEY } from './backend-target';
import { asMessages } from './turns';
import { chatFlagBehind, type ChatFlagName } from './chat-flag';
import { type ChatToolGate, chatToolGate } from './chat-tool-gate';
import { type QuestionSearchBudget, questionSearches } from './web-search-budget';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';

/**
 * The line a chat keeps.
 *
 * The composer stays open while the model works, so a person can ask twice
 * before the first answer lands. What that costs — a second read of one
 * session, a question asked on a model the person had already changed, a
 * question asked of a session that is closing — is what these cover. The SDK
 * is faked because none of it is about the SDK: it is about what this app does
 * with one question at a time. The Kilo MCP connection is faked for the same
 * reason: what is under test is what the registry does around a discovery, not
 * the discovery.
 */

type Asked = {
  readonly sessionId: string;
  readonly text: string;
  /** What was asked, when it was more than words. */
  readonly parts?: readonly PartDraft[];
};

const asked: Asked[] = [];
/** What the session was opened with, so the tools it offers can be read back. */
let openedWith: { readonly tools?: readonly string[] } | undefined = undefined;
/** What a clone was moved onto, so the tool set it names can be read back. */
let clonedWith:
  | { readonly tools?: readonly string[]; readonly model?: string; readonly effort?: string }
  | undefined = undefined;
/** How many moves this run has made: a clone is always a session of its own. */
let clonesMade = 0;
/** The effort the store says a session was opened with. */
let storedEffort: string | null = null;
/** The model the store says a session was opened with, defaulting to the Kilo one. */
let storedModel: string | null = null;
/**
 * What the store says a session was opened with, so a chat already on the names
 * can be told from one that has to move. Null is a session nothing wrote.
 */
let storedTools: readonly string[] | null = null;
/** Ends the answer that is arriving, so a test decides when a turn finishes. */
let finish: (() => void) | undefined = undefined;
/** The chat tool gate the answering fiber was given, so a test can inspect it. */
let answeringGate: ChatToolGate | undefined = undefined;
/** The gate and search budget a session received when it opened. */
let sessionGate: ChatToolGate | undefined = undefined;
let sessionSearches: QuestionSearchBudget | undefined = undefined;
/** Whether the gate allowed each tool group before the session id was bound. */
let unboundSessionGate: { readonly webSearch: boolean; readonly kiloTools: boolean } | undefined =
  undefined;
/** The search budget the answering fiber was given. */
let answeringSearches: QuestionSearchBudget | undefined = undefined;
/** Fails the answer that is arriving without a done event, so a test decides when a turn breaks. */
let crash: (() => void) | undefined = undefined;
let emitEvent: ((event: ModelEvent) => void) | undefined = undefined;
let storedHistory: readonly Turn[] | undefined = undefined;
/** A session id whose reopen fails, so the failed-open path can be exercised. */
let failOpenFor: string | undefined = undefined;
/** A session id whose stored tool names no longer resolve, so the mover can be. */
let missingToolsFor: string | undefined = undefined;
/** A session id whose stored names no longer resolve when it is cloned onto. */
let missingCloneFor: string | undefined = undefined;
let failCloneFor: string | undefined = undefined;
/** A session id whose next clone fails, whatever it is cloned onto, once. */
let failCloneOnce: string | undefined = undefined;
/** A session whose history read fails, so the half-open path can be exercised. */
let failHistoryFor: string | undefined = undefined;
/** A session whose nth history read fails, telling a post-move read from the move's own. */
let failHistoryRead: { readonly id: string; readonly read: number } | undefined = undefined;
/** How many times each session's history was read, counted for `failHistoryRead`. */
const historyReads = new Map<string, number>();
/**
 * A session whose scope refuses to close, the way a database that is full or
 * already shut does: the store writes the conversation as the scope closes, and
 * that write is what can fail.
 */
let refuseCloseFor: string | undefined = undefined;
/** A cleanup failure after a move installed its session, before onto returned. */
let failForgetFor: string | undefined = undefined;
let failAnswerFor: string | undefined = undefined;
/** A session whose answer the gateway refuses for the account's balance. */
let creditsFailureFor: string | undefined = undefined;
/** What Kilo's gateway answers when the account cannot pay for the call. */
const PAYMENT_REQUIRED_BODY =
  '{"error":{"message":"Add credits to continue"},"error_type":"usage_limit_exceeded"}';
/**
 * The failure the gateway plugin raises: a status and the body that came with
 * it. The registry reads its fields, and recognises it by type, so the fake
 * wears the prototype of the constructor the module exports. A plain function
 * carries it, which keeps this file to the one class the lint rule allows.
 */
const modelError = vi.hoisted(() => {
  function ModelError(this: { message?: string }) {
    // Only a prototype for `failed()` to wear; nothing constructs one directly.
  }
  return {
    ModelError: ModelError as unknown as new (...args: never[]) => Error,
    failed: (fields: {
      readonly reason: string;
      readonly status?: number;
      readonly cause?: unknown;
    }) =>
      Object.assign(Object.create(ModelError.prototype as object) as Error, {
        name: 'ModelError',
        message: fields.reason,
        ...fields,
      }),
  };
});
/** What one answer costs in the fake, the way the gateway reports a paid call. */
const CALL: ModelUsage = {
  inputTokens: 10,
  outputTokens: 2,
  cacheReadTokens: 90,
  cacheWriteTokens: 0,
  cost: 0.01,
};
/** Each fake session's own total, which starts at zero when the session opens, as the SDK's does. */
const totals = new Map<string, ModelUsage>();
const routedTotals = new Map<string, ReadonlyMap<string, ModelUsage>>();
/** The usage column of the chats table, by session. */
const recorded = vi.hoisted(() => new Map<string, unknown>());
/** Makes the next usage write throw, the way a closed database does. */
const recordFailure = vi.hoisted(() => ({ next: false }));
/** Makes the next record read throw, the way a closed database does. */
const recordReadFailure = vi.hoisted(() => ({ next: false }));
/** The names a stored session was opened with, which must resolve for it to continue. */
let continuesWith: readonly string[] = [];
/** Every session whose scope was closed, so a leaked one can be told from one released. */
const released: string[] = [];
/**
 * Holds a scope's close open, so a test can open the same chat again while the
 * close still runs, which is the moment the ordering is about.
 */
let cloning: Promise<void> | undefined = undefined;
let closing: Promise<void> | undefined = undefined;

/**
 * The Kilo MCP connection, faked the way the plugin is: what is under test is
 * what the registry does around discovery, not the discovery itself.
 */
const mcp = vi.hoisted(() => ({
  tools: [] as { readonly definition: { readonly name: string } }[],
  /** The per-chat setting, absent meaning on. */
  enabled: new Map<string, boolean>(),
  writeGate: undefined as Promise<void> | undefined,
  refuseNextWrite: false,
  ensure: vi.fn(async () => {
    await Promise.resolve();
    return {
      status: 'ready' as const,
      tools: [] as { readonly definition: { readonly name: string } }[],
    };
  }),
}));
const toolReads = vi.hoisted((): { sessionId: string | null; gate: Promise<void> | undefined } => ({
  sessionId: null,
  gate: undefined,
}));
/** Counts the two preference reads and the SQL tool-list query a send resolves tools with. */
const toolWork = vi.hoisted(() => ({ preferenceReads: 0, storedToolReads: 0 }));
/** Listeners the registry registers on discovery state, so a test can simulate a change. */
const watchers = vi.hoisted(() => {
  const held = {
    kilo: new Set<() => void>(),
    remote: new Set<() => void>(),
  };
  return {
    watchKilo: (listener: () => void) => {
      held.kilo.add(listener);
      return () => {
        held.kilo.delete(listener);
      };
    },
    watchRemote: (listener: () => void) => {
      held.remote.add(listener);
      return () => {
        held.remote.delete(listener);
      };
    },
    notifyKilo: () => {
      for (const listener of held.kilo) {
        listener();
      }
    },
    notifyRemote: () => {
      for (const listener of held.remote) {
        listener();
      }
    },
  };
});
const questionRead = vi.hoisted((): { gate: Promise<undefined> | undefined; started: boolean } => ({
  gate: undefined,
  started: false,
}));

vi.mock('./local-models', () => ({ localModelProvider: () => undefined }));
const backendState = vi.hoisted(() => ({ profiles: [] as StoredChatBackend[], failNext: false }));
vi.mock('./backend-store', () => ({
  listChatBackends: () => backendState.profiles,
  waitForChatBackends: async () => {
    await Promise.resolve();
    if (backendState.failNext) {
      backendState.failNext = false;
      throw new Error('the backends could not be read');
    }
  },
}));

/** One stored turn, so a state that still holds turns can be told from an empty one. */
const TURN = {
  id: 'trn_1',
  sessionId: 's1',
  role: 'user',
  parts: [{ id: 'prt_1', kind: 'text', body: 'hi' }],
} as const;

/** The answer to it: an answered question is stored as both turns, not as one. */
const ANSWER = {
  id: 'trn_2',
  sessionId: 's1',
  role: 'assistant',
  parts: [{ id: 'prt_2', kind: 'text', body: 'because' }],
} as const;

const handleFor = (id: string) => {
  totals.set(id, { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 });
  routedTotals.delete(id);
  return {
    id,
    ask: (input: string | readonly PartDraft[]) => {
      const said: Asked =
        typeof input === 'string'
          ? { sessionId: id, text: input }
          : {
              sessionId: id,
              text: input.flatMap(part => (part.kind === 'text' ? [part.body] : [])).join(''),
              parts: input,
            };
      if (failAnswerFor === id) {
        asked.push(said);
        return Stream.fail(new Error('custom answer failed'));
      }
      if (creditsFailureFor === id) {
        asked.push(said);
        return Stream.fail(
          modelError.failed({ reason: 'status', status: 402, cause: PAYMENT_REQUIRED_BODY })
        );
      }
      return Stream.callback<ModelEvent, Error>(queue =>
        Effect.gen(function* mockAnswer() {
          const gate = yield* chatToolGate;
          const searches = yield* questionSearches;
          return yield* Effect.sync(() => {
            answeringGate = gate;
            answeringSearches = searches;
            asked.push(said);
            emitEvent = event => {
              Queue.offerUnsafe(queue, event);
            };
            Queue.offerUnsafe(queue, { kind: 'delta', text: 'ok' });
            finish = () => {
              const held = totals.get(id);
              totals.set(id, {
                inputTokens: (held?.inputTokens ?? 0) + CALL.inputTokens,
                outputTokens: (held?.outputTokens ?? 0) + CALL.outputTokens,
                cacheReadTokens: (held?.cacheReadTokens ?? 0) + CALL.cacheReadTokens,
                cacheWriteTokens: 0,
                cost: (held?.cost ?? 0) + (CALL.cost ?? 0),
              });
              Queue.offerUnsafe(queue, { kind: 'done', usage: CALL, stop: 'end' });
              Queue.endUnsafe(queue);
            };
            crash = () => {
              Queue.failCauseUnsafe(queue, Cause.fail(new Error('the answer failed mid-stream')));
            };
            return Effect.void;
          });
        })
      );
    },
    history: Effect.suspend(() => {
      const read = (historyReads.get(id) ?? 0) + 1;
      historyReads.set(id, read);
      if (failHistoryFor === id || (failHistoryRead?.id === id && failHistoryRead.read === read)) {
        return Effect.fail(new Error('history unreadable'));
      }
      return Effect.succeed(storedHistory ?? [TURN]);
    }),
    usage: Effect.sync(() => totals.get(id)),
    usageByModel: Effect.sync(() => {
      const routed = routedTotals.get(id);
      const total = totals.get(id);
      return (
        routed ?? (total?.cost === undefined ? new Map() : new Map([[snapshotOf(id).model, total]]))
      );
    }),
  };
};

/** Opens a session that is released when the scope holding it closes. */
const openInScope = (id: string) =>
  Effect.gen(function* openSessionContext() {
    sessionGate = yield* chatToolGate;
    sessionSearches = yield* questionSearches;
    unboundSessionGate =
      sessionGate === undefined
        ? undefined
        : {
            webSearch: sessionGate.webSearchEnabled(),
            kiloTools: sessionGate.kiloToolsEnabled(),
          };
    return yield* Effect.acquireRelease(Effect.succeed(handleFor(id)), () =>
      Effect.promise(async () => {
        await closing;
        released.push(id);
        if (refuseCloseFor === id) {
          throw new Error('the conversation could not be written down');
        }
      })
    );
  });

vi.mock('@kilocode/harness-sdk', async () => {
  const { addUsage, isZeroUsage, parseUsage, subtractUsage } = await vi.importActual<
    typeof HarnessCore
  >('@kilocode/harness-sdk/core');
  /** The name a session was stored with that the registry no longer holds. */
  class FakeToolMissingError extends Error {
    constructor() {
      super('the session names a tool the registry does not hold');
      this.name = 'ToolMissingError';
    }
  }
  return {
    addUsage,
    isZeroUsage,
    parseUsage,
    subtractUsage,
    EFFORTS: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const,
    ToolMissingError: FakeToolMissingError,
    // Failure copy is read from the error itself before any model error cause.
    ModelError: modelError.ModelError,
    zeroUsage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    openSession: (options: { readonly tools?: readonly string[] }) => {
      openedWith = options;
      return openInScope('s1');
    },
    continueSession: (id: string) => {
      continued.push(id);
      if (failOpenFor === id) {
        return openInScope(id).pipe(Effect.andThen(Effect.fail(new Error('no such session'))));
      }
      if (missingToolsFor === id) {
        return Effect.fail(new FakeToolMissingError());
      }
      if (continuesWith.some(name => !remote.tools.some(one => one.definition.name === name))) {
        return Effect.fail(new FakeToolMissingError());
      }
      return openInScope(id);
    },
    cloneSession: (
      id: string,
      onto: { readonly tools?: readonly string[]; readonly model?: string } | undefined
    ) => {
      clonedWith = onto;
      if (failCloneFor === id) {
        return Effect.fail(new Error('the session could not be cloned'));
      }
      /* A backend can refuse the copy for any reason; this is that refusal. */
      if (failCloneOnce === id) {
        failCloneOnce = undefined;
        return Effect.fail(new FakeToolMissingError());
      }
      /* A clone that names no tools keeps the stored set, so it is the one that
         fails when the registry no longer holds those names. */
      if (missingCloneFor === id && onto?.tools === undefined) {
        return Effect.fail(new FakeToolMissingError());
      }
      clonesMade += 1;
      const sessionId = `s${clonesMade + 1}`;
      return Effect.promise(async () => {
        await cloning;
      }).pipe(Effect.andThen(openInScope(sessionId)));
    },
  };
});
vi.mock('./layers', () => ({
  chatLayers: () => Layer.empty,
  /* The registry reads the chat's organization to give the settings tools their
     defaults context; the layer itself is replaced above. */
  organizationIdOf: (org: { readonly kind: string; readonly id?: string }) =>
    org.kind === 'organization' ? org.id : undefined,
}));
vi.mock('@/lib/config', () => ({ KILO_MCP_URL: 'https://mcp.example' }));

// The one group switch for the settings tools, so a test can move it and see
// the chat's names follow.
const settingsSwitch = vi.hoisted(() => ({ enabled: true }));
vi.mock('./settings-tools-switch', () => ({
  isSettingsToolsEnabled: () => settingsSwitch.enabled,
}));
// The search itself is proved in its own suite; this one reads the names.
vi.mock('./web-search', () => ({
  WEB_SEARCH_TOOL_NAME: 'web_search',
  webSearchTool: () => ({ definition: { name: 'web_search' }, run: () => undefined }),
}));
vi.mock('@/lib/settings/registry', () => ({
  settingsService: () => ({ settings: [], read: () => undefined, write: () => undefined }),
}));
vi.mock('@/lib/settings/confirm', () => ({ confirmSettingChange: () => undefined }));
// The person's own remote servers; what is under test is the registry's use of
// the names, not the discovery. Nothing is discovered until a chat asks, which
// is what a fresh start looks like.
const remote = vi.hoisted(() => {
  const held = {
    tools: [] as { readonly definition: { readonly name: string } }[],
    /** What the servers offer once asked. */
    offered: [] as { readonly definition: { readonly name: string } }[],
    ensure: vi.fn(async () => {
      await Promise.resolve();
      for (const one of held.offered) {
        if (!held.tools.includes(one)) {
          held.tools.push(one);
        }
      }
      return [];
    }),
  };
  return held;
});
vi.mock('./remote-mcp', () => ({
  ensureRemoteMcp: remote.ensure,
  remoteServerTools: () => remote.tools,
  remoteServerToolNames: () => remote.tools.map(tool => tool.definition.name),
  subscribeRemoteMcp: watchers.watchRemote,
}));
vi.mock('./kilo-mcp', () => ({
  ensureKiloMcp: mcp.ensure,
  mcpChoiceFor: async (sessionId: string) => {
    await Promise.resolve();
    toolWork.preferenceReads += 1;
    return mcp.enabled.get(sessionId) === undefined ? null : false;
  },
  mcpEnabledFor: async (sessionId: string) => {
    if (sessionId === toolReads.sessionId) {
      await toolReads.gate;
    }
    toolWork.preferenceReads += 1;
    await Promise.resolve();
    return mcp.enabled.get(sessionId) ?? true;
  },
  setMcpEnabled: async (sessionId: string, enabled: boolean, signal?: AbortSignal) => {
    await Promise.resolve();
    await mcp.writeGate;
    if (signal?.aborted) {
      throw new Error('cancelled');
    }
    if (mcp.refuseNextWrite) {
      mcp.refuseNextWrite = false;
      throw new Error('the choice could not be written');
    }
    if (enabled) {
      mcp.enabled.delete(sessionId);
      return;
    }
    mcp.enabled.set(sessionId, false);
  },
  moveMcpEnabled: async (from: string, to: string) => {
    await Promise.resolve();
    const held = mcp.enabled.get(from);
    mcp.enabled.delete(from);
    if (held === undefined) {
      mcp.enabled.delete(to);
      return;
    }
    mcp.enabled.set(to, held);
  },
  forgetMcpEnabled: (sessionIds: readonly string[]) => {
    for (const sessionId of sessionIds) {
      mcp.enabled.delete(sessionId);
    }
    return Promise.resolve();
  },
  kiloMcpTools: () => mcp.tools,
  kiloMcpToolNames: () => mcp.tools.map(tool => tool.definition.name),
  watchKiloMcp: watchers.watchKilo,
}));
const storedQuestions = vi.hoisted(() => new Map<string, string>());
/**
 * Holds the next per-chat choice write open, and refuses the next few, so a test
 * decides when a tap's write lands and whether it is refused.
 */
const choiceWrites = vi.hoisted(() => ({
  scope: 'chat-web-search',
  gate: undefined as Promise<void> | undefined,
  refuse: 0,
}));
/**
 * Refuses the next web-search choice write once the source key is already gone,
 * which is a move refused halfway rather than a write refused outright.
 */
const moveChoiceFailure = vi.hoisted(() => ({ next: false }));
/** Every session whose rows were deleted, so a copy left under no row is told. */
const deletedSessions = vi.hoisted(() => [] as string[]);
vi.mock('@/lib/persist/encrypted-kv', () => {
  const setItem = async (
    scope: string,
    key: string,
    write: string | { value: string; signal?: AbortSignal }
  ) => {
    const value = typeof write === 'string' ? write : write.value;
    const signal = typeof write === 'string' ? undefined : write.signal;
    await Promise.resolve();
    if (scope === choiceWrites.scope) {
      await choiceWrites.gate;
      if (choiceWrites.refuse > 0) {
        choiceWrites.refuse -= 1;
        throw new Error('the choice could not be written');
      }
      if (moveChoiceFailure.next) {
        moveChoiceFailure.next = false;
        throw new Error('the choice could not be moved');
      }
    }
    if (signal?.aborted) {
      throw new Error('cancelled');
    }
    storedQuestions.set(`${scope}:${key}`, value);
  };
  return {
    encryptedDatabase: async () => {
      await Promise.resolve();
      return {};
    },
    getItem: async (scope: string, key: string) => {
      await Promise.resolve();
      if (scope === 'chat-web-search' || scope === 'chat-mcp') {
        toolWork.preferenceReads += 1;
      }
      const stored = storedQuestions.get(`${scope}:${key}`) ?? null;
      if (scope === 'chat-asked-target' && questionRead.gate !== undefined) {
        questionRead.started = true;
        await questionRead.gate;
      }
      return stored;
    },
    setItem,
    setItemWithSignal: setItem,
    removeItem: async (scope: string, key: string, signal?: AbortSignal) => {
      await Promise.resolve();
      if (signal?.aborted) {
        throw new Error('cancelled');
      }
      storedQuestions.delete(`${scope}:${key}`);
    },
    removeItemIfValue: async (scope: string, key: string, value: string) => {
      await Promise.resolve();
      if (storedQuestions.get(`${scope}:${key}`) !== value) {
        return false;
      }
      storedQuestions.delete(`${scope}:${key}`);
      return true;
    },
    removeKeyPrefix: async (scope: string, prefix: string) => {
      await Promise.resolve();
      const fullPrefix = `${scope}:${prefix}`;
      for (const key of storedQuestions.keys()) {
        if (key.startsWith(fullPrefix)) {
          storedQuestions.delete(key);
        }
      }
    },
  };
});
/**
 * The scope recorded for each chat, which is what the store's `chats` row holds.
 * A start writes it and a move carries it to the session the chat moved onto.
 */
const scopes = vi.hoisted(() => {
  const held = new Map<string, string>();
  return {
    of: (sessionId: string) => held.get(sessionId) ?? null,
    record: (sessionId: string, scope: string) => {
      if (!held.has(sessionId)) {
        held.set(sessionId, scope);
      }
    },
    move: (from: string, to: string) => {
      const scope = held.get(from);
      held.delete(from);
      if (scope !== undefined) {
        held.set(to, scope);
      }
    },
    forget: (sessionId: string) => {
      held.delete(sessionId);
    },
    clear: () => {
      held.clear();
    },
  };
});
/** Every session a reopen asked the SDK for, so an open that never ran is told. */
let continued: string[] = [];

/**
 * What the registry released from the on-device model, in order. The model
 * client itself is proved in its own suite; here it is the call site that
 * matters — Stop, a close and a sign-out all have to reach it with the chat's
 * session id.
 */
const releasedRounds = vi.hoisted(() => ({ owners: [] as string[] }));
vi.mock('./native-round-slot', () => ({
  releaseNativeModelRound: async (owner: string) => {
    await Promise.resolve();
    releasedRounds.owners.push(owner);
  },
}));

vi.mock('./store', () => ({
  forgetSession: (_database: unknown, sessionId: string) => {
    if (failForgetFor === sessionId) {
      failForgetFor = undefined;
      throw new Error('session cleanup failed after move');
    }
  },
  modelOfSession: () => storedModel ?? 'kilo/one',
  effortOfSession: () => storedEffort,
  moveChat: (_database: unknown, move: { readonly from: string; readonly to: string }) => {
    recorded.set(move.to, recorded.get(move.from));
    recorded.delete(move.from);
    scopes.move(move.from, move.to);
  },
  rememberChat: (
    _database: unknown,
    chat: { readonly sessionId: string; readonly scope: string; readonly at: number }
  ) => {
    scopes.record(chat.sessionId, chat.scope);
  },
  scopeOfChat: (_database: unknown, sessionId: string) => scopes.of(sessionId),
  deleteChat: (_database: unknown, sessionId: string) => {
    deletedSessions.push(sessionId);
    scopes.forget(sessionId);
    recorded.delete(sessionId);
  },
  touchChat: () => undefined,
  toolsOfSession: () => {
    toolWork.storedToolReads += 1;
    return storedTools;
  },
  NO_RECORD: { createdAt: null, updatedAt: null, usage: {}, prompted: 0, effort: null },
  recordOfChat: (_database: unknown, sessionId: string) => {
    if (recordReadFailure.next) {
      recordReadFailure.next = false;
      throw new Error('database closed');
    }
    return {
      createdAt: 1,
      updatedAt: 1,
      usage: recorded.get(sessionId) ?? {},
      prompted: 0,
      effort: null,
    };
  },
  recordUsage: (_database: unknown, sessionId: string, usage: unknown) => {
    if (recordFailure.next) {
      recordFailure.next = false;
      throw new Error('database closed');
    }
    recorded.set(sessionId, usage);
  },
}));

const answerPartCalls = vi.hoisted(() => ({ count: 0 }));
vi.mock('./answer-parts', async () => {
  const actual = await vi.importActual<typeof AnswerPartsModule>('./answer-parts');
  return {
    ...actual,
    answerParts: (...args: Parameters<typeof actual.answerParts>) => {
      answerPartCalls.count += 1;
      return actual.answerParts(...args);
    },
  };
});

const {
  enterChat,
  refreshChatTools,
  releaseChat,
  releaseEveryChat,
  retryChat,
  retryChatFlag,
  retryKiloMcp,
  say,
  setChatFlag,
  startChat,
  stopChat,
} = await import('./registry');
const { chatFlagValueOf } = await import('./chat-flag');
const { change, snapshotOf, watch, watchChats } = await import('./state');
const { chatPlaceOf } = await import('./scope');
const { askedIn, firstQuestionIn, forgetAsked, keptIn } = await import('./pending');

/** The words of the line that is waiting, which is what most of these read. */
const waitingWords = (sessionId: string) => snapshotOf(sessionId).waiting.map(one => one.text);

const place = { chatScope: 'me:personal', org: { kind: 'personal' } } as const;

/** Where another account's chats are. */
const otherAccount = { chatScope: 'other:personal', org: { kind: 'personal' } } as const;

/** Where the same person's chats are while another organization is selected. */
const otherOrganization = {
  chatScope: 'me:org-1',
  org: { kind: 'organization', id: 'org-1' },
} as const;

/**
 * Records a chat row the way starting one does, so a test can hand the open an
 * id that was recorded somewhere else.
 */
const storedChat = (sessionId: string, at: { readonly chatScope: string }) => {
  scopes.record(sessionId, at.chatScope);
};

/** The settings tools a chat is opened with while the group switch is on. */
const SETTINGS = ['settings_list', 'settings_set'];

/** What every Kilo chat is opened with: the clock, and web search, which is on by default for it. */
const BASE = ['time', 'web_search'];

/** Lets the forked reading fiber run to wherever it gets to. */
const settled = async () => {
  for (let round = 0; round < 20; round += 1) {
    // eslint-disable-next-line no-await-in-loop -- each turn of the loop hands the fiber another tick
    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });
  }
};

async function until(ready: () => boolean): Promise<void> {
  if (ready()) {
    return;
  }
  await new Promise<undefined>(resolve => {
    setImmediate(() => {
      resolve(undefined);
    });
  });
  await until(ready);
}

/** Lets effect fibers and queued stream events turn without using the faked timers. */
const drain = async () => {
  for (let round = 0; round < 8; round += 1) {
    // eslint-disable-next-line no-await-in-loop -- each turn hands the forked reading fiber another tick
    await new Promise(resolve => {
      setImmediate(resolve);
    });
  }
};

/** Fakes only the commit window, leaving the promises and effect scheduler real. */
const useWindowTimers = () => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

/** The visible words of the live answer, joined in part order. */
const answerText = (sessionId: string) =>
  snapshotOf(sessionId)
    .answering.flatMap(part => (part.type === 'text' ? [part.text] : []))
    .join('');

let opened = '';

beforeEach(async () => {
  /* A test that moved a chat leaves its old id pointing at the new session;
     releasing it clears the pointer so the next test's `s1` starts fresh. */
  if (opened !== '') {
    await releaseChat(opened);
  }
  asked.length = 0;
  released.length = 0;
  closing = undefined;
  cloning = undefined;
  toolReads.sessionId = null;
  toolReads.gate = undefined;
  questionRead.gate = undefined;
  questionRead.started = false;
  finish = undefined;
  crash = undefined;
  emitEvent = undefined;
  storedHistory = undefined;
  failOpenFor = undefined;
  missingToolsFor = undefined;
  missingCloneFor = undefined;
  failCloneOnce = undefined;
  failHistoryFor = undefined;
  failHistoryRead = undefined;
  historyReads.clear();
  refuseCloseFor = undefined;
  failCloneFor = undefined;
  failForgetFor = undefined;
  failAnswerFor = undefined;
  creditsFailureFor = undefined;
  storedQuestions.clear();
  choiceWrites.gate = undefined;
  choiceWrites.refuse = 0;
  moveChoiceFailure.next = false;
  deletedSessions.length = 0;
  clonedWith = undefined;
  clonesMade = 0;
  releasedRounds.owners.length = 0;
  storedEffort = null;
  storedModel = null;
  openedWith = undefined;
  storedTools = null;
  recorded.clear();
  scopes.clear();
  continued = [];
  recordFailure.next = false;
  recordReadFailure.next = false;
  answerPartCalls.count = 0;
  vi.useRealTimers();
  settingsSwitch.enabled = true;
  mcp.tools.length = 0;
  mcp.enabled.clear();
  mcp.writeGate = undefined;
  mcp.refuseNextWrite = false;
  answeringGate = undefined;
  answeringSearches = undefined;
  sessionGate = undefined;
  sessionSearches = undefined;
  unboundSessionGate = undefined;
  remote.tools.length = 0;
  remote.offered.length = 0;
  continuesWith = [];
  backendState.profiles = [];
  backendState.failNext = false;
  opened = await startChat(place, { model: 'kilo/one', effort: null });
  await settled();
  /* Cleared after the chat above, so a test counts only its own discoveries. */
  toolWork.preferenceReads = 0;
  toolWork.storedToolReads = 0;
  mcp.ensure.mockClear();
  remote.ensure.mockClear();
});

describe('what a chat is opened with', () => {
  it('offers the clock, because a model has none and answers from a stale date', () => {
    expect(openedWith?.tools).toEqual([...BASE, ...SETTINGS]);
  });

  it('moves the open chat onto the names the group switch names now, at its next use', async () => {
    /* A session freezes its tools, so the switch moving changes what the next
       session would name and nothing about the one on screen. The chat is moved
       when it is next used, which is what sends the new list to the model. */
    expect(snapshotOf(opened).sessionId).toBe('s1');

    settingsSwitch.enabled = false;
    await refreshChatTools();
    await settled();

    /* The tap clones nothing: one switch moved one thing, and the chats this
       run has visited are not each copied for it. */
    expect(clonedWith).toBeUndefined();

    await say(opened, { text: 'hello', images: [] }, { model: 'kilo/one', effort: null });
    await settled();

    expect(clonedWith).toEqual({ tools: BASE });
    expect(snapshotOf(opened).sessionId).toBe('s2');
  });

  it('drops the settings tools on the next question even if the chat was never marked', async () => {
    /* A chat that did not exist when the switch moved is not in the map to
       mark. The store still holds the names it was opened with, so the next
       question compares those with the switch as it stands now rather than
       offering a tool the person just took away. */
    storedTools = [...BASE, ...SETTINGS];
    settingsSwitch.enabled = false;
    await say(opened, { text: 'hello', images: [] }, { model: 'kilo/one', effort: null });
    await settled();

    expect(clonedWith).toEqual({ tools: BASE });
    expect(snapshotOf(opened).sessionId).toBe('s2');
  });

  it('leaves a chat alone when the switch that moved was not its own', async () => {
    /* A server's flag flipping is not this chat's: it names none of that
       server's tools, so its set did not move and its session is not copied. */
    storedTools = [...BASE, ...SETTINGS];
    await refreshChatTools();
    await settled();

    await say(opened, { text: 'hello', images: [] }, { model: 'kilo/one', effort: null });
    await settled();

    expect(clonedWith).toBeUndefined();
    expect(snapshotOf(opened).sessionId).toBe('s1');
    expect(asked.at(-1)).toEqual({ sessionId: 's1', text: 'hello' });
  });
});

describe('a resolved tool set reused across sends', () => {
  const reads = () => ({ ...toolWork });
  const send = async (text: string, model = 'kilo/one') => {
    await say(opened, { text, images: [] }, { model, effort: null });
    await settled();
    finish?.();
    await settled();
  };

  it('reads the preferences and stored tool names only once for unchanged sends', async () => {
    storedTools = [...BASE, ...SETTINGS];
    await send('first');

    const settledReads = reads();
    expect(settledReads).toEqual({ preferenceReads: 2, storedToolReads: 1 });

    await send('second');
    await send('third');

    expect(reads()).toEqual(settledReads);
    expect(clonedWith).toBeUndefined();
  });

  it('does not remember a session whose stored tool names are not written yet', async () => {
    storedTools = null;
    await send('first');

    expect(clonedWith).toBeUndefined();
    expect(reads()).toEqual({ preferenceReads: 2, storedToolReads: 1 });

    /* The SDK writes the session after the first question; the next send has
       to read it and move onto the names the switches resolve now. */
    storedTools = ['time'];
    await say(opened, { text: 'second', images: [] }, { model: 'kilo/one', effort: null });
    await settled();

    expect(clonedWith).toEqual({ tools: [...BASE, ...SETTINGS] });
    expect(snapshotOf(opened).sessionId).toBe('s2');
    /* Reading the resolved names costs two preferences, and moving the chat
       onto them also reads the stored per-chat choices. */
    expect(reads()).toEqual({ preferenceReads: 7, storedToolReads: 2 });
  });

  it('applies a pending change to a session whose stored tool names are not written yet', async () => {
    storedTools = null;
    await refreshChatTools();

    await say(opened, { text: 'hello', images: [] }, { model: 'kilo/one', effort: null });
    await settled();

    expect(clonedWith).toEqual({ tools: [...BASE, ...SETTINGS] });
    expect(snapshotOf(opened).sessionId).toBe('s2');
  });

  it('does not reuse a cached comparison after a refused preference write', async () => {
    storedTools = [...BASE, ...SETTINGS];
    await send('first');
    const before = reads();

    choiceWrites.refuse = 1;
    await expect(
      setChatFlag({ sessionId: opened, place, flag: 'webSearch', next: false })
    ).rejects.toThrow('the choice could not be written');

    await send('second');
    expect(reads()).toEqual({
      preferenceReads: before.preferenceReads + 2,
      storedToolReads: before.storedToolReads + 1,
    });
  });

  it('does not cache a failed move and resolves it again on the next send', async () => {
    storedTools = [...BASE, ...SETTINGS];
    await send('first');

    storedTools = ['time'];
    await refreshChatTools();
    failCloneFor = opened;
    await say(opened, { text: 'second', images: [] }, { model: 'kilo/one', effort: null });
    await settled();

    expect(snapshotOf(opened).failed).not.toBeNull();
    expect(reads()).toEqual({ preferenceReads: 4, storedToolReads: 2 });

    failCloneFor = undefined;
    clonedWith = undefined;
    await say(opened, { text: 'third', images: [] }, { model: 'kilo/one', effort: null });
    await settled();

    expect(clonedWith).toEqual({ tools: [...BASE, ...SETTINGS] });
    expect(snapshotOf(opened).sessionId).toBe('s2');
    expect(reads()).toEqual({ preferenceReads: 9, storedToolReads: 3 });
  });

  it('recomputes when the settings-tools value changes without a notification', async () => {
    storedTools = [...BASE, ...SETTINGS];
    await send('first');
    const before = reads();

    settingsSwitch.enabled = false;
    await say(opened, { text: 'second', images: [] }, { model: 'kilo/one', effort: null });
    await settled();

    expect(clonedWith).toEqual({ tools: BASE });
    expect(snapshotOf(opened).sessionId).toBe('s2');
    expect(reads()).toEqual({
      preferenceReads: before.preferenceReads + 5,
      storedToolReads: before.storedToolReads + 1,
    });
  });

  it('invalidates on refresh, discovery, reset and configuration changes', async () => {
    storedTools = [...BASE, ...SETTINGS];
    await send('first');

    let before = reads();
    watchers.notifyKilo();
    await send('after kilo change');
    expect(reads()).toEqual({
      preferenceReads: before.preferenceReads + 2,
      storedToolReads: before.storedToolReads + 1,
    });

    before = reads();
    watchers.notifyRemote();
    await send('after remote change');
    expect(reads()).toEqual({
      preferenceReads: before.preferenceReads + 2,
      storedToolReads: before.storedToolReads + 1,
    });

    before = reads();
    await refreshChatTools();
    await send('after refresh');
    expect(reads()).toEqual({
      preferenceReads: before.preferenceReads + 2,
      storedToolReads: before.storedToolReads + 1,
    });

    before = reads();
    await retryKiloMcp(opened);
    await settled();
    await send('after discovery');
    expect(reads()).toEqual({
      preferenceReads: before.preferenceReads + 2,
      storedToolReads: before.storedToolReads + 1,
    });
  });

  it('falls back to fresh reads after an entry expires', async () => {
    storedTools = [...BASE, ...SETTINGS];
    await send('first');
    const before = reads();

    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 24 * 60 * 60 * 1000);
    try {
      await send('second');
    } finally {
      clock.mockRestore();
    }

    expect(reads()).toEqual({
      preferenceReads: before.preferenceReads + 2,
      storedToolReads: before.storedToolReads + 1,
    });
  });

  it('evicts the oldest session when its bounded capacity is reached', async () => {
    storedTools = [...BASE, ...SETTINGS];
    const ids = Array.from({ length: 17 }, (_, index) => `cap-${index}`);
    try {
      for (const id of ids) {
        storedChat(id, place);
        // eslint-disable-next-line no-await-in-loop -- each chat opens and finishes its discovery in order
        await enterChat(place, id);
        // eslint-disable-next-line no-await-in-loop -- each chat's background discovery settles before the next opens
        await settled();
      }
      for (const id of ids) {
        // eslint-disable-next-line no-await-in-loop -- each chat resolves and answers its own send in order
        await say(id, { text: `hello ${id}`, images: [] }, { model: 'kilo/one', effort: null });
        // eslint-disable-next-line no-await-in-loop -- each chat's send starts on its own turn
        await settled();
        finish?.();
        // eslint-disable-next-line no-await-in-loop -- each chat's answer settles before the next send
        await settled();
      }

      const first = ids[0];
      if (first === undefined) {
        throw new Error('the capacity test needs at least one chat');
      }
      toolWork.preferenceReads = 0;
      toolWork.storedToolReads = 0;
      await say(first, { text: 'hello again', images: [] }, { model: 'kilo/one', effort: null });
      await settled();

      expect(reads()).toEqual({ preferenceReads: 2, storedToolReads: 1 });
    } finally {
      for (const id of ids) {
        // eslint-disable-next-line no-await-in-loop -- each chat closes in order on the shared store
        await releaseChat(id);
      }
    }
  });
});

describe('an exchange that fails before its tools answer', () => {
  it('releases the on-device round it leaves waiting', async () => {
    /* The exchange can fail between two tool rounds — the model became
       unavailable while its tools ran — and `settle` ends it without `halt`.
       The round it left waiting can never be answered, so it is released here
       or every other chat on that model stays refused. */
    failAnswerFor = opened;
    await say(opened, { text: 'first', images: [] }, { model: 'kilo/one', effort: null });
    await settled();

    expect(snapshotOf(opened).failed).not.toBeNull();
    expect(releasedRounds.owners).toEqual(['s1']);
  });
});

describe('ending an exchange while its tools run', () => {
  it('releases the on-device round on Stop, on closing the chat and on sign-out', async () => {
    /* An interrupted exchange can leave an on-device generation waiting for tool
       results nobody will supply. Every teardown path has to hand its session id
       to the release, or the next chat's ask is refused as busy. */
    await say(opened, { text: 'first', images: [] }, { model: 'kilo/one', effort: null });
    await settled();

    await stopChat(opened);
    await settled();
    expect(releasedRounds.owners).toEqual(['s1']);

    // The chat is closed and its row deleted: the same release, from endChat.
    releasedRounds.owners.length = 0;
    await say(opened, { text: 'second', images: [] }, { model: 'kilo/one', effort: null });
    await settled();
    await releaseChat(opened);
    await settled();
    expect(releasedRounds.owners).toEqual(['s1']);

    // Signing out ends every open chat through the same path.
    releasedRounds.owners.length = 0;
    opened = await startChat(place, { model: 'kilo/one', effort: null });
    await settled();
    await say(opened, { text: 'third', images: [] }, { model: 'kilo/one', effort: null });
    await settled();
    await releaseEveryChat();
    expect(releasedRounds.owners).toEqual(['s1']);
  });
});

describe('a tool change queued while an answer was arriving', () => {
  it('keeps the queued change when its move fails on a session the store has not written', async () => {
    /* The store has no row, so the pending change is the only reason to move.
       A move that fails must leave it for the retry: clearing it first drops the
       switch the person flipped and asks the question on the old tool set. */
    storedTools = null;
    settingsSwitch.enabled = false;
    await refreshChatTools();
    await settled();
    failCloneOnce = opened;

    await say(opened, { text: 'hello', images: [] }, { model: 'kilo/one', effort: null });
    await settled();

    expect(clonedWith).toEqual({ tools: BASE });
    expect(snapshotOf(opened).sessionId).toBe('s1');
    expect(snapshotOf(opened).failed).not.toBeNull();

    /* The retry proves the change survived: without it the chat has no reason
       to move, and the question goes out on the names it was opened with. */
    clonedWith = undefined;
    await say(opened, { text: 'hello again', images: [] }, { model: 'kilo/one', effort: null });
    await settled();

    expect(clonedWith).toEqual({ tools: BASE });
    expect(snapshotOf(opened).sessionId).toBe('s2');
  });

  it('clears the applied change on the chat the move installed', async () => {
    storedTools = null;
    await say(opened, { text: 'first', images: [] }, { model: 'kilo/one', effort: null });
    await settled();

    /* The switch moves while the answer is still arriving, so the change waits
       for the settle instead of being applied under the answer. */
    settingsSwitch.enabled = false;
    await refreshChatTools();
    await settled();
    expect(clonedWith).toBeUndefined();
    expect(clonesMade).toBe(0);

    finish?.();
    await settled();

    expect(clonedWith).toEqual({ tools: BASE });
    expect(clonesMade).toBe(1);
    expect(snapshotOf(opened).sessionId).toBe('s2');

    /* The change landed on the session it moved to. A second round must move
       again only if the installed chat still waits on it. */
    await say(opened, { text: 'second', images: [] }, { model: 'kilo/one', effort: null });
    await settled();
    finish?.();
    await settled();

    expect(clonesMade).toBe(1);
  });
});

describe('the Kilo MCP tools a chat is opened with', () => {
  /** The one tool the fake server offers, named the way the harness names it. */
  const discovered = { definition: { name: 'mcp_kilo_read-file' } };

  it('opens a new chat on the server tools once they are discovered', async () => {
    mcp.tools.push(discovered);
    await releaseChat(opened);

    opened = await startChat(place, { model: 'kilo/one', effort: null });
    await settled();

    /* The open asks for the automatic deadline, so a slow server leaves the
       chat opening rather than holding the send on it. */
    expect(mcp.ensure).toHaveBeenCalledWith(place, 'automatic');
    expect(openedWith?.tools).toEqual([...BASE, ...SETTINGS, 'mcp_kilo_read-file']);
  });

  it('opens before a gated discovery answers, then adopts the discovered tools', async () => {
    await releaseChat(opened);
    const discovery = Promise.withResolvers<undefined>();
    mcp.ensure.mockImplementationOnce(async () => {
      await discovery.promise;
      mcp.tools.push(discovered);
      return { status: 'ready' as const, tools: mcp.tools };
    });

    let started = '';
    const starting = startChat(place, { model: 'kilo/one', effort: null });
    const tracking = (async () => {
      started = await starting;
    })();
    try {
      await settled();
      /* The chat is installed and usable while discovery is still held open. */
      expect(started).not.toBe('');
      expect(openedWith?.tools).toEqual([...BASE, ...SETTINGS]);
      expect(snapshotOf(started)).toMatchObject({ status: 'idle', turns: [] });
    } finally {
      discovery.resolve(undefined);
      await tracking;
    }
    await settled();

    expect(mcp.ensure).toHaveBeenCalledWith(place, 'automatic');
    await say(
      started,
      { text: 'after discovery', images: [] },
      { model: 'kilo/one', effort: null }
    );
    await settled();

    expect(clonedWith).toEqual({ tools: [...BASE, ...SETTINGS, 'mcp_kilo_read-file'] });
  });

  it('opens a chat with the setting off on the clock alone, and reaches no server', async () => {
    mcp.tools.push(discovered);
    await releaseChat(opened);

    opened = await startChat(place, { model: 'kilo/one', effort: null }, false);
    await settled();

    expect(openedWith?.tools).toEqual([...BASE, ...SETTINGS]);
    expect(mcp.ensure).not.toHaveBeenCalled();
  });

  it('reaches the server when the setting is turned on for a chat that never discovered', async () => {
    /* The chat was opened with the setting off, so no discovery ran and the
       connection is idle. Turning it on has to ask the server: without that the
       chat is moved onto the base tools, the view stays "not available", and
       the switch the person just turned on snaps back off. */
    mcp.tools.push(discovered);
    await releaseChat(opened);
    opened = await startChat(place, { model: 'kilo/one', effort: null }, false);
    await settled();
    expect(mcp.ensure).not.toHaveBeenCalled();

    mcp.ensure.mockResolvedValueOnce({ status: 'ready', tools: mcp.tools });
    await setChatFlag({ sessionId: opened, place, flag: 'kiloTools', next: true });
    await settled();

    expect(mcp.ensure).toHaveBeenCalledWith(
      expect.objectContaining({ chatScope: 'me:personal' }),
      'automatic'
    );
    expect(clonedWith).toEqual({ tools: [...BASE, ...SETTINGS, 'mcp_kilo_read-file'] });
    expect(snapshotOf(opened).sessionId).toBe('s2');
  });

  it('moves an idle chat off the server tools when the setting is turned off', async () => {
    mcp.tools.push(discovered);
    await releaseChat(opened);
    opened = await startChat(place, { model: 'kilo/one', effort: null });
    await settled();
    expect(snapshotOf(opened).sessionId).toBe('s1');

    await setChatFlag({ sessionId: opened, place, flag: 'kiloTools', next: false });
    await settled();

    /* The tool set is frozen for the life of a session, so turning it off is a
       copy onto a session without those tools, and the setting follows it. */
    expect(clonedWith).toEqual({ tools: [...BASE, ...SETTINGS] });
    expect(snapshotOf(opened).sessionId).toBe('s2');
    expect(mcp.enabled.get('s2')).toBe(false);
  });

  it('applies a choice made while an answer was arriving once it settles', async () => {
    mcp.tools.push(discovered);
    await releaseChat(opened);
    opened = await startChat(place, { model: 'kilo/one', effort: null });
    await settled();
    await say(opened, { text: 'first', images: [] }, { model: 'kilo/one', effort: null });
    await settled();

    /* Background discovery found the server tools, so the first question moves
       the chat onto them; the session the answer runs under is the one that
       carries the pending switch below. */
    expect(clonedWith).toEqual({ tools: [...BASE, ...SETTINGS, 'mcp_kilo_read-file'] });
    expect(snapshotOf(opened).sessionId).toBe('s2');
    clonedWith = undefined;

    await setChatFlag({ sessionId: opened, place, flag: 'kiloTools', next: false });
    await settled();

    /* Never under an answer that is still coming: the chat has not moved. */
    expect(clonedWith).toBeUndefined();
    expect(snapshotOf(opened).sessionId).toBe('s2');

    finish?.();
    await settled();

    expect(clonedWith).toEqual({ tools: [...BASE, ...SETTINGS] });
    expect(snapshotOf(opened).sessionId).toBe('s3');
  });

  it('reports a saved choice whose move was refused as behind, and the retry moves the chat onto it', async () => {
    mcp.tools.push(discovered);
    await releaseChat(opened);
    opened = await startChat(place, { model: 'kilo/one', effort: null });
    await settled();

    failCloneFor = opened;
    await setChatFlag({ sessionId: opened, place, flag: 'kiloTools', next: false });

    /* The choice is the person's and the store holds it; only this session is
       not on it. So the flag is saved and says how far behind it is, rather than
       reporting the tap as a failure that lost the choice. */
    expect(snapshotOf(opened).kiloTools).toEqual({
      kind: 'saved',
      choice: false,
      application: 'behind',
    });
    expect(mcp.enabled.get(opened)).toBe(false);

    failCloneFor = undefined;
    await retryChatFlag({ sessionId: opened, place, flag: 'kiloTools' });
    await settled();

    expect(clonedWith).toEqual({ tools: [...BASE, ...SETTINGS] });
    expect(snapshotOf(opened).sessionId).toBe('s2');
    expect(snapshotOf(opened).kiloTools).toEqual({
      kind: 'saved',
      choice: false,
      application: 'current',
    });
  });

  it('opens a stored chat whose tool names no longer resolve, on the names now held', async () => {
    mcp.tools.push(discovered);
    missingToolsFor = 'stale';
    storedChat('stale', place);

    await enterChat(place, 'stale');
    await settled();

    /* The server's list moved on, or it is down while the session was stored
       with its tools. The chat opens either way rather than failing on a name
       nothing holds. */
    expect(clonedWith).toEqual({ tools: [...BASE, ...SETTINGS, 'mcp_kilo_read-file'] });
    expect(snapshotOf('stale').status).toBe('idle');
    expect(snapshotOf('stale').failed).toBeNull();

    /* The chat it opened is released here, so the session it moved onto does
       not outlive the test that made it. */
    await releaseChat('stale');
  });

  it('settles a moved reopen as failed and releases the moved session when its history cannot be read', async () => {
    mcp.tools.push(discovered);
    missingToolsFor = 'stale';
    storedChat('stale', place);
    /* The move reads the copy's history to install it; the reopen's own read
       of the moved session is the one that fails. */
    failHistoryRead = { id: 's2', read: 2 };
    released.length = 0;

    await enterChat(place, 'stale');
    await settled();

    /* The read failure is not shown as an empty transcript: the chat settles
       idle with the reason and a safe key, so reopening can retry. */
    const moved = snapshotOf('stale');
    expect(moved.sessionId).toBe('s2');
    expect(moved.status).toBe('idle');
    expect(moved.failed).toBe('history unreadable');
    expect(moved.failureKey).toBe('common.somethingWentWrong');

    /* The moved session is not left live or unreleased, while the moved row
       and the pointer from the id it left remain so the chat can be retried. */
    expect(released).toContain('s2');
    expect(scopes.of('stale')).toBeNull();
    expect(scopes.of('s2')).toBe(place.chatScope);

    failHistoryRead = undefined;
    await enterChat(place, 'stale');
    await settled();

    expect(snapshotOf('stale')).toMatchObject({
      sessionId: 's2',
      status: 'idle',
      failed: null,
      turns: [TURN],
    });
    await releaseChat('stale');
  });

  it('keeps the history read failure when the moved session refuses to close', async () => {
    mcp.tools.push(discovered);
    missingToolsFor = 'stale';
    storedChat('stale', place);
    failHistoryRead = { id: 's2', read: 2 };
    refuseCloseFor = 's2';
    released.length = 0;

    await enterChat(place, 'stale');
    await settled();

    /* A refused cleanup close must not replace the history failure the reopen
       is reporting: the chat settles idle with the read failure so retrying
       works once the session can be released. */
    const moved = snapshotOf('stale');
    expect(moved.sessionId).toBe('s2');
    expect(moved.status).toBe('idle');
    expect(moved.failed).toBe('history unreadable');
    expect(moved.failureKey).toBe('common.somethingWentWrong');
    expect(released).toContain('s2');
    expect(scopes.of('stale')).toBeNull();
    expect(scopes.of('s2')).toBe(place.chatScope);

    refuseCloseFor = undefined;
    failHistoryRead = undefined;
    await enterChat(place, 'stale');
    await settled();

    expect(snapshotOf('stale')).toMatchObject({
      sessionId: 's2',
      status: 'idle',
      failed: null,
      turns: [TURN],
    });
    await releaseChat('stale');
  });

  it('moves onto another model on the names it holds when the stored ones no longer resolve', async () => {
    mcp.tools.push(discovered);
    await releaseChat(opened);
    opened = await startChat(place, { model: 'kilo/one', effort: null });
    await settled();
    expect(openedWith?.tools).toEqual([...BASE, ...SETTINGS, 'mcp_kilo_read-file']);

    /* A call that did not reach the server dropped the tools from the registry,
       so the session is stored naming one nothing holds. Switching the model
       must still move the chat rather than report the send as failed. */
    mcp.tools.length = 0;
    missingCloneFor = opened;

    await say(opened, { text: 'second', images: [] }, { model: 'kilo/two', effort: null });
    await settled();

    expect(clonedWith).toEqual({ model: 'kilo/two', tools: [...BASE, ...SETTINGS] });
    expect(snapshotOf(opened).failed).toBeNull();
    expect(snapshotOf(opened).sessionId).toBe('s2');
    expect(asked.at(-1)).toEqual({ sessionId: 's2', text: 'second' });
  });

  it('retries a failed discovery and moves the chat onto the tools that answered', async () => {
    /* The chat opened while the server was down, so it named the clock alone.
       The retry finds the server, and the session is frozen on what it was
       opened with, so the recovered tools need a session that names them. */
    await releaseChat(opened);
    opened = await startChat(place, { model: 'kilo/one', effort: null });
    await settled();
    expect(openedWith?.tools).toEqual([...BASE, ...SETTINGS]);

    mcp.tools.push(discovered);
    mcp.ensure.mockResolvedValueOnce({ status: 'ready', tools: mcp.tools });
    await retryKiloMcp(opened);
    await settled();

    expect(mcp.ensure).toHaveBeenLastCalledWith(
      expect.objectContaining({ chatScope: 'me:personal' }),
      'retry'
    );
    expect(clonedWith).toEqual({ tools: [...BASE, ...SETTINGS, 'mcp_kilo_read-file'] });
    expect(snapshotOf(opened).sessionId).toBe('s2');
  });

  it('leaves the chat where it is when the retry still finds no tools', async () => {
    await releaseChat(opened);
    opened = await startChat(place, { model: 'kilo/one', effort: null });
    await settled();
    clonedWith = undefined;

    mcp.ensure.mockResolvedValueOnce({ status: 'ready', tools: [] });
    await retryKiloMcp(opened);
    await settled();

    expect(clonedWith).toBeUndefined();
    expect(snapshotOf(opened).sessionId).toBe('s1');
  });

  it('opens a stored chat on its local history while discovery is pending, then adopts discovered tools', async () => {
    await releaseChat(opened);
    storedChat('stored', place);
    storedTools = [...BASE, ...SETTINGS];
    mcp.tools.push(discovered);
    const discovery = Promise.withResolvers<undefined>();
    mcp.ensure.mockImplementationOnce(async () => {
      await discovery.promise;
      return { status: 'ready' as const, tools: mcp.tools };
    });

    const entering = enterChat(place, 'stored');
    try {
      await settled();
      expect(snapshotOf('stored')).toMatchObject({
        status: 'idle',
        turns: [TURN],
        failed: null,
      });
      expect(continued).toContain('stored');
    } finally {
      discovery.resolve(undefined);
      await entering;
    }
    await settled();

    expect(mcp.ensure).toHaveBeenCalledWith(place, 'automatic');
    await say(
      'stored',
      { text: 'after discovery', images: [] },
      { model: 'kilo/one', effort: null }
    );
    await settled();

    expect(clonedWith).toEqual({ tools: [...BASE, ...SETTINGS, 'mcp_kilo_read-file'] });
    expect(asked.at(-1)?.sessionId).toBe(snapshotOf('stored').sessionId);
    await releaseChat('stored');
  });
});

describe('web search in a chat', () => {
  const backend: StoredChatBackend = {
    id: 'tools-server',
    revision: 1,
    name: 'Tools',
    baseUrl: 'https://tools.example/v1',
    apiKind: 'chat_completions',
    apiKey: '',
    headers: {},
    models: [{ id: 'tool-model', name: 'Model', tools: true, images: false, reasoning: false }],
    allowLocalHttp: false,
  };

  it('is off for a new chat on a custom model, and the switch turns it on', async () => {
    backendState.profiles = [backend];
    const target = backendTargetId(backend, 'tool-model');
    await releaseChat(opened);
    opened = await startChat(place, { model: target, effort: null });
    await settled();

    expect(openedWith?.tools).toEqual(['time', ...SETTINGS]);

    storedTools = ['time', ...SETTINGS];
    await setChatFlag({ sessionId: opened, place, flag: 'webSearch', next: true });
    await settled();

    expect(clonedWith).toEqual({ tools: [...BASE, ...SETTINGS] });
  });

  it('moves an idle Kilo chat off web search when the person turns it off', async () => {
    storedTools = [...BASE, ...SETTINGS];

    await setChatFlag({ sessionId: opened, place, flag: 'webSearch', next: false });
    await settled();

    expect(clonedWith).toEqual({ tools: ['time', ...SETTINGS] });
    expect(snapshotOf(opened).sessionId).toBe('s2');
  });

  it('keeps a tap that lands before the chat is entered when the stored choice is read', async () => {
    /* The mount read used to resolve after a tap and put the stored value back
       over it while the store held the tapped one. The read runs inside the
       chat's turn now, so a tap enqueued first has already written. */
    storedTools = [...BASE, ...SETTINGS];
    storedQuestions.set(`${choiceWrites.scope}:${opened}`, 'on');
    const gate = Promise.withResolvers<undefined>();
    choiceWrites.gate = gate.promise;

    const tap = setChatFlag({ sessionId: opened, place, flag: 'webSearch', next: false });
    const enter = enterChat(place, opened);
    gate.resolve(undefined);
    await tap;
    await enter;
    await settled();

    expect(snapshotOf(opened).webSearch).toEqual({
      kind: 'saved',
      choice: false,
      application: 'current',
    });
    /* One move, onto the names turning it off implies, and the choice went with
       the chat it moved onto. */
    expect(clonesMade).toBe(1);
    expect(clonedWith).toEqual({ tools: ['time', ...SETTINGS] });
    expect(storedQuestions.get(`${choiceWrites.scope}:s2`)).toBe('off');
  });

  it('leaves the stored choice on screen when two taps are both refused', async () => {
    storedQuestions.set(`${choiceWrites.scope}:${opened}`, 'off');
    await enterChat(place, opened);
    await settled();
    expect(chatFlagValueOf(snapshotOf(opened).webSearch, true)).toBe(false);

    choiceWrites.refuse = 2;
    await expect(
      setChatFlag({ sessionId: opened, place, flag: 'webSearch', next: true })
    ).rejects.toThrow('the choice could not be written');
    await expect(
      setChatFlag({ sessionId: opened, place, flag: 'webSearch', next: false })
    ).rejects.toThrow('the choice could not be written');

    expect(chatFlagValueOf(snapshotOf(opened).webSearch, true)).toBe(false);
    expect(storedQuestions.get(`${choiceWrites.scope}:${opened}`)).toBe('off');
  });

  it('keeps a first tap that landed when a second is refused', async () => {
    storedQuestions.set(`${choiceWrites.scope}:${opened}`, 'off');
    await enterChat(place, opened);
    await settled();

    await setChatFlag({ sessionId: opened, place, flag: 'webSearch', next: true });
    choiceWrites.refuse = 1;
    await expect(
      setChatFlag({ sessionId: opened, place, flag: 'webSearch', next: false })
    ).rejects.toThrow('the choice could not be written');

    expect(chatFlagValueOf(snapshotOf(opened).webSearch, false)).toBe(true);
  });

  it('applies a tap and the question started together in one order', async () => {
    /* The tap's write, the move it causes and the question's move are one queue
       per chat: the question is asked on the session the tap made, and the
       choice is carried to it rather than read and deleted in between. */
    storedTools = [...BASE, ...SETTINGS];
    const gate = Promise.withResolvers<undefined>();
    choiceWrites.gate = gate.promise;

    const tap = setChatFlag({ sessionId: opened, place, flag: 'webSearch', next: false });
    const send = say(opened, { text: 'hello', images: [] }, { model: 'kilo/two', effort: null });
    gate.resolve(undefined);
    await tap;
    await send;
    await settled();

    const landed = snapshotOf(opened).sessionId;
    expect(landed).toBe('s3');
    expect(storedQuestions.get(`${choiceWrites.scope}:${landed}`)).toBe('off');
    expect(asked.at(-1)).toEqual({ sessionId: 's3', text: 'hello' });
  });

  it('keeps the person choice when the chat moves onto another model', async () => {
    storedTools = [...BASE, ...SETTINGS];
    await setChatFlag({ sessionId: opened, place, flag: 'webSearch', next: false });
    await settled();
    storedTools = ['time', ...SETTINGS];

    await say(opened, { text: 'hello', images: [] }, { model: 'kilo/two', effort: null });
    await settled();

    expect(clonedWith).toEqual({ model: 'kilo/two' });
  });
});

describe('a second question while the first is being answered', () => {
  it('waits rather than starting a second read of the session', async () => {
    await say(opened, { text: 'first', images: [] }, { model: 'kilo/one', effort: null });
    await settled();
    await say(opened, { text: 'second', images: [] }, { model: 'kilo/one', effort: null });
    await settled();

    expect(asked.map(one => one.text)).toEqual(['first']);
    expect(waitingWords(opened)).toEqual(['second']);
  });

  it('is asked when the answer lands, on the model it was sent with', async () => {
    await say(opened, { text: 'first', images: [] }, { model: 'kilo/one', effort: null });
    await settled();
    await say(opened, { text: 'second', images: [] }, { model: 'kilo/two', effort: null });
    await settled();

    finish?.();
    await settled();

    expect(asked.map(one => one.text)).toEqual(['first', 'second']);
    // The move onto kilo/two is what makes the clone the session to carry on
    // with: the question is asked of the model that was on screen when it was
    // typed, not of the one the session happened to be on.
    expect(asked.at(-1)?.sessionId).toBe('s2');
    expect(snapshotOf('s2').waiting).toEqual([]);
  });

  it('is asked when the answer lands, with the effort it was sent with', async () => {
    await say(opened, { text: 'first', images: [] }, { model: 'kilo/one', effort: null });
    await settled();
    await say(opened, { text: 'think hard', images: [] }, { model: 'kilo/one', effort: 'high' });
    await settled();

    finish?.();
    await settled();

    expect(clonedWith).toEqual({ effort: 'high' });
    expect(asked.at(-1)).toEqual({ sessionId: 's2', text: 'think hard' });
  });

  it('is asked when the person stops the answer, because they still asked it', async () => {
    await say(opened, { text: 'first', images: [] }, { model: 'kilo/one', effort: null });
    await settled();
    await say(opened, { text: 'second', images: [] }, { model: 'kilo/one', effort: null });
    await settled();

    await stopChat(opened);
    await settled();

    expect(asked.map(one => one.text)).toEqual(['first', 'second']);
  });

  it('keeps the line ahead of what Stop lets through when two are waiting', async () => {
    await say(opened, { text: 'first', images: [] }, { model: 'kilo/one', effort: null });
    await settled();
    // Two questions typed while the first answer is still arriving.
    await say(opened, { text: 'B', images: [] }, { model: 'kilo/one', effort: null });
    await say(opened, { text: 'C', images: [] }, { model: 'kilo/one', effort: null });
    await settled();
    expect(waitingWords(opened)).toEqual(['B', 'C']);

    // Stopping hands the line to ask in the order it was typed.
    await stopChat(opened);
    await settled();
    expect(asked.map(one => one.text)).toEqual(['first', 'B']);

    finish?.();
    await settled();

    expect(asked.map(one => one.text)).toEqual(['first', 'B', 'C']);
    expect(snapshotOf(opened).waiting).toEqual([]);
  });

  it('goes with the chat when the chat is closed', async () => {
    await say(opened, { text: 'first', images: [] }, { model: 'kilo/one', effort: null });
    await settled();
    await say(opened, { text: 'second', images: [] }, { model: 'kilo/one', effort: null });
    await settled();

    await releaseChat(opened);
    await settled();

    expect(asked.map(one => one.text)).toEqual(['first']);
  });
});

describe('an answer the person stops', () => {
  /** What each drawn bubble says, by who said it. */
  const said = (sessionId: string) =>
    asMessages(snapshotOf(sessionId)).map(message => [
      message.info.role,
      message.parts.flatMap(part => (part.type === 'text' ? [part.text] : [])).join(''),
    ]);

  it('keeps the words that had arrived under the question, and writes them down', async () => {
    storedHistory = [];
    await say(opened, { text: 'tell a story', images: [] }, { model: 'kilo/one', effort: null });
    await settled();
    emitEvent?.({ kind: 'delta', text: ' once upon a time' });
    await settled();

    await stopChat(opened);
    await settled();

    expect(said(opened)).toEqual([
      ['user', 'tell a story'],
      ['assistant', 'ok once upon a time'],
    ]);
    const written = await askedIn(opened);
    expect(written?.answer).toBe('ok once upon a time');
  });

  it('keeps the words with the question when a later send takes its slot', async () => {
    storedHistory = [];
    await say(opened, { text: 'tell a story', images: [] }, { model: 'kilo/one', effort: null });
    await settled();
    await stopChat(opened);
    await settled();

    await say(opened, { text: 'something else', images: [] }, { model: 'kilo/one', effort: null });
    await settled();

    expect(snapshotOf(opened).displaced.map(one => one.answer)).toEqual(['ok']);
    const written = await keptIn(opened);
    expect(written.map(one => one.answer)).toEqual(['ok']);
    expect(said(opened).slice(0, 3)).toEqual([
      ['user', 'tell a story'],
      ['assistant', 'ok'],
      ['user', 'something else'],
    ]);
  });

  it('draws the written words again when the chat opens', async () => {
    storedHistory = [];
    await releaseChat(opened);
    storedChat('stopped', place);
    storedQuestions.set(
      'chat-asked-target:stopped',
      JSON.stringify({
        text: 'tell a story',
        model: 'kilo/one',
        effort: null,
        images: [],
        answer: 'once upon a time',
      })
    );

    await enterChat(place, 'stopped');
    await settled();

    expect(said('stopped')).toEqual([
      ['user', 'tell a story'],
      ['assistant', 'once upon a time'],
    ]);
  });

  it('drops the words of an earlier attempt once the question is asked again', async () => {
    storedHistory = [];
    await say(opened, { text: 'tell a story', images: [] }, { model: 'kilo/one', effort: null });
    await settled();
    await stopChat(opened);
    await settled();

    await retryChat(opened);
    await settled();

    // The new attempt's words arrive in the answer, not under the question.
    expect(snapshotOf(opened).askedAnswer).toBeNull();
    expect(said(opened)).toEqual([
      ['user', 'tell a story'],
      ['assistant', 'ok'],
    ]);
    expect(asMessages(snapshotOf(opened)).at(-1)?.info.id).toBe(`${opened}:answering`);
  });

  it('keeps the words that had arrived when the stream fails, with the failure and a Retry', async () => {
    storedHistory = [];
    await say(opened, { text: 'tell a story', images: [] }, { model: 'kilo/one', effort: null });
    await settled();
    emitEvent?.({ kind: 'delta', text: ' once upon a time' });
    await settled();

    crash?.();
    await settled();

    const held = snapshotOf(opened);
    expect(held.status).toBe('idle');
    expect(held.failureKey).not.toBeNull();
    expect(held.asked).toBe('tell a story');
    expect(said(opened)).toEqual([
      ['user', 'tell a story'],
      ['assistant', 'ok once upon a time'],
    ]);
    const written = await askedIn(opened);
    expect(written?.answer).toBe('ok once upon a time');
    expect(written?.failureKey).toBe(held.failureKey);
  });
});

describe('a question with images', () => {
  const image = { media: 'image/jpeg', data: 'AAAA' };

  it('asks the session with the images first and the words after', async () => {
    await say(
      opened,
      { text: 'what is this', images: [image] },
      { model: 'kilo/one', effort: null }
    );
    await settled();

    expect(asked.at(-1)?.parts).toEqual([
      { kind: 'image', body: 'AAAA', media: 'image/jpeg' },
      { kind: 'text', body: 'what is this' },
    ]);
    expect(snapshotOf(opened).askedImages).toEqual([image]);
    expect(await askedIn(opened)).toEqual({
      text: 'what is this',
      model: 'kilo/one',
      effort: null,
      images: [image],
      failureKey: null,
    });
  });

  it('sends an image with no words as the image alone', async () => {
    await say(opened, { text: '', images: [image] }, { model: 'kilo/one', effort: null });
    await settled();

    expect(asked.at(-1)?.parts).toEqual([{ kind: 'image', body: 'AAAA', media: 'image/jpeg' }]);
  });

  it('keeps its images when the answer fails and the person retries', async () => {
    failAnswerFor = opened;
    await say(
      opened,
      { text: 'what is this', images: [image] },
      { model: 'kilo/one', effort: null }
    );
    await settled();
    expect(snapshotOf(opened)).toMatchObject({ asked: 'what is this', askedImages: [image] });

    failAnswerFor = undefined;
    await retryChat(opened);
    await settled();

    expect(asked.map(one => one.parts)).toEqual([
      [
        { kind: 'image', body: 'AAAA', media: 'image/jpeg' },
        { kind: 'text', body: 'what is this' },
      ],
      [
        { kind: 'image', body: 'AAAA', media: 'image/jpeg' },
        { kind: 'text', body: 'what is this' },
      ],
    ]);
    finish?.();
    await settled();
    expect(snapshotOf(opened)).toMatchObject({ asked: null, askedImages: [] });
  });

  it('carries the images of a question that waited for the answer before it', async () => {
    await say(opened, { text: 'first', images: [] }, { model: 'kilo/one', effort: null });
    await settled();
    await say(opened, { text: 'and this', images: [image] }, { model: 'kilo/one', effort: null });
    await settled();
    expect(snapshotOf(opened).waiting).toEqual([{ text: 'and this', images: [image] }]);

    finish?.();
    await settled();

    expect(asked.at(-1)?.parts).toEqual([
      { kind: 'image', body: 'AAAA', media: 'image/jpeg' },
      { kind: 'text', body: 'and this' },
    ]);
  });
});

describe('a send the account cannot pay for', () => {
  it('keeps the first question of a chat and says why it did not go', async () => {
    storedHistory = [];
    creditsFailureFor = 's1';

    await say(opened, { text: 'first', images: [] }, { model: 'kilo/one', effort: null });
    await settled();

    const held = snapshotOf(opened);
    expect(held).toMatchObject({
      status: 'idle',
      asked: 'first',
      askedModel: 'kilo/one',
      failureKey: CREDITS_FAILURE_KEY,
      turns: [],
    });

    /* Nothing was written for the chat yet, so the question on screen is the
       remembered one — the bubble its Retry and Copy to composer hang off. */
    const drawn = asMessages(held);
    expect(drawn.map(one => one.info.id)).toEqual([`${held.sessionId}:asked`]);
    expect(drawn[0]?.parts).toEqual([expect.objectContaining({ type: 'text', text: 'first' })]);

    creditsFailureFor = undefined;
    await retryChat(opened);
    await settled();

    expect(asked.map(one => one.text)).toEqual(['first', 'first']);

    finish?.();
    await settled();
    expect(snapshotOf(opened)).toMatchObject({ asked: null, failureKey: null });
  });

  it('still says why after the chat is opened again', async () => {
    storedHistory = [];
    creditsFailureFor = 's1';

    await say(opened, { text: 'first', images: [] }, { model: 'kilo/one', effort: null });
    await settled();

    await releaseChat(opened);
    await enterChat(place, opened);

    /* The reason is kept with the question that waits, so a chat opened again —
       after a restart, or after the app reloads to switch language — still says
       the balance stopped the send instead of reading as a message the person
       stopped. The banner and its Add credits control hang off this key. */
    expect(snapshotOf(opened)).toMatchObject({
      status: 'idle',
      asked: 'first',
      askedModel: 'kilo/one',
      failureKey: CREDITS_FAILURE_KEY,
    });
    expect(await askedIn(opened)).toMatchObject({ failureKey: CREDITS_FAILURE_KEY });

    creditsFailureFor = undefined;
    await retryChat(opened);
    await settled();
    finish?.();
    await settled();

    await releaseChat(opened);
    await enterChat(place, opened);
    expect(snapshotOf(opened)).toMatchObject({ asked: null, failureKey: null });
  });
});

describe('a question a later send took the slot from', () => {
  it('keeps the failed words in the transcript, before the question that replaced them', async () => {
    storedHistory = [];
    creditsFailureFor = 's1';

    await say(
      opened,
      { text: 'the long question', images: [] },
      { model: 'kilo/one', effort: null }
    );
    await settled();
    await say(opened, { text: 'second', images: [] }, { model: 'kilo/one', effort: null });
    await settled();

    const held = snapshotOf(opened);
    /* It keeps everything needed to ask it again, and where it was said: no
       turn was stored for it, so it goes before every one of them. */
    expect(held.displaced).toMatchObject([
      {
        text: 'the long question',
        images: [],
        model: 'kilo/one',
        effort: null,
        afterTurns: 0,
        outcome: 'failed',
        failureKey: CREDITS_FAILURE_KEY,
      },
    ]);
    const [kept] = held.displaced;
    if (kept === undefined) {
      throw new TypeError('the failed question was not kept');
    }
    // The identifier names its bubble, and is the one its Retry finds it by.
    expect(asMessages(held).map(one => one.info.id)).toEqual([
      `${held.sessionId}:displaced:${kept.id}`,
      `${held.sessionId}:asked`,
    ]);
    // Written down with the chat, so reopening it keeps the bubble.
    expect(await keptIn(held.sessionId)).toEqual(held.displaced);
  });

  it('says why the newest question failed after a reopen, with the kept one still above it', async () => {
    storedHistory = [];
    creditsFailureFor = 's1';
    await say(opened, { text: 'first', images: [] }, { model: 'kilo/one', effort: null });
    await settled();
    await say(opened, { text: 'second', images: [] }, { model: 'kilo/one', effort: null });
    await settled();

    await releaseChat(opened);
    await enterChat(place, opened);

    /* Both records are read back: the words of the question a later send took
       the slot from, and why the question now in the slot has no answer. The
       banner and its Add credits control hang off the second. */
    const held = snapshotOf(opened);
    expect(held).toMatchObject({ asked: 'second', failureKey: CREDITS_FAILURE_KEY });
    expect(held.displaced.map(one => one.text)).toEqual(['first']);
    const kept = held.displaced[0];
    // The cause the question failed with is written down too, so its bubble
    // states it where the question was said.
    expect(kept?.failureKey).toBe(CREDITS_FAILURE_KEY);
    expect(asMessages(held).map(one => one.info.id)).toEqual([
      `${held.sessionId}:displaced:${kept?.id}`,
      `${held.sessionId}:asked`,
    ]);
  });

  it('is on screen above the answer that came after it', async () => {
    storedHistory = [];
    creditsFailureFor = 's1';
    await say(opened, { text: 'first', images: [] }, { model: 'kilo/one', effort: null });
    await settled();

    /* The next question moves the chat onto another model, which is a session
       the gateway answers for, so an answer lands after the failure. */
    await say(opened, { text: 'second', images: [] }, { model: 'kilo/two', effort: null });
    await settled();
    storedHistory = [TURN];
    finish?.();
    await settled();

    const held = snapshotOf(opened);
    // Said before the turn the store now holds, so it stays above it.
    expect(held.turns).toEqual([TURN]);
    const drawn = asMessages(held).map(one => one.info.id);
    expect(drawn).toHaveLength(2);
    expect(drawn[0]).toMatch(/:displaced:/);
    expect(drawn[1]).toBe(TURN.id);
  });

  it('is asked again from its own Retry, on the model it was asked of', async () => {
    storedHistory = [];
    creditsFailureFor = 's1';
    await say(opened, { text: 'first', images: [] }, { model: 'kilo/one', effort: null });
    await settled();
    await say(opened, { text: 'second', images: [] }, { model: 'kilo/two', effort: null });
    await settled();
    finish?.();
    await settled();

    const kept = snapshotOf(opened).displaced[0];
    if (kept === undefined) {
      throw new TypeError('the failed question was not kept');
    }
    asked.length = 0;
    clonedWith = undefined;
    creditsFailureFor = undefined;

    await retryChat(opened, kept);
    await settled();

    /* It stays in the transcript where it was said, and the slot draws no
       second bubble for it: the attempt on screen is that one bubble. */
    expect(snapshotOf(opened).displaced.map(one => one.text)).toEqual(['first']);
    expect(snapshotOf(opened).askedFrom).toBe(kept.id);
    const drawn = asMessages(snapshotOf(opened)).map(one => one.info.id);
    expect(drawn[0]).toBe(`${snapshotOf(opened).sessionId}:displaced:${kept.id}`);
    expect(drawn).not.toContain(`${snapshotOf(opened).sessionId}:asked`);
    expect(asked.map(one => one.text)).toEqual(['first']);
    // Asked on the model it was asked of, not the one the chat is on now.
    expect(clonedWith).toEqual({ model: 'kilo/one' });
    expect(snapshotOf(opened).askedModel).toBe('kilo/one');

    finish?.();
    await settled();
    expect(snapshotOf(opened).asked).toBeNull();
    // The answer is a stored turn now, so the bubble it was asked at goes.
    expect(snapshotOf(opened).displaced).toEqual([]);
  });

  it('stays above the question said after it when it is asked again', async () => {
    storedHistory = [];
    creditsFailureFor = 's1';
    await say(opened, { text: 'first', images: [] }, { model: 'kilo/one', effort: null });
    await settled();
    await say(opened, { text: 'second', images: [] }, { model: 'kilo/one', effort: null });
    await settled();

    const [first] = snapshotOf(opened).displaced;
    if (first === undefined) {
      throw new TypeError('the failed question was not kept');
    }
    expect(snapshotOf(opened).asked).toBe('second');

    await retryChat(opened, first);
    await settled();

    /* The conversation reads in the order it was said: the question asked
       again stays where it was, and the one said after it — kept when the slot
       was taken back — stays under it. */
    const [askedFirst, second] = snapshotOf(opened).displaced;
    if (askedFirst === undefined || second === undefined) {
      throw new TypeError('both failed questions were not kept');
    }
    expect(askedFirst.id).toBe(first.id);
    expect(asMessages(snapshotOf(opened)).map(one => one.info.id)).toEqual([
      `${opened}:displaced:${first.id}`,
      `${opened}:displaced:${second.id}`,
    ]);
    expect(snapshotOf(opened).askedFrom).toBe(first.id);
    // Its own copy survives the attempt, because its bubble is on screen.
    const written = await keptIn(opened);
    expect(written.map(one => one.id)).toEqual([first.id, second.id]);
  });

  it('is asked once when its Retry is pressed twice', async () => {
    creditsFailureFor = 's1';
    await say(opened, { text: 'first', images: [] }, { model: 'kilo/one', effort: null });
    await settled();
    await say(opened, { text: 'second', images: [] }, { model: 'kilo/one', effort: null });
    await settled();

    const kept = snapshotOf(opened).displaced[0];
    if (kept === undefined) {
      throw new TypeError('the failed question was not kept');
    }
    asked.length = 0;

    await retryChat(opened, kept);
    // The second press holds the entry the first one took away.
    await retryChat(opened, kept);
    await settled();

    expect(asked.map(one => one.text)).toEqual(['first']);
  });

  it('is asked before a question sent while the failure is on screen', async () => {
    /* What the person sent while the first answer was arriving is already a
       question they asked, and a failed answer holds it in the line. A new send
       while that failure waits joins the line as well: the questions reach the
       model in the order they were typed, not with the newest one first. */
    await say(opened, { text: 'first', images: [] }, { model: 'kilo/one', effort: null });
    await settled();
    // The second question is typed while the first answer is still arriving, so
    // it is held; the first answer's own end is what fails the attempt.
    const endFirst = crash;
    await say(opened, { text: 'second', images: [] }, { model: 'kilo/one', effort: null });
    await settled();
    expect(waitingWords(opened)).toEqual(['second']);

    // The first answer fails and leaves its Retry; the held question stays.
    endFirst?.();
    await settled();
    expect(snapshotOf(opened).displaced).toEqual([]);
    expect(snapshotOf(opened).asked).toBe('first');

    // A new send takes the slot from the failed question, and the held one is
    // asked rather than answered behind the newcomer.
    asked.length = 0;
    await say(opened, { text: 'third', images: [] }, { model: 'kilo/one', effort: null });
    await settled();

    expect(asked.map(one => one.text)).toEqual(['second']);
    expect(waitingWords(opened)).toEqual(['third']);
    expect(snapshotOf(opened).displaced.map(one => one.text)).toEqual(['first']);

    finish?.();
    await settled();

    expect(asked.map(one => one.text)).toEqual(['second', 'third']);
    expect(snapshotOf(opened).waiting).toEqual([]);
  });

  it('is queued once when its Retry is pressed twice while another answer arrives', async () => {
    creditsFailureFor = 's1';
    await say(opened, { text: 'first', images: [] }, { model: 'kilo/one', effort: null });
    await settled();
    await say(opened, { text: 'second', images: [] }, { model: 'kilo/one', effort: null });
    await settled();

    const kept = snapshotOf(opened).displaced[0];
    if (kept === undefined) {
      throw new TypeError('the failed question was not kept');
    }
    creditsFailureFor = undefined;
    // An answer is arriving, so the retry waits behind it rather than asking now.
    await say(opened, { text: 'third', images: [] }, { model: 'kilo/one', effort: null });
    await settled();

    await retryChat(opened, kept);
    // The second press finds the question already in the line.
    await retryChat(opened, kept);
    await settled();

    expect(waitingWords(opened)).toEqual(['first']);
  });

  it('asks its Retry ahead of the line when the failure already holds one', async () => {
    /* The Retry names the attempt it asks again: it is that question, not a
       newcomer, so it takes the slot back rather than waiting behind what the
       failed answer is still holding. */
    await say(opened, { text: 'kept', images: [] }, { model: 'kilo/one', effort: null });
    await settled();
    crash?.();
    await settled();
    expect(snapshotOf(opened).displaced).toEqual([]);

    // A second exchange runs and fails while another question is held.
    await say(opened, { text: 'first', images: [] }, { model: 'kilo/one', effort: null });
    await settled();
    const endFirst = crash;
    await say(opened, { text: 'second', images: [] }, { model: 'kilo/one', effort: null });
    await settled();
    endFirst?.();
    await settled();

    const displaced = snapshotOf(opened).displaced;
    expect(displaced.map(one => one.text)).toEqual(['kept']);
    expect(waitingWords(opened)).toEqual(['second']);

    asked.length = 0;
    await retryChat(opened, displaced[0]);
    await settled();

    expect(asked.map(one => one.text)).toEqual(['kept']);
    expect(waitingWords(opened)).toEqual(['second']);
  });

  it('keeps a question said after it under its answer once it is asked again', async () => {
    storedHistory = [];
    creditsFailureFor = 's1';
    await say(opened, { text: 'first', images: [] }, { model: 'kilo/one', effort: null });
    await settled();
    await say(opened, { text: 'second', images: [] }, { model: 'kilo/one', effort: null });
    await settled();

    const [first] = snapshotOf(opened).displaced;
    if (first === undefined) {
      throw new TypeError('the failed question was not kept');
    }
    creditsFailureFor = undefined;
    await retryChat(opened, first);
    await settled();
    /* The answer to the question asked again is stored as its own turn and the
       answer's, which is what the exchange writes. */
    storedHistory = [TURN, ANSWER];
    finish?.();
    await settled();

    const held = snapshotOf(opened);
    /* The question said after the one it answers moves under both stored turns,
       so it reads after the answer rather than between it and its question. */
    expect(held.displaced.map(one => [one.text, one.afterTurns])).toEqual([['second', 2]]);
    expect(asMessages(held).map(one => one.info.id)).toEqual([
      TURN.id,
      ANSWER.id,
      `${held.sessionId}:displaced:${held.displaced[0]?.id ?? ''}`,
    ]);
    // The list is written as it is drawn, so a reopen keeps the order.
    const written = await keptIn(held.sessionId);
    expect(written.map(one => one.afterTurns)).toEqual([2]);
  });

  it('is still named for the question that opened the chat after it is asked again', async () => {
    creditsFailureFor = 's1';
    await say(opened, { text: 'first', images: [] }, { model: 'kilo/one', effort: null });
    await settled();
    await say(opened, { text: 'second', images: [] }, { model: 'kilo/one', effort: null });
    await settled();

    const kept = snapshotOf(opened).displaced[0];
    if (kept === undefined) {
      throw new TypeError('the failed question was not kept');
    }
    // The first question stays the chat's name, and stays where it was said,
    // while the question said after it is kept under it.
    await retryChat(opened, kept);
    await settled();

    expect(snapshotOf(opened).displaced.map(one => one.text)).toEqual(['first', 'second']);
    expect(await firstQuestionIn(opened)).toBe('first');
  });

  it('is kept when what took its slot was the person stopping the answer', async () => {
    await say(opened, { text: 'first', images: [] }, { model: 'kilo/one', effort: null });
    await settled();
    await say(opened, { text: 'second', images: [] }, { model: 'kilo/one', effort: null });
    await settled();

    // The second question waits; stopping the first lets it be asked.
    await stopChat(opened);
    await settled();

    expect(snapshotOf(opened).displaced.map(one => one.text)).toEqual(['first']);
    expect(snapshotOf(opened).asked).toBe('second');
  });

  it('keeps the written copy of a retry still waiting when another question is asked', async () => {
    creditsFailureFor = 's1';
    await say(opened, { text: 'first', images: [] }, { model: 'kilo/one', effort: null });
    await settled();
    await say(opened, { text: 'second', images: [] }, { model: 'kilo/one', effort: null });
    await settled();
    await say(opened, { text: 'third', images: [] }, { model: 'kilo/one', effort: null });
    await settled();
    const held = snapshotOf(opened).displaced;
    expect(held.map(one => one.text)).toEqual(['first', 'second']);

    creditsFailureFor = undefined;
    await say(opened, { text: 'fourth', images: [] }, { model: 'kilo/one', effort: null });
    await settled();
    // Both retries wait for the answer arriving, with nothing but their written
    // copies to survive a restart.
    await retryChat(opened, held[0]);
    await retryChat(opened, held[1]);
    await settled();
    expect(snapshotOf(opened).waiting.map(one => one.text)).toEqual(['first', 'second']);
    // The third one the fourth send pushed out of the slot is written too.
    const waiting = await keptIn(opened);
    expect(waiting.map(one => one.text)).toEqual(['first', 'second', 'third']);

    // The answer lands and the first retry is asked, which writes its own copy
    // away without touching the one still waiting behind it.
    finish?.();
    await settled();
    /* The first retry is the slot's question now, so its own copy stays while
       it is asked, and the one waiting behind it keeps its copy too. */
    const written = await keptIn(opened);
    expect(written.map(one => one.text)).toEqual(['first', 'second', 'third']);
  });

  it('keeps the earlier failed bubble when the same question is sent again', async () => {
    storedHistory = [];
    creditsFailureFor = 's1';
    await say(opened, { text: 'the same words', images: [] }, { model: 'kilo/one', effort: null });
    await settled();
    await say(opened, { text: 'the same words', images: [] }, { model: 'kilo/one', effort: null });
    await settled();

    const held = snapshotOf(opened);
    // The first failure is a bubble of its own, and the second is the slot's.
    expect(held.displaced.map(one => one.text)).toEqual(['the same words']);
    expect(asMessages(held)).toHaveLength(2);
  });

  it('reopens a question it was asked again where it was said', async () => {
    storedHistory = [];
    await releaseChat(opened);
    storedChat('interrupted', place);
    /* The slot names the kept question it asks again, and the list holds that
       question and the one said after it: the open draws both once, in the
       order they were asked. */
    const question = {
      text: 'the question asked again',
      model: 'kilo/one',
      effort: null,
      images: [],
    };
    storedQuestions.set(
      `chat-asked-target:interrupted`,
      JSON.stringify({ ...question, from: 'a' })
    );
    storedQuestions.set(
      'chat-kept-questions:interrupted',
      JSON.stringify([
        { id: 'a', ...question, afterTurns: 0, outcome: 'failed' },
        {
          id: 'b',
          text: 'the failure it was slid above',
          model: 'kilo/one',
          effort: null,
          images: [],
          afterTurns: 0,
          outcome: 'failed',
        },
      ])
    );

    await enterChat(place, 'interrupted');
    await settled();

    const held = snapshotOf('interrupted');
    /* Both are kept questions, and the second was said after the first: the
       attempt is the earlier bubble rather than a copy at the bottom. */
    expect(held.displaced.map(one => one.text)).toEqual([
      'the question asked again',
      'the failure it was slid above',
    ]);
    expect(held.askedFrom).toBe('a');
    expect(asMessages(held).map(one => one.info.id)).toEqual([
      'interrupted:displaced:a',
      'interrupted:displaced:b',
    ]);
    // Both stay written: each is a bubble the conversation cannot rebuild.
    const written = await keptIn('interrupted');
    expect(written.map(one => one.id)).toEqual(['a', 'b']);
  });

  it('drops both records of a question whose answer landed before the slot was cleared', async () => {
    storedHistory = [];
    await releaseChat(opened);
    storedChat('answered', place);
    /* The answer landed, the kept record was dropped, and the process stopped
       before the slot's record was cleared. */
    storedHistory = [
      {
        id: 'trn_9',
        sessionId: 'answered',
        role: 'user',
        parts: [{ id: 'p1', kind: 'text', body: 'the question asked again' }],
      },
      {
        id: 'trn_10',
        sessionId: 'answered',
        role: 'assistant',
        parts: [{ id: 'p2', kind: 'text', body: 'the answer' }],
      },
    ];
    storedQuestions.set(
      'chat-asked-target:answered',
      JSON.stringify({
        text: 'the question asked again',
        model: 'kilo/one',
        effort: null,
        images: [],
        from: 'a',
      })
    );

    await enterChat(place, 'answered');
    await settled();

    const held = snapshotOf('answered');
    // The answer is the transcript; no failed bubble stands beside it.
    expect(held.asked).toBeNull();
    expect(held.displaced).toEqual([]);
    expect(asMessages(held).map(one => one.info.id)).toEqual(['trn_9', 'trn_10']);
    expect(await askedIn('answered')).toBeNull();
  });

  it('does not fold a later attempt that repeats an earlier answered question', async () => {
    storedHistory = [];
    await releaseChat(opened);
    storedChat('repeat', place);
    /* The first "hi" was answered long before; the second, said after two turns,
       failed and was asked again when the app stopped. */
    const words = {
      text: 'hi',
      model: 'kilo/one',
      effort: null,
      images: [],
      afterTurns: 2,
      outcome: 'failed' as const,
    };
    storedHistory = [
      {
        id: 'trn_13',
        sessionId: 'repeat',
        role: 'user',
        parts: [{ id: 'p1', kind: 'text', body: 'hi' }],
      },
      {
        id: 'trn_14',
        sessionId: 'repeat',
        role: 'assistant',
        parts: [{ id: 'p2', kind: 'text', body: 'the earlier answer' }],
      },
    ];
    storedQuestions.set('chat-asked-target:repeat', JSON.stringify({ ...words, from: 'a' }));
    storedQuestions.set('chat-kept-questions:repeat', JSON.stringify([{ id: 'a', ...words }]));

    await enterChat(place, 'repeat');
    await settled();

    // The earlier answer is not this attempt's answer: the bubble and its Retry stay.
    const held = snapshotOf('repeat');
    expect(held.asked).toBe('hi');
    expect(held.askedFrom).toBe('a');
    expect(held.displaced.map(one => one.id)).toEqual(['a']);
    const written = await keptIn('repeat');
    expect(written.map(one => one.id)).toEqual(['a']);
  });

  it('does not fold a retry whose answer never came when the same words were answered before', async () => {
    storedHistory = [];
    await releaseChat(opened);
    storedChat('retry-lost', place);
    /* "hi" failed and was kept; "hi" sent again was answered, which stored its
       turn; then the kept one was asked again and its answer never came. The
       answer the store holds is not the retry's. */
    const words = {
      text: 'hi',
      model: 'kilo/one',
      effort: null,
      images: [],
      afterTurns: 0,
      outcome: 'failed' as const,
    };
    storedHistory = [
      {
        id: 'trn_15',
        sessionId: 'retry-lost',
        role: 'user',
        parts: [{ id: 'p1', kind: 'text', body: 'hi' }],
      },
      {
        id: 'trn_16',
        sessionId: 'retry-lost',
        role: 'assistant',
        parts: [{ id: 'p2', kind: 'text', body: 'the earlier answer' }],
      },
    ];
    storedQuestions.set(
      'chat-asked-target:retry-lost',
      JSON.stringify({ ...words, from: 'a', after: 2 })
    );
    storedQuestions.set('chat-kept-questions:retry-lost', JSON.stringify([{ id: 'a', ...words }]));

    await enterChat(place, 'retry-lost');
    await settled();

    // Its bubble and its Retry stay: the stored turn is not the answer to it.
    const held = snapshotOf('retry-lost');
    expect(held.asked).toBe('hi');
    expect(held.askedFrom).toBe('a');
    expect(held.displaced.map(one => one.id)).toEqual(['a']);
  });

  it('folds a question whose answer is the newest question after tool results', async () => {
    storedHistory = [];
    await releaseChat(opened);
    storedChat('tooled', place);
    /* The answer used the chat's tool, so its results are stored as a user turn
       with no text, after the question and before the answer's own words. */
    const words = {
      text: 'what time is it',
      model: 'kilo/one',
      effort: null,
      images: [],
      afterTurns: 0,
      outcome: 'failed' as const,
    };
    storedHistory = [
      {
        id: 'trn_17',
        sessionId: 'tooled',
        role: 'user',
        parts: [{ id: 'p1', kind: 'text', body: words.text }],
      },
      {
        id: 'trn_18',
        sessionId: 'tooled',
        role: 'user',
        parts: [{ id: 'p2', kind: 'toolResult', callId: 'c1', body: '12:00', failed: false }],
      },
      {
        id: 'trn_19',
        sessionId: 'tooled',
        role: 'assistant',
        parts: [{ id: 'p3', kind: 'text', body: 'noon' }],
      },
    ];
    /* The slot names a kept record the list no longer holds, which is what a
       refused `forgetAsked` after the list was written away leaves, and what an
       entry `keptIn` could not read leaves too. The newest question turn then
       has to win over the tool-results turn for the fold to happen at all. */
    storedQuestions.set('chat-asked-target:tooled', JSON.stringify({ ...words, from: 'a' }));

    await enterChat(place, 'tooled');
    await settled();

    const held = snapshotOf('tooled');
    expect(held.asked).toBeNull();
    expect(held.displaced).toEqual([]);
  });

  it('drops the kept record a stored answer already answered', async () => {
    storedHistory = [];
    await releaseChat(opened);
    storedChat('half', place);
    /* The kept record survived a refused write while the answer landed, and the
       slot still names it. */
    const words = {
      text: 'the question asked again',
      model: 'kilo/one',
      effort: null,
      images: [],
      afterTurns: 0,
      outcome: 'failed' as const,
    };
    storedHistory = [
      {
        id: 'trn_11',
        sessionId: 'half',
        role: 'user',
        parts: [{ id: 'p1', kind: 'text', body: words.text }],
      },
      {
        id: 'trn_12',
        sessionId: 'half',
        role: 'assistant',
        parts: [{ id: 'p2', kind: 'text', body: 'the answer' }],
      },
    ];
    storedQuestions.set('chat-asked-target:half', JSON.stringify({ ...words, from: 'a' }));
    storedQuestions.set('chat-kept-questions:half', JSON.stringify([{ id: 'a', ...words }]));

    await enterChat(place, 'half');
    await settled();

    const held = snapshotOf('half');
    expect(held.asked).toBeNull();
    expect(held.displaced).toEqual([]);
    const written = await keptIn('half');
    expect(written.map(one => one.id)).toEqual([]);
  });

  it('keeps the slot question whose kept copy was never written', async () => {
    storedHistory = [];
    await releaseChat(opened);
    storedChat('unwritten', place);
    storedQuestions.set(
      'chat-asked-target:unwritten',
      JSON.stringify({
        text: 'the question asked again',
        model: 'kilo/one',
        effort: null,
        images: [],
        from: 'a',
      })
    );

    await enterChat(place, 'unwritten');
    await settled();

    // Nothing was answered, so the question is still the one its Retry hangs off.
    const held = snapshotOf('unwritten');
    expect(held.asked).toBe('the question asked again');
    expect(asMessages(held).map(one => one.info.id)).toEqual(['unwritten:asked']);
  });

  it('draws two questions that say the same words with different pictures', async () => {
    storedHistory = [];
    await releaseChat(opened);
    storedChat('pictures', place);
    const words = { text: 'what is this', model: 'kilo/one', effort: null };
    storedQuestions.set(
      `chat-asked-target:pictures`,
      JSON.stringify({ ...words, images: [{ media: 'image/jpeg', data: 'BBBB' }] })
    );
    storedQuestions.set(
      'chat-kept-questions:pictures',
      JSON.stringify([
        {
          id: 'a',
          ...words,
          images: [{ media: 'image/jpeg', data: 'AAAA' }],
          afterTurns: 0,
          outcome: 'failed',
        },
      ])
    );

    await enterChat(place, 'pictures');
    await settled();

    // Same words, different picture: two questions, both on screen.
    expect(asMessages(snapshotOf('pictures')).map(one => one.info.id)).toEqual([
      'pictures:displaced:a',
      'pictures:asked',
    ]);
  });

  it('leaves the slot record with the question being answered when a retry only waits', async () => {
    creditsFailureFor = 's1';
    await say(opened, { text: 'first', images: [] }, { model: 'kilo/one', effort: null });
    await settled();
    await say(opened, { text: 'second', images: [] }, { model: 'kilo/one', effort: null });
    await settled();
    const kept = snapshotOf(opened).displaced[0];
    if (kept === undefined) {
      throw new TypeError('the failed question was not kept');
    }
    creditsFailureFor = undefined;
    // An answer is arriving now, with its own record in the slot.
    await say(opened, { text: 'third', images: [] }, { model: 'kilo/one', effort: null });
    await settled();

    await retryChat(opened, kept);
    await settled();

    // It waits behind the answer, and the slot still records that answer's question.
    expect(snapshotOf(opened).waiting.map(one => one.text)).toEqual(['first']);
    expect(await askedIn(opened)).toEqual({
      text: 'third',
      model: 'kilo/one',
      effort: null,
      images: [],
      // The answer in front of it is a turn the store already holds.
      after: 1,
      // Nothing says why an answer still arriving failed.
      failureKey: null,
    });

    // The answer in front of it lands, so the retry is asked and becomes the slot's.
    finish?.();
    await settled();

    expect(snapshotOf(opened).waiting).toEqual([]);
    expect(await askedIn(opened)).toMatchObject({
      text: 'first',
      model: 'kilo/one',
      effort: null,
      images: [],
    });
    /* Its kept copy stays, because that bubble is the attempt on screen; the
       failure the ask pushed out of the slot took its place after it. */
    const keptAfter = await keptIn(opened);
    expect(keptAfter.map(one => one.text)).toEqual(['first', 'second']);
    expect(snapshotOf(opened).askedFrom).toBe(kept.id);
  });

  it('opens again with what a later send kept', async () => {
    creditsFailureFor = 's1';
    await say(opened, { text: 'first', images: [] }, { model: 'kilo/one', effort: null });
    await settled();
    await say(opened, { text: 'second', images: [] }, { model: 'kilo/one', effort: null });
    await settled();

    await releaseChat(opened);
    await enterChat(place, opened);
    await settled();

    expect(snapshotOf(opened).displaced.map(one => one.text)).toEqual(['first']);
  });
});

describe('a chat that moved', () => {
  it('clears a pending composer selection when the chat moves onto another session', async () => {
    change(opened, { selection: { model: 'kilo/stale', effort: 'high', variant: 'high' } });

    await say(opened, { text: 'second', images: [] }, { model: 'kilo/two', effort: 'low' });
    await settled();

    const moved = snapshotOf(opened);
    expect(moved.sessionId).toBe('s2');
    expect(moved.selection).toBeNull();
    expect(moved).toMatchObject({ model: 'kilo/two', effort: 'low' });
    finish?.();
    await settled();
  });

  it('keeps a pending composer selection when the move fails', async () => {
    change(opened, { selection: { model: 'kilo/stale', effort: 'high', variant: 'high' } });
    failCloneFor = 's1';

    await say(opened, { text: 'second', images: [] }, { model: 'kilo/two', effort: 'low' });
    await settled();

    expect(snapshotOf(opened).sessionId).toBe('s1');
    expect(snapshotOf(opened).selection).toEqual({
      model: 'kilo/stale',
      effort: 'high',
      variant: 'high',
    });
  });

  it('leaves the chat it moved off pointing at the one it became', async () => {
    await say(opened, { text: 'first', images: [] }, { model: 'kilo/one', effort: null });
    await settled();
    await say(opened, { text: 'second', images: [] }, { model: 'kilo/two', effort: null });
    await settled();

    finish?.();
    await settled();

    /* The queued question moved the conversation, and nobody handed the new
       identifier back to the screen. The chat it left says where it went, so a
       screen watching the old one follows without being told. */
    expect(snapshotOf(opened).sessionId).toBe('s2');
  });

  it('keeps the transcript on screen while the screen follows the chat it became', async () => {
    await say(opened, { text: 'first', images: [] }, { model: 'kilo/one', effort: null });
    await settled();
    await say(opened, { text: 'second', images: [] }, { model: 'kilo/two', effort: null });
    await settled();

    finish?.();
    await settled();

    /* Reading the id the chat moved off resolves to the session that carried
       on, so the transcript is never cleared between the move and the screen
       following, and the moved chat is not copied under the old id. */
    expect(snapshotOf(opened)).toBe(snapshotOf('s2'));
    expect(snapshotOf(opened).turns).toEqual([TURN]);
    expect(snapshotOf(opened).sessionId).toBe('s2');
  });

  it('follows a route still naming the moved-off id instead of failing on it', async () => {
    await say(opened, { text: 'first', images: [] }, { model: 'kilo/one', effort: null });
    await settled();
    await say(opened, { text: 'second', images: [] }, { model: 'kilo/two', effort: null });
    await settled();

    finish?.();
    await settled();

    /* The route keeps the id the chat was opened on. Opening it must follow to
       the chat that carried on, not reopen the session the move deleted and
       report its failure onto the live chat. */
    failOpenFor = opened;
    await enterChat(place, opened);

    expect(snapshotOf('s2').failed).toBeNull();
    expect(snapshotOf('s2').sessionId).toBe('s2');
  });

  it('ends the chat it points at when the id it moved off is released', async () => {
    await say(opened, { text: 'first', images: [] }, { model: 'kilo/one', effort: null });
    await settled();
    await say(opened, { text: 'second', images: [] }, { model: 'kilo/two', effort: null });
    await settled();

    finish?.();
    await settled();

    /* A route or a list row can still name the id the chat moved off. Releasing
       it ends the chat it became. Both halves are read here: the live chat is
       gone, and the old id no longer points at it. Left running, the session
       answers under a screen that let it go; left pointing, the next reader of
       the old id finds a chat that is gone. */
    await releaseChat(opened);

    expect(snapshotOf('s2').status).toBe('opening');
    expect(snapshotOf(opened).sessionId).toBe(opened);
  });

  it('stops the chat it became when the id it moved off is stopped', async () => {
    storedHistory = [];
    await say(opened, { text: 'first', images: [] }, { model: 'kilo/one', effort: null });
    await settled();
    await say(opened, { text: 'second', images: [] }, { model: 'kilo/two', effort: null });
    await settled();

    finish?.();
    await settled();

    expect(snapshotOf(opened).sessionId).toBe('s2');
    expect(snapshotOf('s2').status).toBe('working');

    emitEvent?.({ kind: 'delta', text: ' more' });
    await settled();

    /* A Stop pressed while the screen still holds the id the chat moved off
       resolves to the live session: the answer is interrupted there, and the
       partial answer is kept under the id that carried on. */
    await stopChat(opened);
    await settled();

    expect(snapshotOf('s2').status).toBe('idle');
    expect(snapshotOf('s2').answering).toEqual([]);
    expect(snapshotOf('s2').askedAnswer).toBe('ok more');
    const persisted = await askedIn('s2');
    expect(persisted?.answer).toBe('ok more');
  });
});

describe('the chat list', () => {
  it('tells the list when an idle chat moves onto another session', async () => {
    storedTools = [...BASE, ...SETTINGS];
    const listWatcher = vi.fn<() => void>();
    const stop = watchChats(listWatcher);
    try {
      await setChatFlag({ sessionId: opened, place, flag: 'webSearch', next: false });
      await settled();

      expect(snapshotOf(opened).sessionId).toBe('s2');
      expect(listWatcher).toHaveBeenCalled();
    } finally {
      stop();
    }
  });

  it('tells the list when a first send fails before it starts working', async () => {
    const listWatcher = vi.fn<() => void>();
    const stop = watchChats(listWatcher);
    failCloneFor = opened;
    try {
      await say(opened, { text: 'first', images: [] }, { model: 'kilo/two', effort: null });
      await settled();

      expect(snapshotOf(opened)).toMatchObject({ status: 'idle', turns: [] });
      expect(await firstQuestionIn(opened)).toBe('first');
      expect(listWatcher).toHaveBeenCalled();
    } finally {
      stop();
    }
  });
});

describe('a chat that could not be started', () => {
  it('gives back the session it opened when the setting cannot be written', async () => {
    /* The session opens before there is a row, and only the live map reaches a
       close: a refusal between the open and the install would leave a running
       session no screen can end, and a row for a chat nothing can open. */
    await releaseChat(opened);
    released.length = 0;
    mcp.refuseNextWrite = true;

    await expect(startChat(place, { model: 'kilo/one', effort: null }, false)).rejects.toThrow(
      'the choice could not be written'
    );
    await settled();

    /* Opened in a scope of its own, and closing that scope is the only thing
       that releases the handle. */
    expect(released).toEqual(['s1']);
    /* Nothing was installed either: releasing the id finds no live chat to
       close, so the session was given back rather than kept. */
    await releaseChat('s1');
    expect(released).toEqual(['s1']);
    expect(snapshotOf('s1').status).toBe('opening');
  });

  it('installs nothing when the record cannot be read, so no dead session stays live', async () => {
    /* The record is a database read, and a refused one happening after the
       install would leave a closed scope in the live map: releasing that chat
       would close it twice and the map would answer with a dead session. It is
       read before the install, so the rollback only ever runs when nothing was
       installed. */
    await releaseChat(opened);
    released.length = 0;
    recordReadFailure.next = true;

    await expect(startChat(place, { model: 'kilo/one', effort: null })).rejects.toThrow(
      'database closed'
    );
    await settled();

    expect(released).toEqual(['s1']);
    /* A start that installed nothing must not launch background discovery. */
    expect(mcp.ensure).not.toHaveBeenCalled();
    /* The row was written before the record read, so this is the rollback
       deleting it: a row with no live chat is a list entry nothing can open. */
    expect(scopes.of('s1')).toBeNull();
    /* Releasing it finds no live chat, so the session was given back once. */
    await releaseChat('s1');
    expect(released).toEqual(['s1']);

    /* And entering it opens the stored chat again rather than finding live. */
    continued = [];
    storedChat('s1', place);
    await enterChat(place, 's1');

    expect(continued).toEqual(['s1']);
    expect(snapshotOf('s1')).toMatchObject({ status: 'idle', turns: [TURN] });
  });
});

describe('a chat that could not be opened', () => {
  it('settles idle with the reason instead of staying on opening', async () => {
    failOpenFor = 'missing';
    storedChat('missing', place);

    await enterChat(place, 'missing');

    expect(snapshotOf('missing').status).toBe('idle');
    expect(snapshotOf('missing').failed).toContain('no such session');
  });

  it('closes the scope it opened rather than leaking the session', async () => {
    failOpenFor = 'missing';
    storedChat('missing', place);

    await enterChat(place, 'missing');

    /* The open failed after the scope was made; with nothing holding it, only
       closing it runs the finalizers the half-open session registered. */
    expect(released).toContain('missing');
  });

  it('closes the scope when the history cannot be read', async () => {
    failHistoryFor = 'unreadable';
    storedChat('unreadable', place);

    await enterChat(place, 'unreadable');

    expect(snapshotOf('unreadable').status).toBe('idle');
    expect(released).toContain('unreadable');
  });

  it('clears the safe failure once a later entry opens the chat', async () => {
    failHistoryFor = 'flaky';
    storedChat('flaky', place);
    await enterChat(place, 'flaky');
    expect(snapshotOf('flaky').failureKey).toBe('common.somethingWentWrong');

    failHistoryFor = undefined;
    await enterChat(place, 'flaky');

    expect(snapshotOf('flaky')).toMatchObject({ status: 'idle', failureKey: null, turns: [TURN] });
  });
});

describe('opening a chat where it was recorded', () => {
  it('does not open another account’s chat, and sends nothing into it', async () => {
    await releaseChat(opened);

    await enterChat(otherAccount, opened);

    expect(snapshotOf(opened)).toMatchObject({
      status: 'idle',
      turns: [],
      failureKey: 'queryError.notFoundDescription',
    });
    expect(continued).not.toContain(opened);

    await say(opened, { text: 'into it', images: [] }, { model: 'kilo/one', effort: null });
    await settled();
    expect(asked).toEqual([]);
  });

  it('opens that chat from the place that recorded it', async () => {
    await releaseChat(opened);

    await enterChat(place, opened);
    await settled();

    expect(continued).toContain(opened);
    expect(snapshotOf(opened)).toMatchObject({ status: 'idle', turns: [TURN], failureKey: null });
  });

  it.each(['deleted', 'edited', 'missing model', 'invalid local'] as const)(
    'opens a stored chat whose target is %s without failing discovery',
    async mutation => {
      const backend: StoredChatBackend = {
        id: 'gone-server',
        revision: 1,
        name: 'Gone',
        baseUrl: 'https://example.test/v1',
        apiKind: 'chat_completions',
        apiKey: '',
        headers: {},
        models: [{ id: 'model', name: 'Model', tools: true, images: false, reasoning: false }],
        allowLocalHttp: false,
      };
      backendState.profiles = [backend];
      storedModel = backendTargetId(backend, 'model');
      if (mutation === 'deleted') {
        backendState.profiles = [];
      } else if (mutation === 'edited') {
        backendState.profiles = [{ ...backend, revision: 2 }];
      } else if (mutation === 'missing model') {
        backendState.profiles = [{ ...backend, models: [] }];
      } else {
        storedModel = 'local:gguf:';
      }
      storedChat('gone', place);

      await enterChat(place, 'gone');
      await settled();

      expect(snapshotOf('gone')).toMatchObject({
        status: 'idle',
        turns: [TURN],
        failed: null,
      });
      expect(released).not.toContain('gone');
      await releaseChat('gone');
    }
  );

  it('finishes a close before reopening the chat from its own place', async () => {
    /* The chat this run starts has no scope of its own to close, so it is let
       go and opened from the store first: the one that continues is the chat
       whose close a test can hold open. */
    await releaseChat(opened);
    await enterChat(place, opened);
    continued = [];
    released.length = 0;

    const gate = Promise.withResolvers<undefined>();
    closing = gate.promise;

    const foreign = enterChat(otherAccount, opened);
    await settled();
    expect(released).not.toContain(opened);

    const reopening = enterChat(place, opened);
    await settled();
    expect(continued).not.toContain(opened);

    gate.resolve(undefined);
    await Promise.all([foreign, reopening]);
    await settled();

    expect(released).toContain(opened);
    expect(continued).toContain(opened);
    expect(snapshotOf(opened)).toMatchObject({ status: 'idle', turns: [TURN], failureKey: null });
  });

  it('does not revive a chat when a tool retry finishes discovery during its close', async () => {
    /* Discovery starts first, but its move must wait for the close that took
       the chat's turn while the server was answering. */
    await releaseChat(opened);
    await enterChat(place, opened);
    continued = [];
    released.length = 0;

    mcp.tools.push({ definition: { name: 'mcp_kilo_read-file' } });
    const server = Promise.withResolvers<undefined>();
    mcp.ensure.mockImplementationOnce(async () => {
      await server.promise;
      return { status: 'ready' as const, tools: mcp.tools };
    });
    const retrying = retryKiloMcp(opened);
    await settled();

    const gate = Promise.withResolvers<undefined>();
    closing = gate.promise;
    const foreign = enterChat(otherAccount, opened);
    await settled();

    server.resolve(undefined);
    await settled();
    expect(clonesMade).toBe(0);

    gate.resolve(undefined);
    await Promise.all([foreign, retrying]);
    await settled();

    expect(clonesMade).toBe(0);
    expect(snapshotOf(opened)).toMatchObject({
      status: 'idle',
      model: '',
      failureKey: 'queryError.notFoundDescription',
    });
  });

  it('keeps an organization’s chat out of the personal place', async () => {
    storedChat('org-chat', otherOrganization);

    await enterChat(place, 'org-chat');
    await settled();

    expect(snapshotOf('org-chat')).toMatchObject({
      status: 'idle',
      turns: [],
      failureKey: 'queryError.notFoundDescription',
    });

    await enterChat(otherOrganization, 'org-chat');
    await settled();

    expect(continued).toContain('org-chat');
    expect(snapshotOf('org-chat')).toMatchObject({ turns: [TURN], failureKey: null });
    await releaseChat('org-chat');
  });

  it('opens a chat a model switch moved, on the id it moved to', async () => {
    await say(opened, { text: 'first', images: [] }, { model: 'kilo/two', effort: null });
    await settled();
    finish?.();
    await settled();

    const carried = snapshotOf(opened).sessionId;
    expect(carried).toBe('s2');
    await releaseChat(carried);

    await enterChat(place, carried);
    await settled();

    expect(snapshotOf(carried)).toMatchObject({ status: 'idle', turns: [TURN], failureKey: null });
  });

  it('ends a chat another place left running instead of handing it over', async () => {
    /* The chat is live, started in `place` before this test. Entering it from
       another place ends it there: the answer it was on stops, and no question
       reaches its session from here. */
    await enterChat(otherAccount, opened);
    await settled();

    expect(snapshotOf(opened)).toMatchObject({
      status: 'idle',
      turns: [],
      failureKey: 'queryError.notFoundDescription',
    });

    await say(opened, { text: 'into it', images: [] }, { model: 'kilo/one', effort: null });
    await settled();
    expect(asked).toEqual([]);

    /* Nothing is held for it any more, so its own place opens it again from
       the store rather than finding the session this place would have kept. */
    await enterChat(place, opened);
    await settled();
    expect(continued).toContain(opened);
  });

  it('settles the state even when the chat cannot be ended', async () => {
    /* Ending it closes the scope that writes the conversation down, and that
       close can fail. The chat is let go either way: nothing of it is drawn
       here, and no question asked here reaches its session. */
    backendState.failNext = true;

    await enterChat(otherAccount, opened);
    await settled();

    expect(snapshotOf(opened)).toMatchObject({
      status: 'idle',
      turns: [],
      failureKey: 'queryError.notFoundDescription',
    });

    await say(opened, { text: 'into it', images: [] }, { model: 'kilo/one', effort: null });
    await settled();
    expect(asked).toEqual([]);
  });

  it('does not open an id the store never recorded', async () => {
    await enterChat(place, 'unrecorded');

    expect(continued).not.toContain('unrecorded');
    expect(snapshotOf('unrecorded')).toMatchObject({
      status: 'idle',
      turns: [],
      failureKey: 'queryError.notFoundDescription',
    });
  });
});

describe('chat ownership for flag changes', () => {
  const foreignPlaces = [
    ['another account', otherAccount],
    ['another organization', otherOrganization],
  ] as const;

  it.each(foreignPlaces)(
    'does not persist or move a stored chat when set from %s',
    async (_name, foreign) => {
      await releaseChat(opened);
      storedTools = [...BASE, ...SETTINGS];
      storedHistory = [TURN];

      await setChatFlag({ sessionId: opened, place: foreign, flag: 'webSearch', next: false });
      await settled();

      expect(clonesMade).toBe(0);
      expect(snapshotOf(opened)).toMatchObject({ sessionId: opened, turns: [] });
      expect(storedQuestions.get(`${choiceWrites.scope}:${opened}`)).toBeUndefined();
      expect(storedQuestions.get(`${choiceWrites.scope}:s2`)).toBeUndefined();
      expect(mcp.enabled.has(opened)).toBe(false);

      await say(opened, { text: 'follow-up', images: [] }, { model: 'kilo/one', effort: null });
      await settled();
      expect(asked).toEqual([]);
    }
  );

  it.each(foreignPlaces)(
    'does not change or move a live chat when set from %s',
    async (_name, foreign) => {
      const before = snapshotOf(opened);

      await setChatFlag({ sessionId: opened, place: foreign, flag: 'webSearch', next: false });
      await settled();

      expect(clonesMade).toBe(0);
      expect(snapshotOf(opened)).toMatchObject({
        sessionId: opened,
        webSearch: before.webSearch,
      });
      expect(storedQuestions.get(`${choiceWrites.scope}:${opened}`)).toBeUndefined();
      expect(storedQuestions.get(`${choiceWrites.scope}:s2`)).toBeUndefined();
    }
  );

  it.each(foreignPlaces)('does not apply a stored flag retry from %s', async (_name, foreign) => {
    await releaseChat(opened);
    storedTools = [];
    change(opened, { kiloTools: { kind: 'saved', choice: false, application: 'behind' } });

    await retryChatFlag({ sessionId: opened, place: foreign, flag: 'kiloTools' });
    await settled();

    expect(clonesMade).toBe(0);
    expect(snapshotOf(opened).kiloTools).toEqual({
      kind: 'saved',
      choice: false,
      application: 'behind',
    });
    expect(mcp.enabled.has(opened)).toBe(false);
  });

  it.each(foreignPlaces)('does not apply a live flag retry from %s', async (_name, foreign) => {
    change(opened, { kiloTools: { kind: 'saved', choice: false, application: 'behind' } });
    storedTools = [...BASE, ...SETTINGS];
    mcp.ensure.mockClear();

    await retryChatFlag({ sessionId: opened, place: foreign, flag: 'kiloTools' });
    await settled();

    expect(mcp.ensure).not.toHaveBeenCalled();
    expect(clonesMade).toBe(0);
    expect(snapshotOf(opened).kiloTools).toEqual({
      kind: 'saved',
      choice: false,
      application: 'behind',
    });
  });

  it('does not move a stored chat whose place was lost while the choice was saving', async () => {
    await releaseChat(opened);
    storedTools = [...BASE, ...SETTINGS];
    storedHistory = [TURN];

    const gate = Promise.withResolvers<undefined>();
    choiceWrites.gate = gate.promise;
    const saving = setChatFlag({
      sessionId: opened,
      place,
      flag: 'webSearch',
      next: false,
    });
    await settled();
    scopes.forget(opened);
    gate.resolve(undefined);
    await saving;
    await settled();

    expect(clonesMade).toBe(0);
    expect(storedQuestions.get(`${choiceWrites.scope}:${opened}`)).toBe('off');
    expect(snapshotOf(opened).webSearch).toEqual({
      kind: 'saved',
      choice: false,
      application: 'behind',
    });
  });
});

describe('a tool retry queued behind send startup', () => {
  it('keeps the answering session until its answer settles', async () => {
    const cloneGate = Promise.withResolvers<undefined>();
    cloning = cloneGate.promise;
    const sending = say(opened, { text: 'first', images: [] }, { model: 'kilo/two', effort: null });
    await settled();
    mcp.tools.push({ definition: { name: 'mcp_kilo_read-file' } });
    mcp.ensure.mockResolvedValueOnce({ status: 'ready', tools: mcp.tools });
    const retrying = retryKiloMcp(opened);
    await settled();
    const namesGate = Promise.withResolvers<undefined>();
    toolReads.sessionId = 's2';
    toolReads.gate = namesGate.promise;
    cloneGate.resolve(undefined);
    await sending;
    await settled();
    expect(asked.at(-1)?.sessionId).toBe('s2');
    namesGate.resolve(undefined);
    await retrying;
    await settled();

    expect(clonesMade).toBe(1);
    expect(snapshotOf(opened)).toMatchObject({ sessionId: 's2', status: 'working' });
    finish?.();
    await settled();
    expect(snapshotOf(opened).sessionId).toBe('s3');
    expect(snapshotOf(opened).turns).toEqual([TURN]);
  });
});
describe('a refused flag choice whose session is already behind', () => {
  it('keeps the saved switch value and the explicit application retry', async () => {
    failCloneFor = opened;
    await setChatFlag({ sessionId: opened, place, flag: 'kiloTools', next: false });
    expect(chatFlagBehind(snapshotOf(opened).kiloTools)).toBe(true);
    mcp.refuseNextWrite = true;
    await expect(
      setChatFlag({ sessionId: opened, place, flag: 'kiloTools', next: true })
    ).rejects.toThrow('the choice could not be written');
    const refused = snapshotOf(opened).kiloTools;
    expect(chatFlagValueOf(refused, true)).toBe(false);
    expect(chatFlagBehind(refused)).toBe(true);

    failCloneFor = undefined;
    await retryChatFlag({ sessionId: opened, place, flag: 'kiloTools' });
    expect(snapshotOf(opened).sessionId).toBe('s2');
    expect(chatFlagBehind(snapshotOf(opened).kiloTools)).toBe(false);
    expect(chatFlagValueOf(snapshotOf(opened).kiloTools, true)).toBe(false);
  });
});

describe('a tool switch turned off during an active answer', () => {
  it.each(['webSearch', 'kiloTools'] satisfies readonly ChatFlagName[])(
    'updates the live gate for %s and notifies its listeners before persistence',
    async flag => {
      mcp.tools.push({ definition: { name: 'mcp_kilo_read-file' } });
      storedTools = [...BASE, ...SETTINGS, 'mcp_kilo_read-file'];
      await say(opened, { text: 'first', images: [] }, { model: 'kilo/one', effort: null });
      await settled();
      const gate = answeringGate;
      if (gate === undefined) {
        throw new Error('the answering fiber had no chat tool gate');
      }
      const enabled = () =>
        flag === 'webSearch' ? gate.webSearchEnabled() : gate.kiloToolsEnabled();
      expect(enabled()).toBe(true);
      const revoked = vi.fn<() => void>();
      const unsubscribe = gate.onRevoked(flag, revoked);
      const writeGate = Promise.withResolvers<undefined>();
      if (flag === 'webSearch') {
        choiceWrites.gate = writeGate.promise;
      } else {
        mcp.writeGate = writeGate.promise;
      }

      const tapping = setChatFlag({ sessionId: opened, place, flag, next: false });
      await until(
        () =>
          (flag === 'webSearch' ? snapshotOf(opened).webSearch : snapshotOf(opened).kiloTools)
            .kind === 'picking'
      );
      expect(enabled()).toBe(false);
      expect(revoked).toHaveBeenCalledOnce();
      writeGate.resolve(undefined);
      await tapping;
      await settled();

      expect(clonesMade).toBe(0);
      expect(snapshotOf(opened)).toMatchObject({ status: 'working' });
      expect(
        flag === 'webSearch' ? snapshotOf(opened).webSearch : snapshotOf(opened).kiloTools
      ).toMatchObject({ kind: 'saved', choice: false, application: 'moving' });
      expect(enabled()).toBe(false);

      failCloneFor = opened;
      finish?.();
      await settled();

      expect(
        flag === 'webSearch' ? snapshotOf(opened).webSearch : snapshotOf(opened).kiloTools
      ).toEqual({ kind: 'saved', choice: false, application: 'behind' });
      expect(enabled()).toBe(false);
      unsubscribe();
    }
  );

  it('shares the live gate and search budget with the session open context', async () => {
    await say(opened, { text: 'first', images: [] }, { model: 'kilo/one', effort: null });
    await settled();
    if (
      sessionGate === undefined ||
      answeringGate === undefined ||
      sessionSearches === undefined ||
      answeringSearches === undefined
    ) {
      throw new Error('the session or answering fiber had no chat tool gate or search budget');
    }
    expect(unboundSessionGate).toEqual({ webSearch: false, kiloTools: false });
    expect(sessionGate).toBe(answeringGate);
    expect(sessionSearches).toBe(answeringSearches);
    expect(sessionSearches.current).toBe(answeringSearches.current);
    expect(sessionGate.webSearchEnabled()).toBe(true);
    expect(sessionGate.kiloToolsEnabled()).toBe(true);
    const revoked = vi.fn<() => void>();
    sessionGate.onRevoked('webSearch', revoked);
    const writeGate = Promise.withResolvers<undefined>();
    choiceWrites.gate = writeGate.promise;

    const tapping = setChatFlag({ sessionId: opened, place, flag: 'webSearch', next: false });
    await until(() => snapshotOf(opened).webSearch.kind === 'picking');
    expect(sessionGate.webSearchEnabled()).toBe(false);
    expect(revoked).toHaveBeenCalledOnce();
    writeGate.resolve(undefined);
    await tapping;
    await settled();
    finish?.();
    await settled();
  });

  it('shares the live gate and search budget with a reopened session', async () => {
    const previousGate = sessionGate;
    const previousSearches = sessionSearches;
    await releaseChat(opened);
    continued = [];
    storedChat(opened, place);

    await enterChat(place, opened);
    await settled();

    expect(continued).toContain(opened);
    if (sessionGate === undefined || sessionSearches === undefined) {
      throw new Error('the reopened session had no chat tool gate or search budget');
    }
    const gate = sessionGate;
    const searches = sessionSearches;
    expect(gate).not.toBe(previousGate);
    expect(searches).not.toBe(previousSearches);
    expect(unboundSessionGate).toEqual({ webSearch: false, kiloTools: false });
    await say(opened, { text: 'first', images: [] }, { model: 'kilo/one', effort: null });
    await settled();

    expect(answeringGate).toBe(gate);
    expect(answeringSearches).toBe(searches);
    expect(answeringSearches?.current).toBe(searches.current);
    expect(gate.webSearchEnabled()).toBe(true);
    expect(gate.kiloToolsEnabled()).toBe(true);
    finish?.();
    await settled();
  });

  it('refuses tool groups while a reopened session is bound but not yet installed', async () => {
    await releaseChat(opened);
    continued = [];
    storedChat(opened, place);
    const gate = Promise.withResolvers<undefined>();
    questionRead.gate = gate.promise;
    const entering = enterChat(place, opened);
    try {
      await until(() => questionRead.started);
      if (sessionGate === undefined) {
        throw new Error('the reopening session had no chat tool gate');
      }
      expect(sessionGate.webSearchEnabled()).toBe(false);
      expect(sessionGate.kiloToolsEnabled()).toBe(false);
    } finally {
      questionRead.gate = undefined;
      gate.resolve(undefined);
      await entering;
    }
    await settled();
    expect(sessionGate.webSearchEnabled()).toBe(true);
    expect(sessionGate.kiloToolsEnabled()).toBe(true);
    await releaseChat(opened);
  });

  it('starts each question on a fresh search budget without clearing the previous one', async () => {
    await say(opened, { text: 'first', images: [] }, { model: 'kilo/one', effort: null });
    await settled();
    const first = answeringSearches?.current;
    if (first === undefined) {
      throw new Error('the answering fiber had no search budget');
    }
    first.used = 3;
    first.attempts = 4;
    first.answered = 2;
    finish?.();
    await settled();

    await say(opened, { text: 'second', images: [] }, { model: 'kilo/one', effort: null });
    await settled();
    const second = answeringSearches?.current;

    expect(second).not.toBe(first);
    expect(second).toEqual({ used: 0, attempts: 0, answered: 0 });
    expect(first).toEqual({ used: 3, attempts: 4, answered: 2 });
    finish?.();
    await settled();
  });

  it('lets calls observe the restored choice if persisting the disabled switch is refused', async () => {
    await say(opened, { text: 'first', images: [] }, { model: 'kilo/one', effort: null });
    await settled();
    const gate = answeringGate;
    if (gate === undefined) {
      throw new Error('the answering fiber had no chat tool gate');
    }
    const writeGate = Promise.withResolvers<undefined>();
    choiceWrites.gate = writeGate.promise;
    choiceWrites.refuse = 1;

    const tapping = setChatFlag({ sessionId: opened, place, flag: 'webSearch', next: false });
    await until(() => snapshotOf(opened).webSearch.kind === 'picking');
    expect(gate.webSearchEnabled()).toBe(false);
    writeGate.resolve(undefined);
    await expect(tapping).rejects.toThrow('the choice could not be written');

    expect(gate.webSearchEnabled()).toBe(true);
    expect(snapshotOf(opened).webSearch).toEqual({
      kind: 'refused',
      was: { choice: null, application: 'current' },
    });
  });
});

describe('a flag applied after an answer', () => {
  it.each(['webSearch', 'kiloTools'] satisfies readonly ChatFlagName[])(
    'keeps %s moving until a deferred move settles and reports its refusal',
    async flag => {
      mcp.tools.push({ definition: { name: 'mcp_kilo_read-file' } });
      storedTools = [...BASE, ...SETTINGS, 'mcp_kilo_read-file'];
      await say(opened, { text: 'first', images: [] }, { model: 'kilo/one', effort: null });
      await settled();
      await setChatFlag({ sessionId: opened, place, flag, next: false });
      const readFlag = () =>
        flag === 'webSearch' ? snapshotOf(opened).webSearch : snapshotOf(opened).kiloTools;
      const whileAnswering = readFlag();
      failCloneFor = opened;
      finish?.();
      await settled();

      expect(whileAnswering).toMatchObject({ kind: 'saved', application: 'moving' });
      expect(readFlag()).toEqual({ kind: 'saved', choice: false, application: 'behind' });
      failCloneFor = undefined;
      await retryChatFlag({ sessionId: opened, place, flag });
      expect(readFlag()).toEqual({ kind: 'saved', choice: false, application: 'current' });
    }
  );
});

describe('account teardown preserving non-flag work', () => {
  it('waits for a kept-question read before sign-out may wipe it', async () => {
    failAnswerFor = opened;
    await say(opened, { text: 'failed', images: [] }, { model: 'kilo/one', effort: null });
    await settled();
    failAnswerFor = undefined;
    const gate = Promise.withResolvers<undefined>();
    questionRead.gate = gate.promise;
    const sending = say(
      opened,
      { text: 'replacement', images: [] },
      { model: 'kilo/one', effort: null }
    );
    await settled();
    expect(questionRead.started).toBe(true);
    const teardown = { finished: false };
    const releasing = (async () => {
      await releaseEveryChat();
      teardown.finished = true;
    })();
    await settled();
    const finishedBeforeRead = teardown.finished;
    if (finishedBeforeRead) {
      storedQuestions.clear();
    }
    gate.resolve(undefined);
    await Promise.all([sending, releasing]);
    if (!finishedBeforeRead) {
      storedQuestions.clear();
    }
    await settled();

    expect(finishedBeforeRead).toBe(false);
    expect(storedQuestions.size).toBe(0);
    expect(snapshotOf(opened).asked).toBeNull();
  });

  it('finishes preference migration before account switch returns', async () => {
    storedQuestions.set(`${choiceWrites.scope}:${opened}`, 'off');
    mcp.enabled.set(opened, false);
    const gate = Promise.withResolvers<undefined>();
    choiceWrites.gate = gate.promise;
    const sending = say(opened, { text: 'moved', images: [] }, { model: 'kilo/two', effort: null });
    await settled();
    /* The copy is made and its choice is already being carried across, while
       the row still names the session the chat moved off: the row is the last
       durable step of a move, so nothing between the copy and the install can
       leave it naming a session the map does not hold. */
    expect(clonesMade).toBe(1);
    expect(storedQuestions.get(`${choiceWrites.scope}:${opened}`)).toBeUndefined();
    let finished = false;
    const releasing = (async () => {
      await releaseEveryChat();
      finished = true;
    })();
    await settled();
    const finishedBeforeCopy = finished;
    gate.resolve(undefined);
    await Promise.all([sending, releasing]);
    opened = 's2';
    await enterChat(place, opened);

    expect(finishedBeforeCopy).toBe(false);
    expect(storedQuestions.get(`${choiceWrites.scope}:${opened}`)).toBe('off');
    expect(snapshotOf(opened).webSearch).toMatchObject({ kind: 'saved', choice: false });
    expect(snapshotOf(opened).kiloTools).toMatchObject({ kind: 'saved', choice: false });
  });

  it('does not detach a held close while a start is discovering', async () => {
    await releaseChat(opened);
    await enterChat(place, opened);
    const discovery = Promise.withResolvers<undefined>();
    mcp.ensure.mockImplementationOnce(async () => {
      await discovery.promise;
      return { status: 'ready', tools: [] };
    });
    const starting = startChat(place, { model: 'kilo/one', effort: null });
    await settled();
    const closeGate = Promise.withResolvers<undefined>();
    closing = closeGate.promise;
    let finished = false;
    vi.useFakeTimers();
    const releasing = (async () => {
      await releaseEveryChat();
      finished = true;
    })();
    try {
      await vi.advanceTimersByTimeAsync(1_100);
    } finally {
      vi.useRealTimers();
    }
    const finishedBeforeClose = finished;
    discovery.resolve(undefined);
    await starting;
    closeGate.resolve(undefined);
    await releasing;

    expect(finishedBeforeClose).toBe(false);
    expect(snapshotOf(opened).status).toBe('opening');
  });
});

describe('account teardown during a flag turn', () => {
  it('cancels a never-settling flag persist and fences its late continuation', async () => {
    const gate = Promise.withResolvers<undefined>();
    choiceWrites.gate = gate.promise;
    const picking = setChatFlag({
      sessionId: opened,
      place: null,
      flag: 'webSearch',
      next: false,
    });
    await settled();
    let finished = false;
    const releasing = (async () => {
      await releaseEveryChat();
      finished = true;
    })();
    try {
      await vi.waitFor(
        () => {
          expect(finished).toBe(true);
        },
        { timeout: 1_500 }
      );
    } finally {
      storedQuestions.clear();
      gate.resolve(undefined);
      await Promise.all([picking, releasing]);
    }
    await settled();
    expect(storedQuestions.size).toBe(0);
    expect(snapshotOf(opened).webSearch.kind).toBe('reading');
    expect(snapshotOf('s2').model).toBe('');
  });

  it('waits for a flag session move once application has started', async () => {
    const gate = Promise.withResolvers<undefined>();
    cloning = gate.promise;
    const picking = setChatFlag({
      sessionId: opened,
      place,
      flag: 'webSearch',
      next: false,
    });
    await settled();
    expect(clonesMade).toBe(1);
    let finished = false;
    const releasing = (async () => {
      await releaseEveryChat();
      finished = true;
    })();
    await settled();
    const finishedBeforeMove = finished;
    gate.resolve(undefined);
    await Promise.all([picking, releasing]);

    expect(finishedBeforeMove).toBe(false);
    expect(storedQuestions.get(`${choiceWrites.scope}:s2`)).toBe('off');
    expect(snapshotOf('s2').model).toBe('');
  });
});

describe('releasing a chat with queued operations', () => {
  it('releases the successor after a pending flag turn and its waiting successor settle', async () => {
    const gate = Promise.withResolvers<undefined>();
    choiceWrites.gate = gate.promise;
    const picking = setChatFlag({
      sessionId: opened,
      place,
      flag: 'webSearch',
      next: false,
    });
    await settled();
    const waiting = setChatFlag({
      sessionId: opened,
      place: null,
      flag: 'webSearch',
      next: true,
    });
    const releasing = releaseChat(opened);
    gate.resolve(undefined);
    await Promise.all([picking, waiting, releasing]);

    expect(clonesMade).toBe(1);
    expect(snapshotOf('s2').model).toBe('');
  });

  it('settles a release without skipping a reopen waiting behind it', async () => {
    await releaseChat(opened);
    await enterChat(place, opened);
    continued = [];
    const gate = Promise.withResolvers<undefined>();
    closing = gate.promise;
    const releasing = releaseChat(opened);
    await settled();
    const reopening = enterChat(place, opened);
    gate.resolve(undefined);
    await Promise.all([releasing, reopening]);

    expect(continued).toEqual([opened]);
    expect(snapshotOf(opened).model).toBe('kilo/one');
  });

  it('cancels and forgets unopened flags before sign-out or account switch can continue', async () => {
    const gate = Promise.withResolvers<undefined>();
    choiceWrites.gate = gate.promise;
    const picking = setChatFlag({
      sessionId: 'unopened',
      place: null,
      flag: 'webSearch',
      next: false,
    });
    await settled();
    const waiting = setChatFlag({
      sessionId: 'unopened',
      place: null,
      flag: 'webSearch',
      next: true,
    });
    await releaseEveryChat();
    expect(snapshotOf('unopened').webSearch.kind).toBe('reading');
    gate.resolve(undefined);
    await Promise.all([picking, waiting]);

    expect(storedQuestions.get(`${choiceWrites.scope}:unopened`)).toBeUndefined();
    expect(snapshotOf('unopened').webSearch.kind).toBe('reading');
  });
});

describe('signing out when a chat refuses to close', () => {
  it('ends the chats after it and still resolves, so the wipe runs', async () => {
    /* The conversation is written as the scope closes, and a database that is
       full or already shut refuses. Sign-out runs the wipe straight after this,
       so one refusal must not leave every later chat live, the runtimes
       undisposed, or reach the caller as a failed sign-out that never wipes. */
    await releaseChat(opened);
    storedChat('other', place);
    await enterChat(place, 'other');
    await enterChat(place, opened);
    released.length = 0;
    const warnings: string[] = [];
    const warned = vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
      warnings.push(args.join(' '));
    });
    refuseCloseFor = 'other';
    try {
      await releaseEveryChat();
    } finally {
      refuseCloseFor = undefined;
      warned.mockRestore();
    }

    /* The refusing chat was attempted, and the one after it was closed. */
    expect(released).toEqual(['other', opened]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('could not be closed');
    /* Both were retired even though one close failed: a queue or a state left
       behind would strand the chat, which nothing can close a second time. */
    expect(snapshotOf('other').status).toBe('opening');
    expect(snapshotOf(opened).status).toBe('opening');

    continued = [];
    await enterChat(place, 'other');

    expect(continued).toEqual(['other']);
    expect(snapshotOf('other')).toMatchObject({ status: 'idle', turns: [TURN] });

    await releaseChat('other');
  });
});

describe('deleting a chat that was never opened', () => {
  it('forgets the state the row left behind', async () => {
    change('never-opened', { status: 'working' });
    expect(snapshotOf('never-opened').status).toBe('working');

    await releaseChat('never-opened');

    /* Forgotten: the next read starts a fresh state rather than the stale one. */
    expect(snapshotOf('never-opened').status).toBe('opening');
  });
});

describe('where a chat belongs', () => {
  it('answers the same object for the same account and organization', () => {
    /* A screen reads this on every render; a fresh object would re-run the
       open effect each time and reopen a chat a model switch just moved. */
    expect(chatPlaceOf('user-1', null)).toBe(chatPlaceOf('user-1', null));
    expect(chatPlaceOf('user-1', 'org-1')).toBe(chatPlaceOf('user-1', 'org-1'));
  });

  it('keeps scopes apart and answers nothing without a user', () => {
    expect(chatPlaceOf('user-1', null)).not.toBe(chatPlaceOf('user-2', null));
    expect(chatPlaceOf('user-1', null)?.chatScope).toBe('user-1:personal');
    expect(chatPlaceOf('user-1', 'org-1')?.chatScope).toBe('user-1:org-1');
    expect(chatPlaceOf(null, null)).toBeNull();
    expect(chatPlaceOf('', 'org-1')).toBeNull();
  });
});

describe('a question asked before the session has opened', () => {
  it('waits for the open rather than vanishing', async () => {
    await releaseChat(opened);
    asked.length = 0;

    /* No await: this is a person typing while the screen is still opening the
       chat, which is exactly the window the question used to be dropped in. */
    storedChat('later', place);
    const entering = enterChat(place, 'later');
    await say('later', { text: 'typed early', images: [] }, { model: 'kilo/one', effort: null });
    await entering;
    await settled();

    expect(asked).toEqual([{ sessionId: 'later', text: 'typed early' }]);
  });

  it('says so rather than reporting success when the chat is not there', async () => {
    await releaseChat(opened);
    asked.length = 0;

    await say(opened, { text: 'into nothing', images: [] }, { model: 'kilo/one', effort: null });
    await settled();

    expect(asked).toEqual([]);
    /* The question is on screen with a Retry under it, which is what every
       other question that never reached the model gets. */
    expect(snapshotOf(opened)).toMatchObject({ status: 'idle', asked: 'into nothing' });
    expect(snapshotOf(opened).failed).not.toBeNull();
  });
});

describe('the effort a chat asks with', () => {
  it('moves the chat onto the effort a question is asked with', async () => {
    await say(opened, { text: 'think hard', images: [] }, { model: 'kilo/one', effort: 'high' });
    await settled();

    expect(clonedWith).toEqual({ effort: 'high' });
    expect(snapshotOf(opened)).toMatchObject({ sessionId: 's2', effort: 'high' });
    expect(asked.at(-1)).toEqual({ sessionId: 's2', text: 'think hard' });
  });

  it('reports the effort it moved onto in the record the details sheet reads', async () => {
    await say(opened, { text: 'think hard', images: [] }, { model: 'kilo/one', effort: 'high' });
    await settled();

    expect(snapshotOf(opened).record.effort).toBe('high');
  });

  it('reports the model default after a move back onto it', async () => {
    change(opened, { effort: 'high', record: { ...snapshotOf(opened).record, effort: 'high' } });

    await say(opened, { text: 'plain', images: [] }, { model: 'kilo/one', effort: null });
    await settled();

    expect(snapshotOf(opened).record.effort).toBeNull();
  });

  it('moves back onto the model default when the effort is cleared', async () => {
    change(opened, { effort: 'high' });

    await say(opened, { text: 'plain', images: [] }, { model: 'kilo/one', effort: null });
    await settled();

    expect(clonedWith).toEqual({ effort: 'default' });
    expect(snapshotOf(opened).effort).toBeNull();
  });

  it('keeps the session when the question asks with the effort it already has', async () => {
    change(opened, { effort: 'low' });

    await say(opened, { text: 'again', images: [] }, { model: 'kilo/one', effort: 'low' });
    await settled();

    expect(clonedWith).toBeUndefined();
    expect(asked.at(-1)).toEqual({ sessionId: 's1', text: 'again' });
  });

  it('reopens a stored chat with the effort it was opened with', async () => {
    await releaseChat(opened);
    storedEffort = 'medium';
    storedChat('stored', place);

    await enterChat(place, 'stored');

    expect(snapshotOf('stored')).toMatchObject({ status: 'idle', effort: 'medium' });
    await releaseChat('stored');
  });

  it('keeps a pending composer selection picked while a stored chat opens', async () => {
    await releaseChat(opened);
    storedChat('stored', place);
    const gate = Promise.withResolvers<undefined>();
    questionRead.gate = gate.promise;
    const entering = enterChat(place, 'stored');
    await settled();
    expect(questionRead.started).toBe(true);
    const selection = { model: 'kilo/picked', effort: 'high' as const, variant: 'deep' };
    change('stored', { selection });

    gate.resolve(undefined);
    await entering;
    await settled();
    questionRead.gate = undefined;

    expect(snapshotOf('stored').selection).toEqual(selection);
    await releaseChat('stored');
  });

  it('asks a retry with the effort the question was asked with', async () => {
    change(opened, { effort: 'high' });
    failAnswerFor = 's1';
    await say(opened, { text: 'think hard', images: [] }, { model: 'kilo/one', effort: 'high' });
    await settled();
    failAnswerFor = undefined;
    /* The chat is back on the default, so only the remembered effort can move it. */
    change(opened, { effort: null });

    await retryChat(opened);
    await settled();

    expect(clonedWith).toEqual({ effort: 'high' });
    expect(asked.at(-1)).toEqual({ sessionId: 's2', text: 'think hard' });
  });
});

describe('custom backend question targets', () => {
  const backend: StoredChatBackend = {
    id: 'custom-server',
    revision: 1,
    name: 'Custom',
    baseUrl: 'https://custom.example/v1',
    apiKind: 'chat_completions',
    apiKey: '',
    headers: {},
    models: [{ id: 'same-model', name: 'Model', tools: false, images: false, reasoning: false }],
    allowLocalHttp: false,
  };

  it('drops all tool definitions when a queued question moves onto a text-only backend', async () => {
    backendState.profiles = [backend];
    storedTools = [...BASE, ...SETTINGS];
    const target = backendTargetId(backend, 'same-model');
    await say(opened, { text: 'first', images: [] }, { model: 'kilo/one', effort: null });
    await settled();
    await say(opened, { text: 'second', images: [] }, { model: target, effort: null });
    expect(waitingWords(opened)).toEqual(['second']);
    finish?.();
    await settled();
    expect(clonedWith).toEqual({ model: target, tools: [] });
    expect(snapshotOf(opened).model).toBe(target);
    expect(asked.at(-1)?.text).toBe('second');
  });

  it.each([
    ['deleted', 'modelChat.backends.deletedBackend'],
    ['edited', 'modelChat.backends.staleBackend'],
  ] as const)(
    'keeps a queued question on its original target after the backend is %s',
    async (mutation, errorKey) => {
      backendState.profiles = [backend];
      const target = backendTargetId(backend, 'same-model');
      await say(opened, { text: 'first', images: [] }, { model: 'kilo/one', effort: null });
      await settled();
      await say(opened, { text: 'custom question', images: [] }, { model: target, effort: null });
      expect(waitingWords(opened)).toEqual(['custom question']);

      backendState.profiles = mutation === 'deleted' ? [] : [{ ...backend, revision: 2 }];
      finish?.();
      await settled();

      expect(asked).toEqual([{ sessionId: 's1', text: 'first' }]);
      expect(clonedWith).toBeUndefined();
      expect(snapshotOf(opened)).toMatchObject({
        model: 'kilo/one',
        turns: [TURN],
        status: 'idle',
        asked: 'custom question',
        askedModel: target,
        waiting: [],
        failed: i18n.t(errorKey),
        failureKey: errorKey,
      });
      expect(await askedIn(opened)).toEqual({
        text: 'custom question',
        model: target,
        effort: null,
        images: [],
        after: 1,
        failureKey: errorKey,
      });

      await retryChat(opened);
      await settled();

      expect(asked).toEqual([{ sessionId: 's1', text: 'first' }]);
      expect(snapshotOf(opened)).toMatchObject({
        model: 'kilo/one',
        asked: 'custom question',
        askedModel: target,
        failed: i18n.t(errorKey),
        failureKey: errorKey,
      });

      // Closing and restoring must not replace the remembered target with Kilo.
      await releaseChat(opened);
      await enterChat(place, opened);
      expect(snapshotOf(opened)).toMatchObject({
        model: 'kilo/one',
        asked: 'custom question',
        askedModel: target,
        turns: [TURN],
      });
      await retryChat(opened);
      await settled();
      expect(asked).toEqual([{ sessionId: 's1', text: 'first' }]);
      expect(snapshotOf(opened).failed).toBe(i18n.t(errorKey));
    }
  );

  it.each([
    ['deleted', 'modelChat.backends.deletedBackend'],
    ['edited', 'modelChat.backends.staleBackend'],
  ] as const)(
    'reports a pending tool change after an answering backend is %s and retains the queue',
    async (mutation, errorKey) => {
      backendState.profiles = [backend];
      const target = backendTargetId(backend, 'same-model');
      await releaseChat(opened);
      opened = await startChat(place, { model: target, effort: null });
      await say(opened, { text: 'first', images: [] }, { model: target, effort: null });
      await settled();
      await say(
        opened,
        { text: 'queued custom question', images: [] },
        { model: target, effort: null }
      );
      await say(
        opened,
        { text: 'queued Kilo question', images: [] },
        { model: 'kilo/one', effort: null }
      );
      await refreshChatTools();

      backendState.profiles = mutation === 'deleted' ? [] : [{ ...backend, revision: 2 }];
      finish?.();
      await settled();

      expect(asked).toEqual([{ sessionId: 's1', text: 'first' }]);
      expect(clonedWith).toBeUndefined();
      expect(snapshotOf(opened)).toMatchObject({
        model: target,
        turns: [TURN],
        status: 'idle',
        asked: null,
        askedModel: null,
        waiting: [
          { text: 'queued custom question', images: [] },
          { text: 'queued Kilo question', images: [] },
        ],
        failed: i18n.t(errorKey),
        failureKey: errorKey,
      });

      // Retry reattempts the tool move without losing either queued target.
      await retryChat(opened);
      expect(snapshotOf(opened).failed).toBe(i18n.t(errorKey));
      expect(waitingWords(opened)).toEqual(['queued custom question', 'queued Kilo question']);
      expect(asked).toHaveLength(1);

      // Only an explicit valid choice can move off the invalid backend.
      await say(
        opened,
        { text: 'explicit Kilo recovery', images: [] },
        { model: 'kilo/one', effort: null }
      );
      await settled();
      expect(snapshotOf(opened)).toMatchObject({
        model: 'kilo/one',
        failed: null,
        failureKey: null,
      });
      finish?.();
      await settled();

      expect(asked.map(one => one.text)).toEqual(['first', 'explicit Kilo recovery']);
      expect(snapshotOf(opened)).toMatchObject({
        asked: 'queued custom question',
        askedModel: target,
        waiting: [{ text: 'queued Kilo question', images: [] }],
        failed: i18n.t(errorKey),
        failureKey: errorKey,
      });
      expect(await askedIn(snapshotOf(opened).sessionId)).toEqual({
        text: 'queued custom question',
        model: target,
        effort: null,
        images: [],
        after: 1,
        failureKey: errorKey,
      });
      await retryChat(opened);
      expect(asked).toHaveLength(2);
      expect(snapshotOf(opened).askedModel).toBe(target);

      await say(
        opened,
        { text: 'explicit replacement question', images: [] },
        { model: 'kilo/one', effort: null }
      );
      await settled();
      finish?.();
      await settled();
      expect(asked.map(one => one.text)).toEqual([
        'first',
        'explicit Kilo recovery',
        'queued Kilo question',
        'explicit replacement question',
      ]);
      expect(snapshotOf(opened)).toMatchObject({
        model: 'kilo/one',
        asked: 'explicit replacement question',
        askedModel: 'kilo/one',
        waiting: [],
        failed: null,
        failureKey: null,
      });
    }
  );

  it('retries a retained tool change explicitly when its original target is available again', async () => {
    backendState.profiles = [backend];
    const target = backendTargetId(backend, 'same-model');
    await releaseChat(opened);
    opened = await startChat(place, { model: target, effort: null });
    await say(opened, { text: 'first', images: [] }, { model: target, effort: null });
    await settled();
    await say(opened, { text: 'second', images: [] }, { model: target, effort: null });
    await refreshChatTools();
    backendState.profiles = [];
    finish?.();
    await settled();
    expect(snapshotOf(opened).failed).toBe(i18n.t('modelChat.backends.deletedBackend'));
    expect(waitingWords(opened)).toEqual(['second']);

    backendState.profiles = [backend];
    // Becoming valid does not automatically send anything or select Kilo.
    expect(asked.map(one => one.text)).toEqual(['first']);
    await retryChat(opened);
    await settled();

    expect(asked.map(one => one.text)).toEqual(['first', 'second']);
    expect(snapshotOf(opened)).toMatchObject({
      model: target,
      asked: 'second',
      askedModel: target,
      waiting: [],
      failed: null,
      failureKey: null,
    });
  });

  it('reports a failure after a move on the resulting session and retries there', async () => {
    backendState.profiles = [backend];
    const target = backendTargetId(backend, 'same-model');
    failForgetFor = opened;

    await say(opened, { text: 'custom question', images: [] }, { model: target, effort: null });

    expect(asked).toEqual([]);
    expect(snapshotOf(opened)).toMatchObject({
      sessionId: 's2',
      model: target,
      asked: 'custom question',
      askedModel: target,
      failed: 'session cleanup failed after move',
      failureKey: 'common.somethingWentWrong',
    });
    expect(await askedIn('s1')).toBeNull();
    expect(await askedIn('s2')).toEqual({
      text: 'custom question',
      model: target,
      effort: null,
      images: [],
      failureKey: 'common.somethingWentWrong',
    });

    // The route still names s1; Retry must follow the installed custom session.
    await retryChat(opened);
    await settled();

    expect(asked).toEqual([{ sessionId: 's2', text: 'custom question' }]);
    finish?.();
    await settled();
    expect(snapshotOf(opened)).toMatchObject({
      asked: null,
      askedModel: null,
      failed: null,
      failureKey: null,
    });
    expect(await askedIn('s2')).toBeNull();
  });

  it('keeps the chat on the session it moved off when the copy has no history', async () => {
    backendState.profiles = [backend];
    const target = backendTargetId(backend, 'same-model');
    /* The person's own choice on the session the chat is on, written as the
       switch writes it so it can be read back under the id it belongs to. */
    storedQuestions.set('chat-web-search:s1', 'off');
    mcp.enabled.set('s1', false);
    failHistoryFor = 's2';

    await say(opened, { text: 'custom question', images: [] }, { model: target, effort: null });
    await settled();

    /* Nothing durable moved, because the copy was read before the first write:
       the row still names the old session and the copy is released rather than
       left running with nothing holding it. */
    expect(released).toContain('s2');
    expect(scopes.of('s1')).toBe(place.chatScope);
    expect(scopes.of('s2')).toBeNull();
    expect(storedQuestions.get('chat-web-search:s1')).toBe('off');
    expect(storedQuestions.get('chat-web-search:s2')).toBeUndefined();
    expect(mcp.enabled.get('s1')).toBe(false);
    expect(mcp.enabled.has('s2')).toBe(false);
    expect(snapshotOf('s1').failed).toContain('history unreadable');
  });

  it('removes the copy the store wrote when the history cannot be read', async () => {
    backendState.profiles = [backend];
    const target = backendTargetId(backend, 'same-model');
    /* The person's own choices on the session the chat is on, so a cleanup that
       took them would be told from one that left them alone. */
    storedQuestions.set('chat-web-search:s1', 'off');
    mcp.enabled.set('s1', false);
    failHistoryFor = 's2';

    await say(opened, { text: 'custom question', images: [] }, { model: target, effort: null });
    await settled();

    /* The clone writes the copy's `sessions`, `turns` and `parts` rows eagerly,
       and no `chats` row names the copy, so nothing else ever reaches them: a
       sign-out wiping the list would leave a copy of the conversation behind. */
    expect(deletedSessions).toContain('s2');
    expect(storedQuestions.get('chat-web-search:s1')).toBe('off');
    expect(mcp.enabled.get('s1')).toBe(false);
    expect(snapshotOf('s1').failed).toContain('history unreadable');
  });

  it('restores the source choice when the preference move fails halfway', async () => {
    backendState.profiles = [backend];
    const target = backendTargetId(backend, 'same-model');
    storedQuestions.set('chat-web-search:s1', 'off');
    /* Refused once the source key is already gone, which is the half-applied
       step the reverse move could not repair. */
    moveChoiceFailure.next = true;

    await say(opened, { text: 'custom question', images: [] }, { model: target, effort: null });
    await settled();

    /* The chat stays on the session it moved off, and its explicit choice is
       still there for the next tap and the next open to read. */
    expect(snapshotOf('s1').sessionId).toBe('s1');
    expect(snapshotOf('s1').failed).toBe('the choice could not be moved');
    expect(storedQuestions.get('chat-web-search:s1')).toBe('off');
    expect(storedQuestions.get('chat-web-search:s2')).toBeUndefined();
  });

  it('retains the target when the custom request fails after a successful move', async () => {
    backendState.profiles = [backend];
    const target = backendTargetId(backend, 'same-model');
    failAnswerFor = 's2';

    await say(opened, { text: 'custom question', images: [] }, { model: target, effort: null });
    await settled();

    expect(snapshotOf(opened)).toMatchObject({
      sessionId: 's2',
      model: target,
      status: 'idle',
      asked: 'custom question',
      askedModel: target,
      turns: [TURN],
    });
    expect(snapshotOf(opened).failed).not.toBeNull();
    expect(await askedIn('s2')).toEqual({
      text: 'custom question',
      model: target,
      effort: null,
      images: [],
      failureKey: 'common.somethingWentWrong',
    });

    backendState.profiles = [];
    await retryChat(opened);
    await settled();

    expect(asked).toEqual([{ sessionId: 's2', text: 'custom question' }]);
    expect(snapshotOf(opened).failed).toBe(i18n.t('modelChat.backends.deletedBackend'));
  });

  it('replaces a failed question target when the person asks a different question', async () => {
    const target = backendTargetId(backend, 'same-model');
    await say(
      opened,
      { text: 'invalid custom question', images: [] },
      { model: target, effort: null }
    );
    expect(snapshotOf(opened).askedModel).toBe(target);

    await say(
      opened,
      { text: 'a new Kilo question', images: [] },
      { model: 'kilo/one', effort: null }
    );
    await settled();
    expect(await askedIn(opened)).toEqual({
      text: 'a new Kilo question',
      model: 'kilo/one',
      effort: null,
      images: [],
      failureKey: null,
    });
    finish?.();
    await settled();

    expect(snapshotOf(opened)).toMatchObject({ asked: null, askedModel: null });
    expect(await askedIn(opened)).toBeNull();
  });

  it('migrates old text-only questions on restore without treating their text as target metadata', async () => {
    await releaseChat(opened);
    const text = '{"text":"do not reinterpret me","model":"backend:missing:1:model"}';
    storedQuestions.set(`chat-asked:${opened}`, text);

    await enterChat(place, opened);

    expect(snapshotOf(opened)).toMatchObject({ asked: text, askedModel: 'kilo/one' });
    expect(await askedIn(opened)).toEqual({
      text,
      model: 'kilo/one',
      effort: null,
      images: [],
      failureKey: null,
    });
    expect(storedQuestions.has(`chat-asked:${opened}`)).toBe(false);
    expect(storedQuestions.get(`chat-asked-target:${opened}`)).toBe(
      JSON.stringify({ text, model: 'kilo/one', effort: null, images: [], failureKey: null })
    );
  });

  it('migrates an old question before restoring onto a different tool set', async () => {
    await releaseChat(opened);
    storedQuestions.set(`chat-asked:${opened}`, 'remembered before the upgrade');
    missingToolsFor = opened;

    await enterChat(place, opened);

    expect(snapshotOf(opened)).toMatchObject({
      sessionId: 's2',
      asked: 'remembered before the upgrade',
      askedModel: 'kilo/one',
    });
    expect(await askedIn('s1')).toBeNull();
    expect(await askedIn('s2')).toEqual({
      text: 'remembered before the upgrade',
      model: 'kilo/one',
      effort: null,
      images: [],
      failureKey: null,
    });
    expect(storedQuestions.has('chat-asked:s1')).toBe(false);
  });

  it('does not restore a new question record without its target as a Kilo question', async () => {
    await releaseChat(opened);
    storedQuestions.set(`chat-asked-target:${opened}`, JSON.stringify({ text: 'missing target' }));

    await enterChat(place, opened);
    await retryChat(opened);
    await settled();

    /* A record with no target is not one this version wrote, so it is not
       restored as a Kilo question and nothing is sent for it. It is also not a
       reason to refuse the open: the unreadable record reads as absent and is
       dropped, so the chat opens rather than failing on every entry. */
    expect(snapshotOf(opened)).toMatchObject({ status: 'idle', asked: null, askedModel: null });
    expect(snapshotOf(opened).failed).toBeNull();
    expect(storedQuestions.has(`chat-asked-target:${opened}`)).toBe(false);
    expect(asked).toEqual([]);
  });

  it('forgets both the text and target when the question is discarded', async () => {
    const target = backendTargetId(backend, 'same-model');
    await say(
      opened,
      { text: 'invalid custom question', images: [] },
      { model: target, effort: null }
    );
    storedQuestions.set(`chat-asked:${opened}`, 'old question');

    await releaseChat(opened);
    await forgetAsked(opened);
    await enterChat(place, opened);

    expect(await askedIn(opened)).toBeNull();
    expect(storedQuestions.has(`chat-asked:${opened}`)).toBe(false);
    expect(snapshotOf(opened)).toMatchObject({ asked: null, askedModel: null });
  });
});

describe('what a chat has used', () => {
  const answer = async (text: string, model: string) => {
    await say(opened, { text, images: [] }, { model, effort: null });
    await settled();
    finish?.();
    await settled();
  };

  it('counts each answer under its model and writes it down as the answer ends', async () => {
    await answer('one', 'kilo/one');
    await answer('two', 'kilo/one');

    const twice = { ...CALL, inputTokens: 20, outputTokens: 4, cacheReadTokens: 180, cost: 0.02 };
    expect(snapshotOf(opened).record).toMatchObject({
      usage: { 'kilo/one': twice },
      prompted: 102,
    });
    expect(recorded.get('s1')).toEqual({ 'kilo/one': twice });
  });

  it('keeps counting across a model switch, which opens a session counting from zero', async () => {
    await answer('one', 'kilo/one');
    await answer('two', 'kilo/two');

    expect(snapshotOf(opened).sessionId).toBe('s2');
    expect(snapshotOf(opened).record.usage).toEqual({ 'kilo/one': CALL, 'kilo/two': CALL });
    expect(recorded.get('s2')).toEqual({ 'kilo/one': CALL, 'kilo/two': CALL });
  });

  it('reads the count back when a stored chat is opened again', async () => {
    await answer('one', 'kilo/one');
    await releaseChat(opened);

    await enterChat(place, opened);
    await answer('two', 'kilo/one');

    expect(snapshotOf(opened).record.usage['kilo/one']).toMatchObject({
      inputTokens: 20,
      cost: 0.02,
    });
  });

  it('keeps the answer and the count when writing the count fails', async () => {
    recordFailure.next = true;
    await answer('one', 'kilo/one');

    expect(snapshotOf(opened)).toMatchObject({ status: 'idle', failed: null, failureKey: null });
    expect(snapshotOf(opened).record.usage).toEqual({ 'kilo/one': CALL });

    await answer('two', 'kilo/one');
    expect(recorded.get('s1')).toMatchObject({ 'kilo/one': { inputTokens: 20 } });
  });

  it('records routed tool rounds and summaries without replacing Auto, and retains them on reopen', async () => {
    await releaseChat(opened);
    const auto = 'kilo-auto/balanced';
    opened = await startChat(place, { model: auto, effort: null });
    await say(opened, { text: 'use a tool', images: [] }, { model: auto, effort: null });
    await settled();
    const current = snapshotOf(opened).sessionId;
    routedTotals.set(current, new Map([['vendor/first', CALL]]));
    emitEvent?.({ kind: 'done', model: 'vendor/first', usage: CALL, stop: 'tools' });
    await settled();
    expect(snapshotOf(opened).record.usage).toEqual({ 'vendor/first': CALL });
    expect(snapshotOf(opened).model).toBe(auto);

    const second = { ...CALL, inputTokens: 20, cost: 0.02 };
    const summary = { ...CALL, inputTokens: 30, cost: 0.003 };
    const expected = { 'vendor/first': CALL, 'vendor/second': second, 'vendor/summary': summary };
    routedTotals.set(current, new Map(Object.entries(expected)));
    emitEvent?.({ kind: 'done', model: 'vendor/second', usage: second, stop: 'end' });
    await settled();
    finish?.();
    await settled();

    expect(snapshotOf(opened).model).toBe(auto);
    expect(snapshotOf(opened).record.usage).toEqual(expected);
    expect(recorded.get(current)).toEqual(expected);
    await releaseChat(opened);
    await enterChat(place, current);
    expect(snapshotOf(current).record.usage).toEqual(expected);
    await answer('next model', 'kilo/one');
    expect(snapshotOf(current).record.usage).toEqual({ ...expected, 'kilo/one': CALL });
  });

  it('persists a completed summary even when no answer done event follows it', async () => {
    routedTotals.set(opened, new Map([['vendor/summary', CALL]]));
    failAnswerFor = opened;

    await say(
      opened,
      { text: 'after compaction', images: [] },
      { model: 'kilo/one', effort: null }
    );
    await settled();

    expect(snapshotOf(opened)).toMatchObject({ status: 'idle' });
    expect(snapshotOf(opened).failed).not.toBeNull();
    expect(snapshotOf(opened).record.usage).toEqual({ 'vendor/summary': CALL });
    expect(recorded.get(opened)).toEqual({ 'vendor/summary': CALL });
  });

  it('counts what the session reported before the person stopped the answer', async () => {
    routedTotals.set(opened, new Map([['vendor/summary', CALL]]));
    await say(
      opened,
      { text: 'after compaction', images: [] },
      { model: 'kilo/one', effort: null }
    );
    await settled();

    await stopChat(opened);
    await settled();

    expect(snapshotOf(opened).record.usage).toEqual({ 'vendor/summary': CALL });
    expect(recorded.get(opened)).toEqual({ 'vendor/summary': CALL });
  });

  it('counts nothing for a stopped call the provider never reported', async () => {
    await answer('one', 'kilo/one');
    await say(opened, { text: 'two', images: [] }, { model: 'kilo/one', effort: null });
    await settled();

    await stopChat(opened);
    await settled();

    expect(snapshotOf(opened).record.usage).toEqual({ 'kilo/one': CALL });
  });
});

describe('remote servers after a restart', () => {
  /* A registry imported again holds no chat and nothing discovered, which is
     what the app holds after it restarts. */
  beforeEach(() => {
    vi.resetModules();
  });

  const ALPHA = { definition: { name: 'mcp_alpha_read' } };

  it('discovers the remote servers after a chat starts, then adopts their tools', async () => {
    const fresh = await import('./registry');
    remote.offered.push(ALPHA);

    const started = await fresh.startChat(place, { model: 'kilo/one', effort: null });

    expect(openedWith?.tools).toEqual([...BASE, ...SETTINGS]);
    await settled();
    expect(remote.ensure).toHaveBeenCalledWith(place);
    await fresh.say(
      started,
      { text: 'use tools', images: [] },
      { model: 'kilo/one', effort: null }
    );
    await settled();

    expect(clonedWith).toEqual({
      tools: [...BASE, ...SETTINGS, 'mcp_alpha_read'],
    });
    await fresh.releaseChat(started);
  });

  it('discovers the remote servers after a stored chat opens on the names it holds now', async () => {
    const fresh = await import('./registry');
    const freshState = await import('./state');
    remote.offered.push(ALPHA);
    continuesWith = ['mcp_alpha_read'];
    storedChat('s9', place);

    await fresh.enterChat(place, 's9');
    await settled();

    expect(remote.ensure).toHaveBeenCalledWith(place);
    // Discovery did not run first, so the stored names did not resolve yet and
    // the chat opened immediately on the names the registry held locally.
    expect(clonedWith).toEqual({ tools: [...BASE, ...SETTINGS] });
    expect(freshState.snapshotOf('s9')).toMatchObject({ status: 'idle', turns: [TURN] });

    await fresh.say(
      's9',
      { text: 'after discovery', images: [] },
      { model: 'kilo/one', effort: null }
    );
    await settled();

    // Once discovery settled, the next question moved the chat onto the
    // discovered remote tool rather than keeping the local names.
    expect(clonedWith).toEqual({ tools: [...BASE, ...SETTINGS, 'mcp_alpha_read'] });
    expect(asked.at(-1)?.sessionId).toBe(freshState.snapshotOf('s9').sessionId);
    await fresh.releaseChat('s9');
  });

  it('discovers remote tools for a text-only chat so a later model switch offers them', async () => {
    const fresh = await import('./registry');
    const freshState = await import('./state');
    const backend: StoredChatBackend = {
      id: 'text-only',
      revision: 1,
      name: 'Text only',
      baseUrl: 'https://example.test/v1',
      apiKind: 'chat_completions',
      apiKey: '',
      headers: {},
      models: [{ id: 'plain', name: 'Plain', tools: false, images: false, reasoning: false }],
      allowLocalHttp: false,
    };
    backendState.profiles = [backend];
    storedModel = backendTargetId(backend, 'plain');
    storedChat('plain', place);
    remote.offered.push(ALPHA);

    await fresh.enterChat(place, 'plain');
    await settled();

    expect(remote.ensure).toHaveBeenCalledWith(place);
    await fresh.say(
      'plain',
      { text: 'use tools', images: [] },
      { model: 'kilo/one', effort: null }
    );
    await settled();

    expect(clonedWith).toEqual({
      model: 'kilo/one',
      tools: [...BASE, ...SETTINGS, 'mcp_alpha_read'],
    });
    expect(asked.at(-1)?.sessionId).toBe(freshState.snapshotOf('plain').sessionId);
    await fresh.releaseChat('plain');
  });
});

describe('tool visibility while reading', () => {
  it('publishes pending, running and resolved tools in order, then restores them after reopening', async () => {
    await say(opened, { text: 'check today', images: [] }, { model: 'kilo/one', effort: null });
    await settled();
    emitEvent?.({
      kind: 'toolCall',
      call: { id: 'c1', name: 'web_search', arguments: '{"query":"today"}' },
    });
    await settled();
    expect(asMessages(snapshotOf(opened)).at(-1)?.parts).toEqual([
      expect.objectContaining({ type: 'text', text: 'ok' }),
      expect.objectContaining({
        type: 'tool',
        tool: 'web_search',
        state: expect.objectContaining({ status: 'pending', input: { query: 'today' } }),
      }),
    ]);
    emitEvent?.({
      kind: 'done',
      usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
      stop: 'tools',
    });
    await settled();
    expect(snapshotOf(opened).answering[1]).toMatchObject({ state: { status: 'running' } });
    emitEvent?.({
      kind: 'toolResult',
      result: { callId: 'c1', body: 'today’s news', failed: false },
    });
    emitEvent?.({ kind: 'delta', text: 'Here is the news.' });
    await settled();
    const live = asMessages(snapshotOf(opened)).at(-1);
    expect(live?.parts.map(part => part.type)).toEqual(['text', 'tool', 'text']);
    expect(live?.parts[1]).toMatchObject({
      state: { status: 'completed', input: { query: 'today' }, output: 'today’s news' },
    });
    storedHistory = [
      {
        id: 't1',
        sessionId: opened,
        role: 'user',
        parts: [{ id: 'p1', kind: 'text', body: 'check today' }],
      },
      {
        id: 't2',
        sessionId: opened,
        role: 'assistant',
        parts: [
          { id: 'p2', kind: 'text', body: 'ok' },
          {
            id: 'p3',
            kind: 'toolCall',
            callId: 'c1',
            name: 'web_search',
            body: '{"query":"today"}',
          },
        ],
      },
      {
        id: 't3',
        sessionId: opened,
        role: 'user',
        parts: [
          { id: 'p4', kind: 'toolResult', callId: 'c1', body: 'today’s news', failed: false },
        ],
      },
      {
        id: 't4',
        sessionId: opened,
        role: 'assistant',
        parts: [{ id: 'p5', kind: 'text', body: 'Here is the news.' }],
      },
    ];
    finish?.();
    await settled();
    expect(snapshotOf(opened)).toMatchObject({ status: 'idle', answering: [], asked: null });
    const stored = asMessages(snapshotOf(opened));
    expect(stored.map(message => message.parts.map(part => part.type))).toEqual([
      ['text'],
      ['text', 'tool'],
      ['text'],
    ]);
    await releaseChat(opened);
    await enterChat(place, opened);
    expect(asMessages(snapshotOf(opened))).toEqual(stored);
  });

  it('shows a failed tool without failing the answer or adding a result bubble', async () => {
    await say(opened, { text: 'what time is it', images: [] }, { model: 'kilo/one', effort: null });
    await settled();
    emitEvent?.({ kind: 'toolCall', call: { id: 'c1', name: 'time', arguments: '{}' } });
    emitEvent?.({
      kind: 'toolResult',
      result: { callId: 'c1', body: 'clock unavailable', failed: true },
    });
    await settled();
    expect(snapshotOf(opened)).toMatchObject({ status: 'working', failureKey: null });
    const live = asMessages(snapshotOf(opened));
    expect(live).toHaveLength(2);
    expect(live.at(-1)?.parts[1]).toMatchObject({
      type: 'tool',
      state: { status: 'error', input: {}, error: 'clock unavailable' },
    });
    finish?.();
    await settled();
  });
});

describe('coalesced streaming answers', () => {
  it('reduces and publishes a burst once and commits a quiet trailing fragment on the window', async () => {
    useWindowTimers();
    try {
      await say(opened, { text: 'burst', images: [] }, { model: 'kilo/one', effort: null });
      await drain();
      /* The initial delta sits inside the window until it expires. */
      expect(answerText(opened)).toBe('');
      vi.advanceTimersByTime(16);
      expect(answerText(opened)).toBe('ok');

      let notifications = 0;
      const stop = watch(opened, () => {
        notifications += 1;
      });
      const reductionsBefore = answerPartCalls.count;
      for (let index = 0; index < 200; index += 1) {
        emitEvent?.({ kind: 'delta', text: 'x' });
      }
      await drain();

      /* The burst is still buffered: no reduction, no publication yet. */
      expect(answerPartCalls.count).toBe(reductionsBefore);
      expect(notifications).toBe(0);
      expect(answerText(opened)).toBe('ok');

      vi.advanceTimersByTime(16);
      expect(answerPartCalls.count - reductionsBefore).toBe(1);
      expect(notifications).toBe(1);
      expect(answerText(opened)).toBe(`ok${'x'.repeat(200)}`);
      stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a fixed non-resetting window across continuous input', async () => {
    useWindowTimers();
    try {
      await say(opened, { text: 'window', images: [] }, { model: 'kilo/one', effort: null });
      await drain();
      emitEvent?.({ kind: 'delta', text: 'a' });
      await drain();
      vi.advanceTimersByTime(10);
      emitEvent?.({ kind: 'delta', text: 'b' });
      await drain();
      vi.advanceTimersByTime(5);
      expect(answerText(opened)).toBe('');

      /* Six milliseconds after the first fragment, later input does not move the deadline. */
      vi.advanceTimersByTime(1);
      expect(answerText(opened)).toBe('okab');
    } finally {
      vi.useRealTimers();
    }
  });

  it('flushes at the finite pending cap even when no window expires', async () => {
    useWindowTimers();
    try {
      await say(opened, { text: 'cap', images: [] }, { model: 'kilo/one', effort: null });
      await drain();
      vi.advanceTimersByTime(16);
      let notifications = 0;
      const stop = watch(opened, () => {
        notifications += 1;
      });
      for (let index = 0; index < 32; index += 1) {
        emitEvent?.({
          kind: index % 2 === 0 ? 'delta' : 'reasoning',
          text: `${index}`,
        });
      }
      await drain();

      /* Alternating kinds fill the fragment cap and publish without waiting for the timer. */
      expect(notifications).toBe(1);
      const capped = snapshotOf(opened).answering;
      expect(capped).toHaveLength(32);
      expect(capped.slice(0, 4).map(part => part.type)).toEqual([
        'text',
        'reasoning',
        'text',
        'reasoning',
      ]);
      const before = answerPartCalls.count;
      vi.advanceTimersByTime(16);
      expect(answerPartCalls.count).toBe(before);
      stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('preserves part order, identities and the first reasoning timestamp across tools', async () => {
    useWindowTimers();
    try {
      const now = vi.spyOn(Date, 'now');
      now.mockReturnValue(1_000);
      await say(opened, { text: 'mixed', images: [] }, { model: 'kilo/one', effort: null });
      await drain();
      vi.advanceTimersByTime(16);
      now.mockReturnValue(2_000);
      emitEvent?.({ kind: 'delta', text: ' before' });
      await drain();
      now.mockReturnValue(3_000);
      emitEvent?.({ kind: 'reasoning', text: ' think' });
      await drain();
      now.mockReturnValue(4_000);
      emitEvent?.({ kind: 'reasoning', text: ' more' });
      await drain();
      now.mockReturnValue(5_000);
      emitEvent?.({ kind: 'delta', text: ' after' });
      await drain();

      /* A tool call barrier flushes the pending text and reasoning ahead of it. */
      emitEvent?.({
        kind: 'toolCall',
        call: { id: 'c1', name: 'time', arguments: '{}' },
      });
      await drain();
      let parts = snapshotOf(opened).answering;
      expect(parts.map(part => part.type)).toEqual(['text', 'reasoning', 'text', 'tool']);
      expect(parts[0]).toMatchObject({ type: 'text', text: 'ok before' });
      expect(parts[1]).toMatchObject({
        type: 'reasoning',
        text: ' think more',
        time: { start: 3_000 },
      });
      expect(parts[2]).toMatchObject({ type: 'text', text: ' after' });

      emitEvent?.({
        kind: 'toolResult',
        result: { callId: 'c1', body: 'today', failed: false },
      });
      emitEvent?.({ kind: 'delta', text: ' and done' });
      await drain();
      vi.advanceTimersByTime(16);
      parts = snapshotOf(opened).answering;
      expect(parts.map(part => part.type)).toEqual(['text', 'reasoning', 'text', 'tool', 'text']);
      expect(parts[3]).toMatchObject({ state: { status: 'completed', output: 'today' } });
      expect(parts[4]).toMatchObject({ type: 'text', text: ' and done' });
      now.mockRestore();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps fragments inside the window on Stop and failure and cancels the timer', async () => {
    useWindowTimers();
    try {
      storedHistory = [];
      await say(opened, { text: 'stopped', images: [] }, { model: 'kilo/one', effort: null });
      await drain();
      emitEvent?.({ kind: 'delta', text: ' more' });
      await drain();
      expect(answerText(opened)).toBe('');

      let notifications = 0;
      const stop = watch(opened, () => {
        notifications += 1;
      });
      await stopChat(opened);
      await drain();
      const stopped = snapshotOf(opened);
      expect(stopped).toMatchObject({ status: 'idle', answering: [], askedAnswer: 'ok more' });
      const stoppedQuestion = await askedIn(opened);
      expect(stoppedQuestion?.answer).toBe('ok more');

      const afterStop = notifications;
      vi.advanceTimersByTime(16);
      await drain();
      expect(notifications).toBe(afterStop);
      stop();

      await say(opened, { text: 'failed', images: [] }, { model: 'kilo/one', effort: null });
      await drain();
      emitEvent?.({ kind: 'delta', text: ' partial' });
      await drain();
      crash?.();
      await drain();
      const failed = snapshotOf(opened);
      expect(failed.status).toBe('idle');
      expect(failed.askedAnswer).toBe('ok partial');
      const failedQuestion = await askedIn(opened);
      expect(failedQuestion?.answer).toBe('ok partial');
    } finally {
      vi.useRealTimers();
    }
  });

  it('merges buffered answers with concurrent chat state and keeps snapshots immutable', async () => {
    useWindowTimers();
    try {
      await say(opened, { text: 'merge', images: [] }, { model: 'kilo/one', effort: null });
      await drain();
      vi.advanceTimersByTime(16);
      const before = snapshotOf(opened);
      emitEvent?.({ kind: 'delta', text: ' tail' });
      await drain();
      change(opened, { waiting: [{ text: 'queued', images: [] }] });
      vi.advanceTimersByTime(16);
      const after = snapshotOf(opened);
      expect(after).not.toBe(before);
      expect(before.answering).toEqual([expect.objectContaining({ type: 'text', text: 'ok' })]);
      expect(answerText(opened)).toBe('ok tail');
      expect(after.waiting).toEqual([{ text: 'queued', images: [] }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('cancels a timer on release without recreating the forgotten chat', async () => {
    useWindowTimers();
    try {
      await say(opened, { text: 'release', images: [] }, { model: 'kilo/one', effort: null });
      await drain();
      emitEvent?.({ kind: 'delta', text: ' pending' });
      await drain();
      await releaseChat(opened);
      await drain();
      const dropped = snapshotOf(opened);
      expect(dropped.status).toBe('opening');
      expect(dropped.answering).toEqual([]);

      let notifications = 0;
      const stop = watch(opened, () => {
        notifications += 1;
      });
      vi.advanceTimersByTime(16);
      await drain();
      expect(notifications).toBe(0);
      expect(snapshotOf(opened).answering).toEqual([]);
      stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('gives each attempt and each chat its own pending fragments and timer', async () => {
    useWindowTimers();
    try {
      await say(opened, { text: 'first', images: [] }, { model: 'kilo/one', effort: null });
      await drain();
      emitEvent?.({ kind: 'delta', text: ' one' });
      await drain();

      storedChat('second', place);
      await enterChat(place, 'second');
      await drain();
      await say('second', { text: 'other', images: [] }, { model: 'kilo/one', effort: null });
      await drain();
      emitEvent?.({ kind: 'delta', text: ' two' });
      await drain();
      vi.advanceTimersByTime(16);
      expect(answerText(opened)).toBe('ok one');
      expect(answerText('second')).toBe('ok two');

      await stopChat(opened);
      await drain();
      await say(opened, { text: 'again', images: [] }, { model: 'kilo/one', effort: null });
      await drain();
      emitEvent?.({ kind: 'delta', text: ' fresh' });
      await drain();
      vi.advanceTimersByTime(16);
      expect(answerText(opened)).toBe('ok fresh');
      expect(answerText('second')).toBe('ok two');

      await releaseChat('second');
    } finally {
      vi.useRealTimers();
    }
  });

  it('publishes once when a barrier event follows buffered fragments', async () => {
    useWindowTimers();
    try {
      await say(opened, { text: 'barrier', images: [] }, { model: 'kilo/one', effort: null });
      await drain();
      vi.advanceTimersByTime(16);
      emitEvent?.({ kind: 'delta', text: ' pending' });
      await drain();

      let notifications = 0;
      const stop = watch(opened, () => {
        notifications += 1;
      });
      emitEvent?.({ kind: 'toolCall', call: { id: 'c1', name: 'time', arguments: '{}' } });
      await drain();

      expect(notifications).toBe(1);
      expect(snapshotOf(opened).answering.map(part => part.type)).toEqual(['text', 'tool']);
      expect(snapshotOf(opened).answering[1]).toMatchObject({ state: { status: 'pending' } });
      vi.advanceTimersByTime(16);
      expect(notifications).toBe(1);
      stop();
      await stopChat(opened);
      await drain();
    } finally {
      vi.useRealTimers();
    }
  });

  it('cancels a live answer timer when a deferred tool move replaces the chat', async () => {
    useWindowTimers();
    const cloneGate = Promise.withResolvers<undefined>();
    let second: Promise<void> | undefined = undefined;
    let stop: (() => void) | undefined = undefined;
    let arm = false;
    let marked = false;
    try {
      storedTools = [...BASE, ...SETTINGS];
      await releaseChat(opened);
      opened = await startChat(place, { model: 'kilo/one', effort: null }, false);
      await drain();
      stop = watch(opened, () => {
        if (arm && second === undefined && snapshotOf(opened).status === 'idle') {
          /* The settle sees a pending tool change and queues its move, which
             the new answer's own move check still finds already applied. */
          void refreshChatTools();
          second = say(opened, { text: 'second', images: [] }, { model: 'kilo/one', effort: null });
          return;
        }
        /* Mark the tool change once the new answer has passed its own move
           check, so the settle's drain performs the move under the live answer. */
        if (second !== undefined && !marked && snapshotOf(opened).status === 'working') {
          marked = true;
          settingsSwitch.enabled = false;
          void refreshChatTools();
        }
      });
      await say(opened, { text: 'first', images: [] }, { model: 'kilo/one', effort: null });
      await drain();
      cloning = cloneGate.promise;

      arm = true;
      finish?.();
      await drain();
      expect(asked).toHaveLength(2);
      expect(marked).toBe(true);
      expect(vi.getTimerCount()).toBeGreaterThan(0);
      expect(snapshotOf(opened).sessionId).toBe('s1');

      cloneGate.resolve(undefined);
      await Promise.resolve(second);
      await drain();
      expect(snapshotOf(opened).sessionId).toBe('s2');
      expect(vi.getTimerCount()).toBe(0);
      finish?.();
      await drain();
    } finally {
      stop?.();
      cloning = undefined;
      cloneGate.resolve(undefined);
      vi.useRealTimers();
    }
  });
});
