/* eslint-disable max-lines -- The probe expressions are page-side source strings; splitting them from the parsers that read them hurts review. */
import { SENSITIVE_REASON, sensitiveReasonForField } from './browser-agent-checks';
import type { BrowserSensitiveField } from './browser-agent-checks';
import type { BrowserToolPageSession } from './browser-tool-snapshot';
import {
  readIsolatedFocusProbe,
  readIsolatedSensitivePresence,
  readIsolatedTargetProbe,
} from './browser-agent-isolated-probe';
import type { IsolatedTargetProbeAnswer } from './browser-agent-isolated-probe';
import { runIsolatedAgentProbe } from './browser-agent-isolated-probe-script';

/**
 * Page probes an agent call runs at action time: what the page hides, which
 * sensitive field values it must mask, and whether the element a call targets
 * is a password/payment/one-time-code control (or submits a card form).
 *
 * Every probe runs in an isolated world: page script cannot see or hook it,
 * and it cannot reach extension-privileged contexts because it is still the
 * page's own DOM, evaluated through the tab's debugger attachment.
 */

type ProbeSession = Pick<
  BrowserToolPageSession,
  'isolatedProbe' | 'probeWorlds' | 'send' | 'resolveTarget'
>;

const ISOLATED_WORLD_NAME = 'kilo-agent-probe';

type PayloadParser<Parsed> = (value: unknown) => Parsed | undefined;

const isNumber = (value: unknown): value is number =>
  // eslint-disable-next-line anti-slop/no-runtime-typeof -- validates one protocol reply at its boundary
  typeof value === 'number' && !Number.isNaN(value);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  // eslint-disable-next-line anti-slop/no-runtime-typeof -- validates one protocol reply at its boundary
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isString = (value: unknown): value is string =>
  // eslint-disable-next-line anti-slop/no-runtime-typeof -- validates one protocol reply at its boundary
  typeof value === 'string';

const isBoolean = (value: unknown): value is boolean =>
  // eslint-disable-next-line anti-slop/no-runtime-typeof -- validates one protocol reply at its boundary
  typeof value === 'boolean';

const isStringArray = (value: unknown): value is readonly string[] =>
  Array.isArray(value) && value.every(item => isString(item));

const executionContextIdOf = (response: unknown): number | undefined =>
  isRecord(response) && isNumber(response['executionContextId'])
    ? response['executionContextId']
    : undefined;

interface RuntimeEvaluateValue {
  readonly value: unknown;
}

/** Reads `result.value` from one `Runtime.evaluate`/`callFunctionOn` reply without a schema allocation. */
const evaluateValueOf = (response: unknown): RuntimeEvaluateValue | undefined => {
  if (!isRecord(response)) {
    return;
  }

  const { result } = response;

  if (result === undefined) {
    return { value: undefined };
  }

  return isRecord(result) ? { value: result['value'] } : undefined;
};

/** What a frame's closed-shadow-root scan found, for reuse while its document is unchanged. */
export type ClosedRootScanOutcome = 'kept' | 'none' | 'unread';

/** A bounded, TTL-scoped cache of per-frame isolated-world execution contexts. */
export interface IsolatedWorldCache {
  /** Returns a live cached context synchronously, refreshing its recency, without creating one. */
  readonly peek: (frameId: string, sessionId?: string) => number | undefined;
  /** Creates a context on a cache miss, deduplicating concurrent creations per frame/session. */
  readonly obtain: (input: {
    readonly create: () => Promise<number | undefined>;
    readonly frameId: string;
    readonly sessionId?: string | undefined;
  }) => Promise<number | undefined>;
  /** Returns a cached context or creates one; `cached` says whether an existing world was reused. */
  readonly resolve: (input: {
    readonly create: () => Promise<number | undefined>;
    readonly frameId: string;
    readonly sessionId?: string | undefined;
  }) => Promise<{
    readonly cached: boolean;
    readonly executionContextId: number | undefined;
  }>;
  /**
   * Returns a cached closed-root scan outcome only when it belongs to the same
   * live isolated world and the same document revision.
   */
  readonly readClosedRootScan: (input: {
    readonly executionContextId: number;
    readonly frameId: string;
    readonly revision: number;
    readonly sessionId?: string | undefined;
  }) => ClosedRootScanOutcome | undefined;
  /**
   * Returns the current invalidation generation of a live isolated-world entry.
   * A scan captures it before reading and only stores its outcome while it
   * still matches, so an invalidation that arrives mid-scan wins.
   */
  readonly closedRootScanGeneration: (input: {
    readonly executionContextId: number;
    readonly frameId: string;
    readonly sessionId?: string | undefined;
  }) => number | undefined;
  /** Stores a closed-root scan outcome on the live isolated-world entry it belongs to. */
  readonly rememberClosedRootScan: (input: {
    readonly executionContextId: number;
    readonly frameId: string;
    readonly generation: number;
    readonly result: ClosedRootScanOutcome;
    readonly revision: number;
    readonly sessionId?: string | undefined;
  }) => void;
  /**
   * Drops cached closed-root scan outcomes for the given frame and exact
   * session without discarding the isolated worlds themselves. An undefined
   * session targets only the tab's own session, not child sessions.
   */
  readonly invalidateClosedRootScan: (frameId?: string, sessionId?: string) => void;
  /** Drops cached entries matching the given frame and/or child session. */
  readonly invalidate: (frameId?: string, sessionId?: string) => void;
  /** Drops the cached entry holding `executionContextId` in the given session. */
  readonly invalidateContext: (executionContextId: number, sessionId?: string) => void;
  /**
   * Drops one frame/session entry, used when its context turned out to be stale.
   * When `executionContextId` is supplied, only evicts if the cached entry still
   * holds that context id, avoiding evicting a fresh world created by a concurrent retry.
   */
  readonly evict: (frameId: string, sessionId?: string, executionContextId?: number) => void;
  /** Returns the tab's cached main frame id, if still live. */
  readonly peekMainFrameId: () => string | undefined;
  /** Remembers the tab's main frame id from a `Page.getFrameTree` reply. */
  readonly rememberMainFrameId: (frameId: string) => void;
  /**
   * Returns the cached main frame id or creates it, deduplicating concurrent
   * lookups so one cold tab sends one `Page.getFrameTree` request.
   */
  readonly obtainMainFrameId: (
    create: () => Promise<string | undefined>
  ) => Promise<string | undefined>;
}

interface CachedClosedRootScan {
  readonly executionContextId: number;
  readonly result: ClosedRootScanOutcome;
  readonly revision: number;
}

interface CachedWorldEntry {
  closedRootScan?: CachedClosedRootScan | undefined;
  closedRootScanGeneration: number;
  readonly executionContextId: number;
  readonly expiresAt: number;
  readonly frameId: string;
  readonly sessionId: string | undefined;
}

/** The isolated-world entry being dropped, so its page-side observer can be released. */
export interface IsolatedWorldDiscard {
  readonly executionContextId: number;
  readonly frameId: string;
  readonly sessionId: string | undefined;
}

interface InFlightWorldEntry {
  cancelled: boolean;
  promise: Promise<number | undefined>;
  readonly frameId: string;
  readonly sessionId: string | undefined;
}

interface InFlightMainFrameEntry {
  cancelled: boolean;
  promise: Promise<string | undefined>;
}

/**
 * Creates a bounded LRU cache of per-frame isolated worlds. Entries expire after
 * `ttlMs`, creation failures are never cached, concurrent creations of one
 * (frame, child session) key share one `Page.createIsolatedWorld` request, and
 * an invalidation during an in-flight creation prevents the stale context id
 * from being cached.
 */
export const createIsolatedWorldCache = ({
  maxEntries = 64,
  now = Date.now,
  onDiscard,
  ttlMs = 60_000,
}: {
  readonly maxEntries?: number | undefined;
  readonly now?: (() => number) | undefined;
  readonly onDiscard?: ((entry: IsolatedWorldDiscard) => void) | undefined;
  readonly ttlMs?: number | undefined;
} = {}): IsolatedWorldCache => {
  const entries = new Map<string, CachedWorldEntry>();
  const inFlight = new Map<string, InFlightWorldEntry>();
  let nextClosedRootScanGeneration = 0;
  const freshClosedRootScanGeneration = (): number => {
    nextClosedRootScanGeneration += 1;
    return nextClosedRootScanGeneration;
  };
  const discardEntry = (entry: CachedWorldEntry): void => {
    onDiscard?.({
      executionContextId: entry.executionContextId,
      frameId: entry.frameId,
      sessionId: entry.sessionId,
    });
  };
  // eslint-disable-next-line init-declarations -- filled by the frame-tree probe and cleared by invalidation
  let mainFrame: { readonly id: string; readonly expiresAt: number } | undefined;
  // eslint-disable-next-line init-declarations -- filled by the in-flight frame-tree lookup and cleared when it settles
  let mainFrameInFlight: InFlightMainFrameEntry | undefined;
  const keyOf = (frameId: string, sessionId: string | undefined): string =>
    sessionId === undefined ? frameId : `${sessionId}\u0000${frameId}`;
  const matches = (
    entry: { readonly frameId: string; readonly sessionId: string | undefined },
    frameId: string | undefined,
    sessionId: string | undefined
  ): boolean =>
    (frameId === undefined || frameId === entry.frameId) &&
    (sessionId === undefined || sessionId === entry.sessionId);

  const liveEntry = (
    frameId: string,
    sessionId: string | undefined
  ): CachedWorldEntry | undefined => {
    const key = keyOf(frameId, sessionId);
    const cached = entries.get(key);

    if (cached === undefined) {
      return;
    }

    if (cached.expiresAt <= now()) {
      entries.delete(key);
      discardEntry(cached);
      return;
    }

    // Map insertion order is the LRU order: move the hit to the tail in O(1).
    entries.delete(key);
    entries.set(key, cached);
    return cached;
  };

  const peek = (frameId: string, sessionId: string | undefined): number | undefined =>
    liveEntry(frameId, sessionId)?.executionContextId;

  const evictOldest = (): void => {
    const oldestKey = entries.keys().next().value;

    if (oldestKey !== undefined) {
      const oldest = entries.get(oldestKey);
      entries.delete(oldestKey);

      if (oldest !== undefined) {
        discardEntry(oldest);
      }
    }
  };

  const peekMainFrameId = (): string | undefined => {
    if (mainFrame === undefined || mainFrame.expiresAt <= now()) {
      mainFrame = undefined;
      return;
    }

    return mainFrame.id;
  };

  const rememberMainFrameId = (frameId: string): void => {
    mainFrame = { expiresAt: now() + ttlMs, id: frameId };
  };

  // eslint-disable-next-line require-await -- returns the shared in-flight lookup promise
  const obtainMainFrameId: IsolatedWorldCache['obtainMainFrameId'] = async create => {
    const cached = peekMainFrameId();

    if (cached !== undefined) {
      return cached;
    }

    if (mainFrameInFlight !== undefined) {
      return mainFrameInFlight.promise;
    }

    const entry: InFlightMainFrameEntry = {
      cancelled: false,
      // eslint-disable-next-line unicorn/no-useless-undefined -- placeholder replaced before the entry enters the in-flight slot
      promise: Promise.resolve(undefined),
    };
    let settled = false;
    const promise = (async () => {
      // eslint-disable-next-line init-declarations -- assigned from the frame-tree lookup before its first read
      let frameId: string | undefined;

      try {
        frameId = await create();
      } catch {
        frameId = undefined;
      }

      if (frameId !== undefined && !entry.cancelled) {
        rememberMainFrameId(frameId);
      }

      settled = true;

      if (mainFrameInFlight === entry) {
        mainFrameInFlight = undefined;
      }

      return frameId;
    })();

    entry.promise = promise;

    if (!settled) {
      mainFrameInFlight = entry;
    }

    return promise;
  };

  // eslint-disable-next-line require-await -- returns the shared in-flight creation promise
  const obtain: IsolatedWorldCache['obtain'] = async ({ create, frameId, sessionId }) => {
    const key = keyOf(frameId, sessionId);
    const pending = inFlight.get(key);

    if (pending !== undefined) {
      return pending.promise;
    }

    const entry: InFlightWorldEntry = {
      cancelled: false,
      frameId,
      // Replaced with the creation promise below before the entry enters `inFlight`.
      promise: Promise.resolve(0),
      sessionId,
    };
    let settled = false;
    const promise = (async () => {
      let executionContextId: number | null = null;

      try {
        executionContextId = (await create()) ?? null;
      } catch {
        executionContextId = null;
      }

      if (executionContextId !== null && !entry.cancelled) {
        entries.delete(key);
        entries.set(key, {
          closedRootScanGeneration: freshClosedRootScanGeneration(),
          executionContextId,
          expiresAt: now() + ttlMs,
          frameId,
          sessionId,
        });

        if (entries.size > maxEntries) {
          evictOldest();
        }
      }

      settled = true;

      if (inFlight.get(key) === entry) {
        inFlight.delete(key);
      }

      if (executionContextId === null) {
        return;
      }

      return executionContextId;
    })();

    entry.promise = promise;

    if (!settled) {
      inFlight.set(key, entry);
    }

    return promise;
  };

  return {
    closedRootScanGeneration: ({ executionContextId, frameId, sessionId }) => {
      const entry = liveEntry(frameId, sessionId);

      return entry === undefined || entry.executionContextId !== executionContextId
        ? undefined
        : entry.closedRootScanGeneration;
    },
    evict: (frameId, sessionId, executionContextId) => {
      const key = keyOf(frameId, sessionId);

      if (executionContextId !== undefined) {
        const current = entries.get(key);

        if (current === undefined || current.executionContextId !== executionContextId) {
          return;
        }
      }

      const evicted = entries.get(key);
      entries.delete(key);

      if (evicted !== undefined) {
        discardEntry(evicted);
      }
    },
    invalidate: (frameId, sessionId) => {
      if (
        (frameId === undefined && sessionId === undefined) ||
        (frameId !== undefined && mainFrame?.id === frameId)
      ) {
        mainFrame = undefined;
      }

      if (mainFrameInFlight !== undefined && frameId === undefined && sessionId === undefined) {
        mainFrameInFlight.cancelled = true;
        mainFrameInFlight = undefined;
      }

      for (const [key, entry] of entries) {
        if (matches(entry, frameId, sessionId)) {
          entries.delete(key);
          discardEntry(entry);
        }
      }

      for (const [key, entry] of inFlight) {
        if (matches(entry, frameId, sessionId)) {
          entry.cancelled = true;
          inFlight.delete(key);
        }
      }
    },
    invalidateClosedRootScan: (frameId, sessionId) => {
      for (const entry of entries.values()) {
        if ((frameId === undefined || frameId === entry.frameId) && sessionId === entry.sessionId) {
          entry.closedRootScan = undefined;
          entry.closedRootScanGeneration = freshClosedRootScanGeneration();
        }
      }
    },
    invalidateContext: (executionContextId, sessionId) => {
      for (const [key, entry] of entries) {
        if (entry.executionContextId === executionContextId && entry.sessionId === sessionId) {
          entries.delete(key);
          discardEntry(entry);
        }
      }
    },
    obtain,
    obtainMainFrameId,
    peek,
    peekMainFrameId,
    readClosedRootScan: ({ executionContextId, frameId, revision, sessionId }) => {
      const entry = liveEntry(frameId, sessionId);

      if (entry === undefined || entry.executionContextId !== executionContextId) {
        return;
      }

      const scan = entry.closedRootScan;

      return scan !== undefined &&
        scan.executionContextId === executionContextId &&
        scan.revision === revision
        ? scan.result
        : undefined;
    },
    rememberClosedRootScan: ({
      executionContextId,
      frameId,
      generation,
      result,
      revision,
      sessionId,
    }) => {
      const entry = liveEntry(frameId, sessionId);

      if (
        entry === undefined ||
        entry.executionContextId !== executionContextId ||
        entry.closedRootScanGeneration !== generation
      ) {
        return;
      }

      entry.closedRootScan = { executionContextId, result, revision };
    },
    rememberMainFrameId,
    resolve: async ({ create, frameId, sessionId }) => {
      const cached = peek(frameId, sessionId);

      if (cached !== undefined) {
        return { cached: true, executionContextId: cached };
      }

      return { cached: false, executionContextId: await obtain({ create, frameId, sessionId }) };
    },
  };
};

const fallbackIsolatedWorldCaches = new WeakMap<object, IsolatedWorldCache>();

const isolatedWorldCacheOf = (session: {
  readonly probeWorlds?: IsolatedWorldCache | undefined;
}): IsolatedWorldCache => {
  if (session.probeWorlds !== undefined) {
    return session.probeWorlds;
  }

  const existing = fallbackIsolatedWorldCaches.get(session);

  if (existing !== undefined) {
    return existing;
  }

  const created = createIsolatedWorldCache();

  fallbackIsolatedWorldCaches.set(session, created);

  return created;
};

/**
 * Invalidates the isolated-world cache a standalone session uses. A session
 * created by `createBrowserToolSession` shares its `probeWorlds` cache and
 * invalidates it from CDP events; this lets a fake or standalone session do the
 * same.
 */
export const invalidateIsolatedWorldCache = (
  session: { readonly probeWorlds?: IsolatedWorldCache | undefined },
  frameId?: string,
  sessionId?: string
): void => {
  session.probeWorlds?.invalidate(frameId, sessionId);
  fallbackIsolatedWorldCaches.get(session)?.invalidate(frameId, sessionId);
};

const createFrameWorld = async (
  session: Pick<BrowserToolPageSession, 'send'>,
  frameId: string,
  sessionId: string | undefined
): Promise<number | undefined> => {
  try {
    const response = await session.send(
      'Page.createIsolatedWorld',
      {
        frameId,
        grantUniveralAccess: false,
        worldName: ISOLATED_WORLD_NAME,
      },
      sessionId
    );

    return executionContextIdOf(response);
  } catch {
    // A failed world creation is not cached and leaves the frame absent.
    return undefined;
  }
};

const obtainFrameWorld = (
  session: Pick<BrowserToolPageSession, 'send' | 'probeWorlds'>,
  frameId: string,
  sessionId?: string
): Promise<number | undefined> =>
  isolatedWorldCacheOf(session).obtain({
    create: () => createFrameWorld(session, frameId, sessionId),
    frameId,
    sessionId,
  });

interface StartedFrameContext {
  readonly cached: boolean;
  readonly executionContextId: number | undefined;
}

/**
 * An isolated-world execution context for one frame. A frame that is gone
 * (racing navigation) yields `undefined` and the caller treats its probe as
 * empty rather than failing the tool.
 */
export const frameExecutionContext = async (
  session: Pick<BrowserToolPageSession, 'send' | 'probeWorlds'>,
  frameId: string,
  sessionId?: string
): Promise<number | undefined> => {
  const cached = isolatedWorldCacheOf(session).peek(frameId, sessionId);

  if (cached !== undefined) {
    return cached;
  }

  const created = await obtainFrameWorld(session, frameId, sessionId);

  return created;
};

const mainFrameIdOfFrameTree = (response: unknown): string | undefined => {
  if (!isRecord(response) || !isRecord(response['frameTree'])) {
    return undefined;
  }

  const { frame } = response['frameTree'];

  return isRecord(frame) && isString(frame['id']) ? frame['id'] : undefined;
};

/**
 * The world a target is probed in: the tab's own frame. `DOM.describeNode`
 * reports a frame id only for frame-owner elements, so a node's own frame
 * cannot be read from the node; it does not matter here, because a node from a
 * child document resolves into this world as a handle of this world, whose
 * `Node` prototype page script cannot shadow. Where the node lives is decided
 * by the gate's grant check, not by this probe.
 */
const mainFrameId = (
  session: Pick<BrowserToolPageSession, 'probeWorlds' | 'send'>
): Promise<string | undefined> =>
  isolatedWorldCacheOf(session).obtainMainFrameId(async () => {
    try {
      return mainFrameIdOfFrameTree(await session.send('Page.getFrameTree'));
    } catch {
      // A failed frame-tree read leaves the frame id unknown for this probe.
      // eslint-disable-next-line unicorn/no-useless-undefined -- the frame id is unknown after a failed read
      return undefined;
    }
  });

/**
 * Runs one probe expression in an execution context and decodes the JSON
 * string it returns with the probe's own schema, so every caller receives a
 * validated value and no `unknown` leaves this module. A cached context whose
 * CDP call rejects (a navigation raced the invalidation event) is evicted and
 * retried once in a freshly created world; fresh-context failures and
 * non-throwing schema failures return `undefined` without a retry.
 */
// eslint-disable-next-line max-params -- explicit session, context, expression, schema, OOPIF session, and stale-context retry inputs stay allocation-free on the hot path
const readProbePayloadInContext = async <Parsed>(
  session: Pick<BrowserToolPageSession, 'send'>,
  executionContextId: number,
  expression: string,
  parsePayload: PayloadParser<Parsed>,
  sessionId: string | undefined,
  retryCache?: IsolatedWorldCache,
  retryFrameId?: string
): Promise<Parsed | undefined> => {
  let contextId = executionContextId;

  // eslint-disable-next-line no-await-in-loop -- a stale cached context is retried once in a fresh world
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      // eslint-disable-next-line no-await-in-loop -- see above
      const response = await session.send(
        'Runtime.evaluate',
        {
          awaitPromise: false,
          contextId,
          expression,
          returnByValue: true,
        },
        sessionId
      );
      const evaluated = evaluateValueOf(response);

      if (evaluated === undefined || !isString(evaluated.value)) {
        return;
      }

      try {
        return parsePayload(JSON.parse(evaluated.value));
      } catch {
        return;
      }
    } catch {
      if (attempt > 0 || retryCache === undefined || retryFrameId === undefined) {
        return;
      }

      retryCache.evict(retryFrameId, sessionId, contextId);
      const freshContextId =
        retryCache.peek(retryFrameId, sessionId) ??
        // eslint-disable-next-line no-await-in-loop -- see above
        (await obtainFrameWorld(session, retryFrameId, sessionId));

      if (freshContextId === undefined) {
        return;
      }

      contextId = freshContextId;
    }
  }

  return undefined;
};

// eslint-disable-next-line max-params -- the probe's session, frame, expression, schema, and OOPIF session stay explicit on the hot path
const readProbePayloadFreshWorld = async <Parsed>(
  session: Pick<BrowserToolPageSession, 'send' | 'probeWorlds'>,
  frameId: string,
  expression: string,
  schema: PayloadParser<Parsed>,
  sessionId: string | undefined
): Promise<Parsed | undefined> => {
  const executionContextId = await obtainFrameWorld(session, frameId, sessionId);

  if (executionContextId === undefined) {
    return;
  }

  return readProbePayloadInContext(session, executionContextId, expression, schema, sessionId);
};

/**
 * Runs one probe expression in a frame's isolated world and decodes the JSON
 * string it returns with the probe's own schema, so every caller reads a
 * validated payload and no `unknown` leaves this module.
 */
// eslint-disable-next-line max-params -- the probe's session, frame, expression, schema, and OOPIF session stay explicit on the hot path
const readProbePayload = <Parsed>(
  session: Pick<BrowserToolPageSession, 'send' | 'probeWorlds'>,
  frameId: string,
  expression: string,
  schema: PayloadParser<Parsed>,
  sessionId: string | undefined
): Promise<Parsed | undefined> => {
  const cache = isolatedWorldCacheOf(session);
  const cachedContextId = cache.peek(frameId, sessionId);

  if (cachedContextId !== undefined) {
    return readProbePayloadInContext(
      session,
      cachedContextId,
      expression,
      schema,
      sessionId,
      cache,
      frameId
    );
  }

  return readProbePayloadFreshWorld(session, frameId, expression, schema, sessionId);
};

/**
 * Text the page hides from a human: `opacity:0`, a zero-size box, a box fully
 * outside the document's scroll area, `aria-hidden`, `display:none`,
 * `visibility:hidden`, or text whose colour equals its background. Returns the
 * hidden text nodes' collapsed text, which the snapshot renderer matches
 * against its lines. Open shadow roots are read too, and so are the attributes
 * that name a hidden element (`aria-label`, `alt`, `title`, `placeholder`),
 * unless a visible element carries the same name.
 *
 * Only text equal to one of `candidates` (the names the snapshot is about to
 * print) is checked and returned: the renderer asks about those names and no
 * other, so the answer for every printed line is the one a check of every text
 * node gives. Computed styles, resolved backgrounds and per-element verdicts
 * are read once per element, so a large page costs one style read per element
 * that holds printed text, not one per text node and ancestor.
 */
export const MAX_HIDDEN_TEXT_NODES = 5000;

/** The most nodes the search for one frame's closed shadow roots may serialize, over all its reads. */
const MAX_CLOSED_ROOT_SCAN_NODES = 50_000;

/** Takes a tree's nodes, open shadow roots included, off what the search has left, and says whether they fit. */
const SPEND_SCAN_NODES_FUNCTION = `function (root) {
  var pending = [root];
  while (pending.length > 0) {
    var walker = document.createTreeWalker(pending.pop(), NodeFilter.SHOW_ALL);
    var node = walker.currentNode;
    while (node !== null) {
      globalThis.__kiloScanNodesLeft -= 1;
      if (globalThis.__kiloScanNodesLeft < 0) { return false; }
      if (node.shadowRoot) { pending.push(node.shadowRoot); }
      node = walker.nextNode();
    }
  }
  return true;
}`;

/** Starts a search with `limit` nodes to spend: the frame's document, or `null` when it alone holds more. */
export const boundedDocumentExpression = (limit: number): string => `(() => {
  globalThis.__kiloScanNodesLeft = ${limit};
  return (${SPEND_SCAN_NODES_FUNCTION})(document) ? document : null;
})()`;

/**
 * Hands one closed shadow root to the probe's isolated world, which page script
 * cannot reach: script never sees a closed root on its own, only the debugger
 * can name it. The hidden-text probe reads the roots kept here by their host.
 * Answers whether the search can still afford to read the root.
 */
export const KEEP_CLOSED_ROOT_FUNCTION = `function () {
  if (!(${SPEND_SCAN_NODES_FUNCTION})(this)) { return false; }
  globalThis.__kiloClosedRoots = globalThis.__kiloClosedRoots || new WeakMap();
  globalThis.__kiloClosedRoots.set(this.host, this);
  var state = globalThis.__kiloHiddenTextState;
  if (state && state.document === this.ownerDocument && typeof state.watch === 'function') {
    state.watch(this);
  }
  return true;
}`;

/** Releases the probe's page-side observer and references when its isolated world is discarded. */
export const DISPOSE_HIDDEN_TEXT_STATE_EXPRESSION = `(() => {
  var state = globalThis.__kiloHiddenTextState;
  if (state && state.observer) { state.observer.disconnect(); }
  if (state && state.watched) { state.watched.clear(); }
  delete globalThis.__kiloHiddenTextState;
  delete globalThis.__kiloClosedRoots;
  delete globalThis.__kiloScanNodesLeft;
  return true;
})()`;

/**
 * `unproven` in its answer says that a candidate was not found hidden. A closed
 * shadow root can still hide it: around a slot that shows light text, which
 * nothing in the page's own tree tells, or as text of its own. `truncated` says
 * that a candidate counts as hidden only because the scan stopped before it.
 */
export const hiddenTextProbeExpression = (candidates: readonly string[]): string => `(() => {
  var CANDIDATES = new Set(${JSON.stringify(candidates)});
  var MAX_TEXT_NODES = ${MAX_HIDDEN_TEXT_NODES};
  var HIDDEN = [];
  var seen = new Set();
  var WHITESPACE = /\\s/;
  var collapse = function (value) { return String(value == null ? '' : value).replace(/\\s+/g, ' ').trim(); };
  var add = function (value) {
    var text = collapse(value);
    if (text === '' || !CANDIDATES.has(text) || seen.has(text)) { return; }
    seen.add(text);
    HIDDEN.push(text);
  };
  var boundedCollapse = function (value, maxLength) {
    var out = '';
    var pendingSpace = false;
    for (var index = 0; index < value.length; index += 1) {
      var character = value.charAt(index);
      if (WHITESPACE.test(character)) {
        if (out !== '') { pendingSpace = true; }
        continue;
      }
      if (pendingSpace) {
        if (out.length >= maxLength) { return null; }
        out += ' ';
        pendingSpace = false;
      }
      if (out.length >= maxLength) { return null; }
      out += character;
    }
    return out;
  };
  var CLOSED_ROOTS = globalThis.__kiloClosedRoots;
  var closedRootOf = function (element) { return (CLOSED_ROOTS && element && CLOSED_ROOTS.get(element)) || null; };
  var closedSlots = new Map();
  var closedSlotOf = function (node) {
    var shadow = closedRootOf(node.parentElement);
    if (shadow === null) { return null; }
    var assigned = closedSlots.get(shadow);
    if (assigned === undefined) {
      assigned = new Map();
      closedSlots.set(shadow, assigned);
      shadow.querySelectorAll('slot').forEach(function (slot) {
        slot.assignedNodes().forEach(function (shown) { assigned.set(shown, slot); });
      });
    }
    return assigned.get(node) || null;
  };
  var renderedParentOf = function (node) {
    return node.assignedSlot || closedSlotOf(node) || node.parentElement || (node.parentNode && node.parentNode.host) || null;
  };
  var styles = new Map();
  var styleOf = function (element) {
    var style = styles.get(element);
    if (style === undefined) { style = getComputedStyle(element); styles.set(element, style); }
    return style;
  };
  var backgrounds = new Map();
  var isTransparent = function (background) { return background === '' || background === 'transparent' || background === 'rgba(0, 0, 0, 0)' || /rgba\\(\\s*\\d+\\s*,\\s*\\d+\\s*,\\s*\\d+\\s*,\\s*0\\s*\\)/.test(background); };
  var backgroundOf = function (element) {
    var chain = [];
    var node = element;
    var resolved = null;
    while (node !== null && node.nodeType === 1) {
      if (backgrounds.has(node)) { resolved = backgrounds.get(node); break; }
      chain.push(node);
      var background = styleOf(node).backgroundColor;
      if (!isTransparent(background)) { resolved = background; break; }
      node = renderedParentOf(node);
    }
    for (var index = 0; index < chain.length; index += 1) { backgrounds.set(chain[index], resolved); }
    return resolved;
  };
  var colorEqualsBackground = function (element) {
    var background = backgroundOf(element);
    return background !== null && styleOf(element).color === background;
  };
  var ariaHidden = new Map();
  var isAriaHidden = function (element) {
    var chain = [];
    var node = element;
    var hidden = false;
    while (node !== null && node.nodeType === 1) {
      var cached = ariaHidden.get(node);
      if (cached !== undefined) { hidden = cached; break; }
      chain.push(node);
      if (node.getAttribute('aria-hidden') === 'true') { hidden = true; break; }
      node = renderedParentOf(node);
    }
    for (var index = 0; index < chain.length; index += 1) { ariaHidden.set(chain[index], hidden); }
    return hidden;
  };
  var opacityHidden = new Map();
  var isOpacityHidden = function (element) {
    var chain = [];
    var node = element;
    var hidden = false;
    while (node !== null && node.nodeType === 1) {
      var cached = opacityHidden.get(node);
      if (cached !== undefined) { hidden = cached; break; }
      chain.push(node);
      if (styleOf(node).opacity === '0') { hidden = true; break; }
      node = renderedParentOf(node);
    }
    for (var index = 0; index < chain.length; index += 1) { opacityHidden.set(chain[index], hidden); }
    return hidden;
  };
  var viewport = null;
  var viewportOf = function () {
    if (viewport !== null) { return viewport; }
    var doc = document.documentElement;
    viewport = {
      scrollHeight: Math.max(doc ? doc.scrollHeight : 0, window.innerHeight || 0),
      scrollWidth: Math.max(doc ? doc.scrollWidth : 0, window.innerWidth || 0),
      scrollX: window.scrollX || 0,
      scrollY: window.scrollY || 0
    };
    return viewport;
  };
  var boxHidden = function (element) {
    var rects = element.getClientRects();
    if (rects.length === 0) { return true; }
    var rect = rects[0];
    if (rect.width === 0 || rect.height === 0) { return true; }
    var bounds = viewportOf();
    var left = rect.left + bounds.scrollX;
    var top = rect.top + bounds.scrollY;
    if (left + rect.width < 0 || top + rect.height < 0) { return true; }
    if (left > bounds.scrollWidth || top > bounds.scrollHeight) { return true; }
    return false;
  };
  var verdicts = new Map();
  var checkHiddenElement = function (element) {
    if (isAriaHidden(element) || isOpacityHidden(element)) { return true; }
    var style = styleOf(element);
    if (style.display === 'none' || style.visibility === 'hidden') { return true; }
    return boxHidden(element) || colorEqualsBackground(element);
  };
  var isHiddenElement = function (element) {
    var verdict = verdicts.get(element);
    if (verdict === undefined) { verdict = checkHiddenElement(element); verdicts.set(element, verdict); }
    return verdict;
  };
  var isHiddenRoot = function (element) {
    if (isAriaHidden(element) || isOpacityHidden(element)) { return true; }
    var style = styleOf(element);
    if (style.display === 'none') { return true; }
    return boxHidden(element);
  };
  var REVISION = (function () {
    var state = globalThis.__kiloHiddenTextState;
    if (state && state.document !== document) {
      if (state.observer) { state.observer.disconnect(); }
      state = null;
    }
    if (!state) {
      var view = document.defaultView || globalThis;
      var Observer = view.MutationObserver || globalThis.MutationObserver;
      var OPTIONS = { attributes: true, childList: true, characterData: true, subtree: true };
      state = { document: document, observer: null, revision: 0, watched: new Set() };
      state.connected = function (tree) {
        if (!tree) { return false; }
        return Boolean(tree.host ? tree.host.isConnected : tree.isConnected);
      };
      state.prune = function () {
        var removed = 0;
        state.watched.forEach(function (tree) {
          if (!state.connected(tree)) {
            state.watched.delete(tree);
            removed += 1;
          }
        });
        if (removed === 0 || !state.observer) { return; }
        state.observer.disconnect();
        state.observer.observe(document, OPTIONS);
        state.watched.forEach(function (tree) {
          state.observer.observe(tree, OPTIONS);
        });
      };
      state.watch = function (tree) {
        if (!state.connected(tree) || state.watched.has(tree)) { return; }
        state.watched.add(tree);
        if (state.observer) {
          state.observer.observe(tree, OPTIONS);
        }
        state.revision += 1;
      };
      if (typeof Observer === 'function') {
        state.observer = new Observer(function (records) {
          if (!records || records.length === 0) { return; }
          state.revision += 1;
          for (var index = 0; index < records.length; index += 1) {
            var record = records[index];
            if (record && record.type === 'childList' && record.removedNodes && record.removedNodes.length > 0) {
              state.prune();
              break;
            }
          }
        });
        state.observer.observe(document, OPTIONS);
      }
      globalThis.__kiloHiddenTextState = state;
    }
    if (state.observer) {
      var pending = state.observer.takeRecords();
      if (pending && pending.length > 0) { state.revision += 1; }
    }
    state.prune();
    return state;
  })();
  var root = document.body || document.documentElement;
  if (root === null || CANDIDATES.size === 0) { return JSON.stringify({ hidden: [], revision: REVISION.revision }); }
  var candidateCount = 0;
  var minCandidateLength = Infinity;
  var maxCandidateLength = 0;
  var normalizedCandidates = new Set();
  CANDIDATES.forEach(function (candidate) {
    if (candidate === '') { return; }
    candidateCount += 1;
    if (candidate.length < minCandidateLength) { minCandidateLength = candidate.length; }
    if (candidate.length > maxCandidateLength) { maxCandidateLength = candidate.length; }
    if (candidate === candidate.trim() && !/[^\\S ]|  /.test(candidate)) { normalizedCandidates.add(candidate); }
  });
  if (candidateCount === 0) { return JSON.stringify({ hidden: [], revision: REVISION.revision }); }
  var rootHidden = isHiddenRoot(root);
  var nonRendered = { SCRIPT: true, STYLE: true, NOSCRIPT: true, TEMPLATE: true, HEAD: true };
  var visible = new Set();
  var hiddenLabels = new Set();
  var roots = [root];
  var LABEL_ATTRIBUTES = ['aria-label', 'alt', 'title', 'placeholder'];
  var visitElement = function (element) {
    var shadow = element.shadowRoot || closedRootOf(element);
    if (shadow) { roots.push(shadow); REVISION.watch(shadow); }
    for (var index = 0; index < LABEL_ATTRIBUTES.length; index += 1) {
      var raw = element.getAttribute(LABEL_ATTRIBUTES[index]);
      var text = raw === null || raw.length < minCandidateLength ? null : boundedCollapse(raw, maxCandidateLength);
      if (text !== null && CANDIDATES.has(text)) {
        var hidden = rootHidden || isHiddenRoot(element) || styleOf(element).visibility === 'hidden';
        (hidden ? hiddenLabels : visible).add(text);
      }
    }
  };
  var filter = {
    acceptNode: function (node) {
      if (node.nodeType === 1) {
        if (nonRendered[String(node.nodeName).toUpperCase()]) { return NodeFilter.FILTER_REJECT; }
        visitElement(node);
        return NodeFilter.FILTER_SKIP;
      }
      return NodeFilter.FILTER_ACCEPT;
    }
  };
  var NO_WHITESPACE = /\\S/;
  var scannedTextNodes = 0;
  var truncated = false;
  visitElement(root);
  for (var rootIndex = 0; rootIndex < roots.length; rootIndex += 1) {
  var walker = document.createTreeWalker(roots[rootIndex], NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, filter);
  var node = truncated || seen.size >= candidateCount ? null : walker.nextNode();
  while (node !== null) {
    if (node.nodeType !== 3) { node = walker.nextNode(); continue; }
    var raw = node.data;
    if (raw.length < minCandidateLength || !NO_WHITESPACE.test(raw)) {
      node = walker.nextNode();
      continue;
    }
    if (scannedTextNodes >= MAX_TEXT_NODES) {
      truncated = true;
      break;
    }
    scannedTextNodes += 1;
    var text = raw.length <= maxCandidateLength && normalizedCandidates.has(raw) ? raw : boundedCollapse(raw, maxCandidateLength);
    if (text !== null && text.length >= minCandidateLength && CANDIDATES.has(text)) {
      var parent = renderedParentOf(node);
      if (rootHidden || (parent !== null && isHiddenElement(parent))) {
        if (!seen.has(text)) {
          seen.add(text);
          HIDDEN.push(text);
          if (seen.size >= candidateCount) { break; }
        }
      } else if (!visible.has(text)) {
        visible.add(text);
      }
    }
    node = walker.nextNode();
  }
  }
  hiddenLabels.forEach(function (label) {
    if (visible.has(label) || seen.has(label)) { return; }
    seen.add(label);
    HIDDEN.push(label);
  });
  var found = HIDDEN.length;
  if (truncated) {
    CANDIDATES.forEach(function (candidate) {
      if (candidate === '' || seen.has(candidate) || visible.has(candidate)) { return; }
      seen.add(candidate);
      HIDDEN.push(candidate);
    });
  }
  return JSON.stringify({ hidden: HIDDEN, revision: REVISION.revision, truncated: HIDDEN.length > found, unproven: seen.size < candidateCount });
})()`;

interface HiddenTextPayload {
  readonly hidden?: readonly string[] | undefined;
  /** Monotonic document revision; legacy payloads without one are revision 0. */
  readonly revision: number;
  readonly truncated: boolean;
  readonly unproven: boolean;
}

const parseHiddenTextPayload: PayloadParser<HiddenTextPayload> = value => {
  if (!isRecord(value)) {
    return;
  }

  const { hidden } = value;
  const revision = isNumber(value['revision']) ? value['revision'] : 0;
  const truncated = value['truncated'] === true;
  const unproven = value['unproven'] === true;

  if (hidden === undefined) {
    return { revision, truncated, unproven };
  }

  return isStringArray(hidden) ? { hidden, revision, truncated, unproven } : undefined;
};

const recordsIn = (list: unknown): readonly Record<string, unknown>[] =>
  Array.isArray(list)
    ? (list as readonly unknown[]).filter((entry): entry is Record<string, unknown> =>
        isRecord(entry)
      )
    : [];

interface DescribedShadowRoot {
  readonly backendNodeId: number;
  readonly closed: boolean;
}

/**
 * The page's own shadow roots in one tree, from a `DOM.describeNode` that does
 * not pierce: it names each root and leaves its content out. A hosted frame's
 * document is left out too, because that frame has a probe of its own.
 */
const shadowRootsIn = (tree: unknown): readonly DescribedShadowRoot[] => {
  const found: DescribedShadowRoot[] = [];
  const pending = isRecord(tree) ? [tree] : [];

  for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
    for (const { backendNodeId, shadowRootType } of recordsIn(node['shadowRoots'])) {
      if (isNumber(backendNodeId) && (shadowRootType === 'closed' || shadowRootType === 'open')) {
        found.push({ backendNodeId, closed: shadowRootType === 'closed' });
      }
    }

    // One push per child: a spread of a huge child list would exceed the engine's argument limit.
    for (const child of recordsIn(node['children'])) {
      pending.push(child);
    }
  }

  return found;
};

const remoteObjectIdOf = (response: unknown, key: 'object' | 'result'): string | undefined => {
  const remote = isRecord(response) ? response[key] : undefined;

  return isRecord(remote) && isString(remote['objectId']) ? remote['objectId'] : undefined;
};

interface ClosedRootRead {
  readonly contextId: number;
  /** Every handle the read takes is in this group, so one command releases them all. */
  readonly objectGroup: string;
  readonly session: Pick<BrowserToolPageSession, 'send'>;
  readonly sessionId: string | undefined;
}

interface KeptClosedRoot {
  readonly complete: boolean;
  /** Whether handing the root over advanced the document revision through its observer. */
  readonly watched: boolean;
  readonly state: 'gone' | 'kept' | 'large';
}

/** Hands one closed shadow root to the probe's world. `large` is one the search has too few nodes left to read. */
const keepClosedRoot = async (
  { contextId, objectGroup, session, sessionId }: ClosedRootRead,
  backendNodeId: number
): Promise<KeptClosedRoot> => {
  const objectId = remoteObjectIdOf(
    await session.send(
      'DOM.resolveNode',
      { backendNodeId, executionContextId: contextId, objectGroup },
      sessionId
    ),
    'object'
  );

  if (objectId === undefined) {
    return { complete: false, state: 'gone', watched: false };
  }

  const answer: unknown = await session.send(
    'Runtime.callFunctionOn',
    { functionDeclaration: KEEP_CLOSED_ROOT_FUNCTION, objectId, returnByValue: true },
    sessionId
  );
  const value = evaluateValueOf(answer)?.value;

  if (value === false) {
    return { complete: true, state: 'large', watched: false };
  }

  return value === true
    ? { complete: true, state: 'kept', watched: true }
    : { complete: false, state: 'kept', watched: true };
};

interface ClosedRootScan {
  readonly complete: boolean;
  readonly outcome: ClosedRootScanOutcome;
  /** Whether handing a root over may have advanced the document revision. */
  readonly watched: boolean;
}

/**
 * Hands the frame's closed shadow roots to the probe's world, one level of
 * shadow roots at a time: every tree is counted before the debugger serializes
 * it. `unread` is a frame too large to look for all of them in. A rejected or
 * malformed read still lets the rest of the scan answer for this snapshot,
 * but marks the scan incomplete so its outcome is not cached.
 */
const keepClosedRoots = async (read: ClosedRootRead): Promise<ClosedRootScan> => {
  const { contextId, objectGroup, session, sessionId } = read;
  const documentResponse: unknown = await session.send(
    'Runtime.evaluate',
    {
      contextId,
      expression: boundedDocumentExpression(MAX_CLOSED_ROOT_SCAN_NODES),
      objectGroup,
    },
    sessionId
  );
  const documentId = remoteObjectIdOf(documentResponse, 'result');
  let complete = true;
  let watched = false;

  if (documentId === undefined) {
    const value = evaluateValueOf(documentResponse)?.value;

    return {
      complete: value === null,
      outcome: 'unread',
      watched,
    };
  }

  let answer: 'kept' | 'none' = 'none';
  let trees: readonly Record<string, unknown>[] = [{ objectId: documentId }];

  while (trees.length > 0) {
    // A host that left the page during the read takes only its own root with it.
    // eslint-disable-next-line no-await-in-loop -- a level names the shadow roots of the next one
    const described = await Promise.allSettled(
      trees.map(async tree => {
        const response: unknown = await session.send(
          'DOM.describeNode',
          { ...tree, depth: -1, pierce: false },
          sessionId
        );

        return shadowRootsIn(isRecord(response) ? response['node'] : undefined);
      })
    );
    const roots: DescribedShadowRoot[] = [];

    for (const result of described) {
      if (result.status === 'fulfilled') {
        roots.push(...result.value);
      } else {
        complete = false;
      }
    }

    // eslint-disable-next-line no-await-in-loop -- a closed root is counted before the next level reads it
    const counted = await Promise.allSettled(
      roots.map(async ({ backendNodeId, closed }) => ({
        backendNodeId,
        // The count of the tree around an open root included it.
        state: closed
          ? await keepClosedRoot(read, backendNodeId)
          : { complete: true, state: 'open' as const, watched: false },
      }))
    );
    const next: Record<string, unknown>[] = [];
    let tooLarge = false;

    for (const result of counted) {
      if (result.status === 'fulfilled') {
        const { backendNodeId, state } = result.value;

        complete &&= state.complete;
        watched ||= state.watched;

        if (state.state === 'large') {
          tooLarge = true;
        }

        if (state.state === 'kept') {
          answer = 'kept';
        }

        if (state.state !== 'gone' && state.state !== 'large') {
          next.push({ backendNodeId });
        }
      } else {
        complete = false;
      }
    }

    if (tooLarge) {
      return { complete, outcome: 'unread', watched };
    }

    trees = next;
  }

  return { complete, outcome: answer, watched };
};

const CLOSED_ROOT_REVISION_EXPRESSION = `(() => {
  var state = globalThis.__kiloHiddenTextState;
  if (!state) { return 0; }
  if (state.observer) {
    var pending = state.observer.takeRecords();
    if (pending && pending.length > 0) { state.revision += 1; }
  }
  return state.revision;
})()`;

/** Reads the page-side document revision after handing a rooted closed shadow root over. */
const readClosedRootRevision = async (
  session: Pick<BrowserToolPageSession, 'send'>,
  contextId: number,
  sessionId: string | undefined
): Promise<number | undefined> => {
  const response = await session.send(
    'Runtime.evaluate',
    {
      contextId,
      expression: CLOSED_ROOT_REVISION_EXPRESSION,
      returnByValue: true,
    },
    sessionId
  );
  const value = evaluateValueOf(response)?.value;

  return isNumber(value) ? value : undefined;
};

/** Reads the revision after a scan, treating a failed read as no revision rather than failing the probe. */
const readClosedRootRevisionSafely = async (
  read: () => Promise<number | undefined>
): Promise<number | null> => {
  try {
    return (await read()) ?? null;
  } catch {
    return null;
  }
};

const releaseObjectGroup = async ({
  objectGroup,
  session,
  sessionId,
}: ClosedRootRead): Promise<void> => {
  try {
    await session.send('Runtime.releaseObjectGroup', { objectGroup }, sessionId);
  } catch {
    // The frame is gone, and its handles with it.
  }
};

interface HiddenNames {
  readonly names: ReadonlySet<string>;
  /** The frame was too large to check all of it, so names nothing was found out about count as hidden. */
  readonly unchecked: boolean;
}

/**
 * Every candidate the frame hides: the first answer's, and what its closed
 * shadow roots hide once the probe can read them. The page can change between
 * the two answers, so a name either one found hidden stays hidden. The roots
 * are read only when the first answer left a printed name unproven, because
 * naming them reads the whole document. In a frame too large for that, any
 * name can be one a closed root hides, so all of them count as hidden.
 */
const hiddenNamesOf = async ({
  candidates,
  first,
  frameId,
  session,
  sessionId,
}: {
  readonly candidates: readonly string[];
  readonly first: HiddenTextPayload | undefined;
  readonly frameId: string;
  readonly session: Pick<BrowserToolPageSession, 'send' | 'probeWorlds'>;
  readonly sessionId: string | undefined;
}): Promise<HiddenNames> => {
  const hidden = new Set((first?.hidden ?? []).filter(text => text !== ''));
  let unchecked = first?.truncated === true;
  const cache = isolatedWorldCacheOf(session);
  const contextId = first?.unproven === true ? cache.peek(frameId, sessionId) : undefined;

  if (contextId === undefined || first === undefined) {
    return { names: hidden, unchecked };
  }

  const cachedScan = cache.readClosedRootScan({
    executionContextId: contextId,
    frameId,
    revision: first.revision,
    sessionId,
  });

  if (cachedScan !== undefined) {
    return cachedScan === 'unread'
      ? { names: new Set(candidates), unchecked: true }
      : { names: hidden, unchecked };
  }

  const generation = cache.closedRootScanGeneration({
    executionContextId: contextId,
    frameId,
    sessionId,
  });

  if (generation === undefined) {
    return { names: hidden, unchecked };
  }

  const read: ClosedRootRead = {
    contextId,
    objectGroup: `kilo-closed-roots-${crypto.randomUUID()}`,
    session,
    sessionId,
  };
  let found: readonly string[] = [];

  try {
    const scan = await keepClosedRoots(read);
    const postScanRevision = (): Promise<number | undefined> =>
      scan.watched
        ? readClosedRootRevision(session, contextId, sessionId)
        : Promise.resolve(first.revision);

    if (scan.outcome === 'unread') {
      const revision = scan.complete ? await readClosedRootRevisionSafely(postScanRevision) : null;

      if (scan.complete && revision !== null) {
        cache.rememberClosedRootScan({
          executionContextId: contextId,
          frameId,
          generation,
          result: scan.outcome,
          revision,
          sessionId,
        });
      }

      return { names: new Set(candidates), unchecked: true };
    }

    let scanRevision: number | undefined = first.revision;

    if (scan.outcome === 'kept') {
      const second = await readProbePayloadInContext(
        session,
        contextId,
        hiddenTextProbeExpression(candidates),
        parseHiddenTextPayload,
        sessionId
      );

      found = second?.hidden ?? [];
      unchecked ||= second?.truncated === true;
      scanRevision = second?.revision ?? (await postScanRevision());
    }

    if (scan.complete && scanRevision !== undefined) {
      cache.rememberClosedRootScan({
        executionContextId: contextId,
        frameId,
        generation,
        result: scan.outcome,
        revision: scanRevision,
        sessionId,
      });
    }
  } catch {
    // The frame is gone or changed under the read: the first answer stands.
  } finally {
    await releaseObjectGroup(read);
  }

  for (const text of found) {
    hidden.add(text);
  }

  return { names: hidden, unchecked };
};

/**
 * Which of `candidates` one frame hides, as collapsed strings. No candidate
 * means nothing to ask, so the frame is not probed.
 */
// eslint-disable-next-line max-params -- session, frame, candidates, and OOPIF session are separate boundary inputs
export const readFrameHiddenText = async (
  session: Pick<BrowserToolPageSession, 'send' | 'probeWorlds'>,
  frameId: string,
  candidates: readonly string[],
  sessionId?: string
): Promise<ReadonlySet<string>> => {
  if (candidates.length === 0) {
    return new Set();
  }

  try {
    const first = await readProbePayload(
      session,
      frameId,
      hiddenTextProbeExpression(candidates),
      parseHiddenTextPayload,
      sessionId
    );

    const { names } = await hiddenNamesOf({ candidates, first, frameId, session, sessionId });

    return names;
  } catch {
    return new Set();
  }
};

/**
 * The current values of password, one-time-code and payment fields in one
 * frame, so a value that leaked into tool text is replaced with `[masked]`.
 */
export const SENSITIVE_VALUES_PROBE_EXPRESSION = `(() => {
  var probe = ${runIsolatedAgentProbe.toString()};
  return probe('values', '');
})()`;

interface SensitiveValuesPayload {
  readonly values?: readonly string[] | undefined;
}

const parseSensitiveValuesPayload: PayloadParser<SensitiveValuesPayload> = value => {
  if (!isRecord(value)) {
    return;
  }

  const { values } = value;

  if (values === undefined) {
    return {};
  }

  return isStringArray(values) ? { values } : undefined;
};

export const readFrameSensitiveValues = async (
  session: Pick<BrowserToolPageSession, 'send' | 'probeWorlds'>,
  frameId: string,
  sessionId?: string
): Promise<readonly string[]> => {
  try {
    const payload = await readProbePayload(
      session,
      frameId,
      SENSITIVE_VALUES_PROBE_EXPRESSION,
      parseSensitiveValuesPayload,
      sessionId
    );

    return (payload?.values ?? []).filter(value => value !== '');
  } catch {
    return [];
  }
};

export interface FrameAgentProbes {
  readonly hiddenText: ReadonlySet<string>;
  /** Set when the frame was too large to check all of it, so `hiddenText` holds names that may be visible. */
  readonly hiddenTextUnchecked?: boolean;
  readonly sensitiveValues: readonly string[];
}

/**
 * Both per-frame snapshot probes in one isolated world: a single
 * `Page.createIsolatedWorld` call supplies the context for the hidden-text and
 * sensitive-value evaluations, which run concurrently. A frame that cannot be
 * probed yields empty results instead of failing the snapshot.
 */
// eslint-disable-next-line max-params -- session, frame, candidates, and OOPIF session are separate boundary inputs
export const readFrameAgentProbes = async (
  session: Pick<BrowserToolPageSession, 'send' | 'probeWorlds'>,
  frameId: string,
  candidates: readonly string[],
  sessionId?: string
): Promise<FrameAgentProbes> => {
  const cache = isolatedWorldCacheOf(session);
  let executionContextId = cache.peek(frameId, sessionId);
  const retryCache = executionContextId === undefined ? undefined : cache;

  if (executionContextId === undefined) {
    executionContextId = await obtainFrameWorld(session, frameId, sessionId);

    if (executionContextId === undefined) {
      return { hiddenText: new Set(), sensitiveValues: [] };
    }
  }

  const retryFrameId = retryCache === undefined ? undefined : frameId;

  if (candidates.length === 0) {
    const sensitive = await readProbePayloadInContext(
      session,
      executionContextId,
      SENSITIVE_VALUES_PROBE_EXPRESSION,
      parseSensitiveValuesPayload,
      sessionId,
      retryCache,
      retryFrameId
    );

    return {
      hiddenText: new Set(),
      sensitiveValues: (sensitive?.values ?? []).filter(value => value !== ''),
    };
  }

  const hiddenPromise = readProbePayloadInContext(
    session,
    executionContextId,
    hiddenTextProbeExpression(candidates),
    parseHiddenTextPayload,
    sessionId,
    retryCache,
    retryFrameId
  );
  const sensitivePromise = readProbePayloadInContext(
    session,
    executionContextId,
    SENSITIVE_VALUES_PROBE_EXPRESSION,
    parseSensitiveValuesPayload,
    sessionId,
    retryCache,
    retryFrameId
  );
  const [first, sensitive] = await Promise.all([hiddenPromise, sensitivePromise]);
  const { names, unchecked } = await hiddenNamesOf({
    candidates,
    first,
    frameId,
    session,
    sessionId,
  });

  return {
    hiddenText: names,
    ...(unchecked ? { hiddenTextUnchecked: true } : {}),
    sensitiveValues: (sensitive?.values ?? []).filter(value => value !== ''),
  };
};

/**
 * Playwright's `follow-label` retarget (`InjectedScript.retarget` in the
 * pinned release): a node inside a button-like control acts on that control,
 * and a label, or a node inside one, acts on the control the label names.
 * `browser_type` fills the element this returns, so the sensitive probe must
 * classify the same element.
 */
export const RETARGET_TO_CONTROL_FUNCTION = `function (node) {
  var probe = ${runIsolatedAgentProbe.toString()};
  return probe('retarget', '', node);
}`;

/**
 * Classifies the element a call targets (and, for a submit control, the form
 * it submits). Runs in the element's own context, so it sees the frame the
 * element lives in and the frame's own forms. A target that retargets to
 * another control (a label naming a password field) is classified as that
 * control too.
 */
export const SENSITIVE_TARGET_PROBE_FUNCTION = `function () {
  var probe = ${runIsolatedAgentProbe.toString()};
  return probe('classify', '', this);
}`;

const SHADOW_HOSTABLE_NODE_NAMES: ReadonlySet<string> = new Set([
  'ARTICLE',
  'ASIDE',
  'BLOCKQUOTE',
  'BODY',
  'DIV',
  'FOOTER',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'HEADER',
  'MAIN',
  'NAV',
  'P',
  'SECTION',
  'SPAN',
]);

/**
 * Reads focus through readable frame documents and shadow roots, classifying
 * the deepest focused element in the same isolated-world evaluation. A frame
 * the page cannot read (or a focusable built-in element that may host a closed
 * shadow root) stays a node handle for `DOM.describeNode`, while an unreadable
 * custom element or non-focusable closed shadow host fails closed directly.
 */
const FOCUSED_ELEMENT_PROBE_EXPRESSION = `(() => {
  var htmlName = function (element) {
    return element.namespaceURI === 'http://www.w3.org/1999/xhtml' ? element.localName : '';
  };
  var shadowHostable = {
    article: true, aside: true, blockquote: true, body: true, div: true, footer: true,
    h1: true, h2: true, h3: true, h4: true, h5: true, h6: true,
    header: true, main: true, nav: true, p: true, section: true, span: true
  };
  var closedReadFailed = false;
  var readOpenOrClosed = function (element) {
    try {
      return element.openOrClosedShadowRoot || null;
    } catch (error) {
      closedReadFailed = true;
      return null;
    }
  };
  var shadowRootOf = function (element) {
    var openOrClosed = readOpenOrClosed(element);
    if (openOrClosed) { return openOrClosed; }
    var chromeDom = globalThis.chrome && globalThis.chrome.dom;
    if (chromeDom && typeof chromeDom.openOrClosedShadowRoot === 'function') {
      try {
        var root = chromeDom.openOrClosedShadowRoot(element);
        if (root) { return root; }
      } catch (error) {
        closedReadFailed = true;
      }
    }
    return element.shadowRoot || null;
  };
  var closedRootsReadable = function () {
    if (closedReadFailed) { return false; }
    var root = document.documentElement;
    if (root && 'openOrClosedShadowRoot' in root) {
      readOpenOrClosed(root);
      return !closedReadFailed;
    }
    var chromeDom = globalThis.chrome && globalThis.chrome.dom;
    return Boolean(chromeDom && typeof chromeDom.openOrClosedShadowRoot === 'function');
  };
  var isEditable = function (element) {
    if (element.isContentEditable === true) { return true; }
    var attr = element.getAttribute ? element.getAttribute('contenteditable') : null;
    return attr === '' || attr === 'true' || attr === 'plaintext-only';
  };
  var doc = document;
  var element = doc.activeElement;
  while (element) {
    var name = htmlName(element);
    if (name === 'iframe' || name === 'frame') {
      var child = null;
      try { child = element.contentDocument; } catch (error) { child = null; }
      if (!child) { return element; }
      doc = child;
      element = doc.activeElement;
      continue;
    }
    var shadow = shadowRootOf(element);
    if (shadow) {
      var inner = shadow.activeElement;
      if (inner && inner !== element) {
        element = inner;
        continue;
      }
      return (${SENSITIVE_TARGET_PROBE_FUNCTION}).call(element);
    }
    if (!closedRootsReadable()) {
      if (name.indexOf('-') !== -1) {
        return null;
      }
      if (shadowHostable[name] === true) {
        if (name === 'body') {
          return element;
        }
        if (!isEditable(element) && !element.hasAttribute('tabindex')) {
          return null;
        }
        return element;
      }
    }
    return (${SENSITIVE_TARGET_PROBE_FUNCTION}).call(element);
  }
  return null;
})()`;

interface FocusedEvaluateResult {
  readonly exceptionDetails?: unknown;
  readonly result?: {
    readonly objectId?: string | undefined;
    readonly value?: unknown;
  };
}

/** Reads the focused evaluation response without allocating a schema parse on every keypress. */
const parseFocusedEvaluate = (value: unknown): FocusedEvaluateResult | undefined => {
  if (!isRecord(value)) {
    return;
  }

  const { exceptionDetails, result } = value;

  if (result === undefined) {
    return { exceptionDetails };
  }

  if (!isRecord(result)) {
    return;
  }

  const { objectId, value: resultValue } = result;

  // eslint-disable-next-line anti-slop/no-runtime-typeof -- a debugger objectId is a string when present
  if (objectId !== undefined && typeof objectId !== 'string') {
    return;
  }

  return {
    exceptionDetails,
    result: { objectId, value: resultValue },
  };
};

const objectIdOf = (response: unknown): string | undefined => {
  if (!isRecord(response) || !isRecord(response['object'])) {
    return undefined;
  }

  const { object } = response;

  if (!isRecord(object) || !isString(object['objectId'])) {
    return undefined;
  }

  return object['objectId'];
};

/** A field the probe positively identified as one of the sensitive kinds. */
type SensitiveFieldKind = BrowserSensitiveField['kind'];

interface SensitiveProbePayload {
  readonly fields: readonly { readonly kind: SensitiveFieldKind }[];
  readonly inPaymentForm?: boolean | undefined;
  readonly paymentFormSubmit: boolean;
}

interface ClassifyProbeOptions {
  /** The call submits the target's owning form, e.g. `browser_type` with `submit: true`. */
  readonly submitsForm?: boolean | undefined;
}

const SENSITIVE_FIELD_KINDS: ReadonlySet<string> = new Set([
  'one-time-code',
  'password',
  'payment',
]);

const isSensitiveFieldKind = (value: unknown): value is SensitiveFieldKind =>
  isString(value) && SENSITIVE_FIELD_KINDS.has(value);

const parseSensitiveProbePayload: PayloadParser<SensitiveProbePayload> = value => {
  if (
    !isRecord(value) ||
    !Array.isArray(value['fields']) ||
    !isBoolean(value['paymentFormSubmit']) ||
    (value['inPaymentForm'] !== undefined && !isBoolean(value['inPaymentForm']))
  ) {
    return;
  }

  const fields: { readonly kind: SensitiveFieldKind }[] = [];

  for (const field of value['fields']) {
    if (!isRecord(field) || !isSensitiveFieldKind(field['kind'])) {
      return;
    }

    fields.push({ kind: field['kind'] });
  }

  return {
    fields,
    ...(isBoolean(value['inPaymentForm']) ? { inPaymentForm: value['inPaymentForm'] } : {}),
    paymentFormSubmit: value['paymentFormSubmit'],
  };
};

/**
 * The one sensitive-step classification. `plain` is only returned for a fully
 * parsed, schema-valid probe that positively says the element is an ordinary
 * field; `sensitive` is returned for classified sensitive fields or card-form
 * submissions (with optional frame identifiers and a `reason`); `unknown`
 * carries a `cause` when the probe payload or submission state could not be
 * understood. Callers treat both `sensitive` and `unknown` as sensitive.
 */
export type SensitiveVerdict =
  | { readonly kind: 'plain' }
  | {
      readonly kind: 'sensitive';
      /** Set when the sensitive element is a frame the page cannot read. */
      readonly frameBackendNodeId?: number | undefined;
      /** The same frame by its id, where the probe ran without a debugger protocol (Firefox). */
      readonly frameId?: string | undefined;
      readonly reason: string;
    }
  | { readonly kind: 'unknown'; readonly cause: string };

const classifyField = (kind: SensitiveFieldKind): SensitiveVerdict => ({
  kind: 'sensitive',
  reason: sensitiveReasonForField(kind),
});

/** Classifies a decoded probe payload; anything not fully understood is unknown. */
const classifyProbePayload = (
  parsed: unknown,
  options?: ClassifyProbeOptions
): SensitiveVerdict => {
  const payload = parseSensitiveProbePayload(parsed);

  if (payload === undefined) {
    return { cause: 'the probe payload did not match its schema', kind: 'unknown' };
  }

  if (payload.paymentFormSubmit) {
    return { kind: 'sensitive', reason: SENSITIVE_REASON.cardFormSubmit };
  }

  if (options?.submitsForm === true) {
    if (payload.inPaymentForm === undefined) {
      return { cause: 'the probe did not report payment form membership', kind: 'unknown' };
    }

    if (payload.inPaymentForm) {
      return { kind: 'sensitive', reason: SENSITIVE_REASON.cardFormSubmit };
    }
  }

  const [field] = payload.fields;

  if (field === undefined) {
    return { kind: 'plain' };
  }

  return classifyField(field.kind);
};

/** Classifies one probe payload; anything not fully understood is unknown. */
export const classifyProbeValue = (
  value: unknown,
  options?: ClassifyProbeOptions
): SensitiveVerdict => {
  if (!isString(value)) {
    return { cause: 'the probe returned no text', kind: 'unknown' };
  }

  let parsed: unknown = undefined;

  try {
    parsed = JSON.parse(value);
  } catch {
    return { cause: 'the probe returned malformed JSON', kind: 'unknown' };
  }

  return classifyProbePayload(parsed, options);
};

/** Releases a remote handle after its last use; cleanup failures never change a verdict. */
const releaseObject = async (
  session: Pick<BrowserToolPageSession, 'send'>,
  objectId: string
): Promise<void> => {
  try {
    await session.send('Runtime.releaseObject', { objectId });
  } catch {
    // A destroyed context or closed tab has nothing left to release.
  }
};

/** Classifies one `Runtime.callFunctionOn` reply carrying the target probe payload. */
const classifyCallFunctionResponse = (
  response: unknown,
  options?: ClassifyProbeOptions
): SensitiveVerdict => {
  const value = evaluateValueOf(response);

  return value === undefined
    ? { cause: 'the probe call returned no value', kind: 'unknown' }
    : classifyProbeValue(value.value, options);
};

/** Classifies an element held as a remote object; a failed call is unknown. */
const classifyObject = async (
  session: ProbeSession,
  objectId: string,
  options?: ClassifyProbeOptions
): Promise<SensitiveVerdict> => {
  try {
    return classifyCallFunctionResponse(
      await session.send('Runtime.callFunctionOn', {
        functionDeclaration: SENSITIVE_TARGET_PROBE_FUNCTION,
        objectId,
        returnByValue: true,
      }),
      options
    );
  } catch {
    return { cause: 'the probe call failed', kind: 'unknown' };
  }
};

interface FocusedNodeDescription {
  readonly backendNodeId?: number | undefined;
  readonly hasClosedShadowRoot?: boolean | undefined;
  readonly nodeName?: string | undefined;
}

const focusedNodeOf = (response: unknown): FocusedNodeDescription | undefined => {
  if (!isRecord(response)) {
    return;
  }

  const { node } = response;

  if (node === undefined) {
    return {};
  }

  if (!isRecord(node)) {
    return;
  }

  const { backendNodeId, nodeName, shadowRoots } = node;

  if (backendNodeId !== undefined && !isNumber(backendNodeId)) {
    return;
  }

  if (nodeName !== undefined && !isString(nodeName)) {
    return;
  }

  const hasClosedShadowRoot =
    Array.isArray(shadowRoots) &&
    shadowRoots.some(root => isRecord(root) && root['shadowRootType'] === 'closed');

  return { backendNodeId, hasClosedShadowRoot, nodeName };
};

/** Classifies a focused frame or potential closed-shadow host handle and releases it after use. */
const classifyFocusedHandle = async (
  session: ProbeSession,
  objectId: string,
  evaluationFailed: boolean
): Promise<SensitiveVerdict> => {
  try {
    if (evaluationFailed) {
      return { cause: 'the focused element could not be read', kind: 'unknown' };
    }

    const node = focusedNodeOf(await session.send('DOM.describeNode', { objectId }));
    const nodeName = node?.nodeName?.toUpperCase();

    if (nodeName === 'IFRAME' || nodeName === 'FRAME') {
      if (node === undefined || node.backendNodeId === undefined) {
        return { cause: 'the focused frame has no owner node', kind: 'unknown' };
      }

      return {
        frameBackendNodeId: node.backendNodeId,
        kind: 'sensitive',
        reason: 'typing into a field inside a frame the page cannot read',
      };
    }

    if (node?.hasClosedShadowRoot === true) {
      return { cause: 'the focused element hosts a closed shadow root', kind: 'unknown' };
    }

    if (nodeName !== undefined && SHADOW_HOSTABLE_NODE_NAMES.has(nodeName)) {
      return await classifyObject(session, objectId);
    }

    return { cause: 'the focused node is not a readable element or frame', kind: 'unknown' };
  } finally {
    await releaseObject(session, objectId);
  }
};

/**
 * Reads and classifies the focused element: `browser_press_key` without a target
 * still types into whatever the page has focused. The object handle comes from
 * the same isolated-world read, so a page mutating its DOM cannot redirect it; a
 * frame the page cannot read is sensitive by itself, and any missing or unknown
 * shape is unknown (sensitive), never plain.
 */
export const classifyFocusedElement = async (
  session: ProbeSession,
  frameId?: string
): Promise<SensitiveVerdict> => {
  if (session.isolatedProbe !== undefined) {
    const focus = await readIsolatedFocusProbe(session.isolatedProbe);

    if (focus === undefined) {
      return { cause: 'the focused element could not be read', kind: 'unknown' };
    }

    if (focus.probe === undefined) {
      return focus.frameId === undefined
        ? { cause: 'the focused frame could not be identified', kind: 'unknown' }
        : {
            frameId: focus.frameId,
            kind: 'sensitive',
            reason: 'typing into a field inside a frame the page cannot read',
          };
    }

    return classifyProbePayload(focus.probe);
  }

  try {
    const resolvedFrameId = frameId ?? (await mainFrameId(session));

    if (resolvedFrameId === undefined) {
      return { cause: 'the main frame has no isolated world', kind: 'unknown' };
    }

    const cache = isolatedWorldCacheOf(session);
    let contextId = cache.peek(resolvedFrameId);
    let cached = contextId !== undefined;

    if (contextId === undefined) {
      contextId = await obtainFrameWorld(session, resolvedFrameId);

      if (contextId === undefined) {
        return { cause: 'the main frame has no isolated world', kind: 'unknown' };
      }
    }

    let evaluated: FocusedEvaluateResult | null = null;

    /* eslint-disable no-await-in-loop -- a stale cached context is retried once in a fresh world */
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        evaluated =
          parseFocusedEvaluate(
            await session.send('Runtime.evaluate', {
              contextId,
              expression: FOCUSED_ELEMENT_PROBE_EXPRESSION,
              returnByValue: false,
            })
          ) ?? null;
        break;
      } catch {
        if (attempt > 0 || !cached) {
          return { cause: 'the focused element could not be read', kind: 'unknown' };
        }

        cache.evict(resolvedFrameId, undefined, contextId);
        const freshContextId =
          cache.peek(resolvedFrameId) ?? (await obtainFrameWorld(session, resolvedFrameId));

        if (freshContextId === undefined) {
          return { cause: 'the main frame has no isolated world', kind: 'unknown' };
        }

        contextId = freshContextId;

        cached = false;
      }
    }
    /* eslint-enable no-await-in-loop -- a stale cached context is retried once in a fresh world */

    if (evaluated === null) {
      return { cause: 'the focused element could not be read', kind: 'unknown' };
    }

    const objectId = evaluated.result?.objectId;

    if (evaluated.exceptionDetails !== undefined) {
      return objectId === undefined
        ? { cause: 'the focused element could not be read', kind: 'unknown' }
        : await classifyFocusedHandle(session, objectId, true);
    }

    if (objectId === undefined) {
      return classifyProbeValue(evaluated.result?.value);
    }

    return await classifyFocusedHandle(session, objectId, false);
  } catch {
    return { cause: 'the focused element could not be inspected', kind: 'unknown' };
  }
};

/** A target already resolved by the caller, so the probe does not resolve it again. */
export type ClassifiableTarget =
  | {
      readonly backendNodeId: number;
      readonly kind: 'ref';
      /** A live handle already resolved in the main frame's isolated world for this preflight. */
      readonly objectId?: string | undefined;
      readonly ref: string;
    }
  | {
      readonly frameId?: number | undefined;
      readonly kind: 'selector';
      readonly nodeId: number;
      readonly selector: string;
    }
  | {
      readonly kind: 'ambiguous';
      readonly matches: number;
      readonly selector: string;
    };

/**
 * Classifies one target element. It resolves and probes inside the frame's
 * isolated world, so page script cannot shadow `type`/`getAttribute`; any
 * failure is unknown (sensitive), never plain. A caller that already probed the
 * target passes that memoized combined answer so classification does not inject
 * a second time.
 */
// eslint-disable-next-line max-params -- session, target, known frame, already-resolved target, and cached probe stay explicit
export const classifyTargetElement = async (
  session: ProbeSession,
  target: string,
  frameId?: string,
  resolvedTarget?: ClassifiableTarget,
  readTargetProbe?: () => Promise<IsolatedTargetProbeAnswer | undefined>,
  options?: ClassifyProbeOptions
): Promise<SensitiveVerdict> => {
  try {
    if (session.isolatedProbe !== undefined) {
      const resolved = resolvedTarget ?? (await session.resolveTarget(target));

      if (resolved === undefined) {
        return { cause: 'the target did not resolve', kind: 'unknown' };
      }

      if (resolved.kind === 'ambiguous') {
        return { cause: 'the selector matches several elements', kind: 'unknown' };
      }

      if (resolved.kind !== 'selector') {
        return { cause: 'the target has no selector to probe', kind: 'unknown' };
      }

      // The scripting backend resolves every target to its unique selector in the frame that holds it.
      const answer =
        readTargetProbe === undefined
          ? await readIsolatedTargetProbe(
              session.isolatedProbe,
              resolved.selector,
              resolved.frameId
            )
          : await readTargetProbe();

      return classifyProbePayload(answer?.probe, options);
    }

    if (resolvedTarget?.kind === 'ref' && resolvedTarget.objectId !== undefined) {
      try {
        // The main frame's isolated world already resolved this node during the preflight probe.
        return classifyCallFunctionResponse(
          await session.send('Runtime.callFunctionOn', {
            functionDeclaration: SENSITIVE_TARGET_PROBE_FUNCTION,
            objectId: resolvedTarget.objectId,
            returnByValue: true,
          }),
          options
        );
      } catch {
        // A stale or missing handle falls through to DOM.resolveNode and its fresh-world retry below.
      }
    }

    const resolvedPromise =
      resolvedTarget === undefined
        ? session.resolveTarget(target)
        : Promise.resolve(resolvedTarget);
    const cache = isolatedWorldCacheOf(session);
    let framePromise: Promise<string | undefined> | null = null;
    let contextId: number | null = null;
    let cached = false;
    let contextPromise: Promise<StartedFrameContext | undefined> | null = null;
    let resolvedFrameId = frameId;

    if (frameId === undefined) {
      const knownFrameId = cache.peekMainFrameId();
      const warmContextId = knownFrameId === undefined ? undefined : cache.peek(knownFrameId);

      if (knownFrameId !== undefined && warmContextId !== undefined) {
        resolvedFrameId = knownFrameId;
        contextId = warmContextId;
        cached = true;
      } else {
        framePromise = mainFrameId(session);
        contextPromise = (async () => {
          const readyFrameId = await framePromise;

          if (readyFrameId === undefined) {
            return;
          }

          const hit = cache.peek(readyFrameId);

          if (hit !== undefined) {
            return { cached: true, executionContextId: hit };
          }

          const created = await obtainFrameWorld(session, readyFrameId);

          return created === undefined ? undefined : { cached: false, executionContextId: created };
        })();
      }
    } else {
      contextId = cache.peek(frameId) ?? null;
      cached = contextId !== null;

      if (contextId === null) {
        contextPromise = (async () => {
          const created = await obtainFrameWorld(session, frameId);

          return created === undefined ? undefined : { cached: false, executionContextId: created };
        })();
      }
    }

    const resolved = await resolvedPromise;

    if (resolved === undefined) {
      void contextPromise;
      return { cause: 'the target did not resolve', kind: 'unknown' };
    }

    if (resolved.kind === 'ambiguous') {
      void contextPromise;
      return { cause: 'the selector matches several elements', kind: 'unknown' };
    }

    if (framePromise !== null) {
      resolvedFrameId = await framePromise;
    }

    if (resolvedFrameId === undefined) {
      void contextPromise;
      return { cause: 'the target frame could not be read', kind: 'unknown' };
    }

    if (contextId === null && contextPromise !== null) {
      const started = await contextPromise;
      contextId = started?.executionContextId ?? null;
      cached = started?.cached === true;
    }

    if (contextId === null) {
      return { cause: 'the target frame has no isolated world', kind: 'unknown' };
    }

    let objectId: string | undefined = undefined;

    // eslint-disable-next-line no-await-in-loop -- a stale cached context is retried once in a fresh world
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        objectId = objectIdOf(
          // eslint-disable-next-line no-await-in-loop -- see above
          await session.send(
            'DOM.resolveNode',
            resolved.kind === 'ref'
              ? { backendNodeId: resolved.backendNodeId, executionContextId: contextId }
              : { executionContextId: contextId, nodeId: resolved.nodeId }
          )
        );
        break;
      } catch {
        if (attempt > 0 || !cached) {
          return { cause: 'the target could not be resolved to an object', kind: 'unknown' };
        }

        cache.evict(resolvedFrameId, undefined, contextId);
        const freshContextId =
          cache.peek(resolvedFrameId) ??
          // eslint-disable-next-line no-await-in-loop -- see above
          (await obtainFrameWorld(session, resolvedFrameId));

        if (freshContextId === undefined) {
          return { cause: 'the target frame has no isolated world', kind: 'unknown' };
        }

        contextId = freshContextId;

        cached = false;
      }
    }

    if (objectId === undefined) {
      return { cause: 'the target could not be resolved to an object', kind: 'unknown' };
    }

    return await classifyObject(session, objectId, options);
  } catch {
    return { cause: 'the target could not be inspected', kind: 'unknown' };
  }
};

/** A non-empty argument string, or nothing when the key is absent or not a string. */
export const argumentStringOf = (
  args: Record<string, unknown>,
  key: string
): string | undefined => {
  const value = args[key];

  return isString(value) && value.length > 0 ? value : undefined;
};

/**
 * A `browser_fill_form` field as the vendored contract carries it: `target` is
 * the element reference. Field values and auxiliary properties may be non-string
 * or missing, and malformed siblings are skipped rather than hiding the rest.
 */
const parseFillFormFields = (value: unknown): readonly Record<string, unknown>[] =>
  Array.isArray(value)
    ? value.filter((field): field is Record<string, unknown> => isRecord(field))
    : [];

/**
 * The element references a call carries under `keys`, plus each
 * `browser_fill_form` field's `target`, in argument order without duplicates.
 */
export const targetArgumentsOf = (
  args: Record<string, unknown>,
  keys: readonly string[]
): readonly string[] => {
  const texts: string[] = [];

  for (const key of keys) {
    const text = argumentStringOf(args, key);

    if (text !== undefined) {
      texts.push(text);
    }
  }

  for (const field of parseFillFormFields(args['fields'])) {
    const text = argumentStringOf(field, 'target');

    if (text !== undefined) {
      texts.push(text);
    }
  }

  return [...new Set(texts)];
};

/** The tools whose target element decides whether the step is sensitive. */
const TARGETED_TOOLS: ReadonlySet<string> = new Set([
  'browser_click',
  'browser_drag',
  'browser_fill_form',
  'browser_press_key',
  'browser_select_option',
  'browser_type',
]);

/**
 * The targets a call will type into or click. For targeted tools this collects
 * the non-empty `target`, legacy `ref`/`selector`, and `startTarget`/`endTarget`
 * arguments (the last two used by `browser_drag`), plus one `target` per
 * `browser_fill_form` field, deduplicated in argument order. `browser_press_key`
 * declares no target, so it returns an empty list and the gate probes the
 * focused element instead.
 */
export const sensitiveTargetsOf = (
  toolName: string,
  args: Record<string, unknown>
): readonly string[] =>
  TARGETED_TOOLS.has(toolName)
    ? targetArgumentsOf(args, ['target', 'ref', 'selector', 'startTarget', 'endTarget'])
    : [];

interface SensitiveFieldPresencePayload {
  readonly closed?: boolean | undefined;
  readonly present?: boolean | undefined;
}

const parseSensitiveFieldPresencePayload: PayloadParser<SensitiveFieldPresencePayload> = value => {
  if (!isRecord(value)) {
    return;
  }

  const { closed, present } = value;

  if (closed !== undefined && !isBoolean(closed)) {
    return;
  }

  if (present !== undefined && !isBoolean(present)) {
    return;
  }

  return { closed, present };
};

/**
 * Whether a frame holds any field the sensitive gate protects. `browser_evaluate`
 * and `browser_run_code_unsafe` run model-authored script, which can read and
 * write every field a page script can reach, so their classification is the page
 * itself rather than a target element (the CLI #16285 aligns).
 *
 * Page script also reaches into **open** shadow roots, so the walk recurses
 * through them. A custom element without an open root may still hold a closed
 * one that no probe can read; that is reported as `closed` and the gate treats
 * it as sensitive rather than absent.
 */
export const SENSITIVE_FIELD_PRESENCE_PROBE_EXPRESSION = `(() => {
  var probe = ${runIsolatedAgentProbe.toString()};
  return probe('presence', '');
})()`;

/**
 * `present` when the frame holds a password, one-time-code or payment field,
 * `absent` only when a fully parsed probe said so and no closed shadow root
 * could hide one, and `unknown` when the frame could not be inspected — which
 * the gate treats as sensitive.
 */
export const readFrameSensitiveFields = async (
  session: Pick<BrowserToolPageSession, 'isolatedProbe' | 'probeWorlds' | 'send'>,
  frameId: string,
  sessionId?: string
): Promise<'absent' | 'present' | 'unknown'> => {
  if (session.isolatedProbe !== undefined) {
    return readIsolatedSensitivePresence(session.isolatedProbe, frameId);
  }

  const payload = await readProbePayload(
    session,
    frameId,
    SENSITIVE_FIELD_PRESENCE_PROBE_EXPRESSION,
    parseSensitiveFieldPresencePayload,
    sessionId
  );

  if (payload === undefined) {
    return 'unknown';
  }

  if (payload.present === true) {
    return 'present';
  }

  return payload.closed === true ? 'unknown' : 'absent';
};

/**
 * The visible boxes of password, one-time-code and payment fields, in the
 * frame's viewport coordinates. The read path translates them into the
 * screenshot's document space and blacks them out, so a credential never
 * reaches an agent as pixels either.
 */
export const SENSITIVE_FIELD_BOXES_PROBE_EXPRESSION = `(() => {
  var probe = ${runIsolatedAgentProbe.toString()};
  return probe('field-boxes', '');
})()`;

interface SensitiveBoxesViewport {
  readonly height: number;
  readonly width: number;
}

interface SensitiveBoxesPayload {
  readonly boxes?:
    | readonly {
        readonly height: number;
        readonly width: number;
        // eslint-disable-next-line id-length -- a frame box carries x/y, like the CDP box model it comes from
        readonly x: number;
        // eslint-disable-next-line id-length -- see above
        readonly y: number;
      }[]
    | undefined;
  readonly scrollX?: number | undefined;
  readonly scrollY?: number | undefined;
  readonly viewport?: SensitiveBoxesViewport | undefined;
}

const parseSensitiveBoxesViewport = (value: unknown): SensitiveBoxesViewport | undefined => {
  if (!isRecord(value) || !isNumber(value['height']) || !isNumber(value['width'])) {
    return;
  }

  return { height: value['height'], width: value['width'] };
};

const parseSensitiveBoxesPayload: PayloadParser<SensitiveBoxesPayload> = value => {
  if (!isRecord(value)) {
    return;
  }

  const { boxes, scrollX, scrollY, viewport } = value;

  if (scrollX !== undefined && !isNumber(scrollX)) {
    return;
  }

  if (scrollY !== undefined && !isNumber(scrollY)) {
    return;
  }

  const parsedViewport = viewport === undefined ? undefined : parseSensitiveBoxesViewport(viewport);

  if (viewport !== undefined && parsedViewport === undefined) {
    return;
  }

  if (boxes === undefined) {
    return {
      scrollX,
      scrollY,
      ...(parsedViewport === undefined ? {} : { viewport: parsedViewport }),
    };
  }

  if (!Array.isArray(boxes)) {
    return;
  }

  const parsed: {
    readonly height: number;
    readonly width: number;
    // eslint-disable-next-line id-length -- a frame box carries x/y, like the CDP box model it comes from
    readonly x: number;
    // eslint-disable-next-line id-length -- see above
    readonly y: number;
  }[] = [];

  for (const box of boxes) {
    if (
      !isRecord(box) ||
      !isNumber(box['height']) ||
      !isNumber(box['width']) ||
      !isNumber(box['x']) ||
      !isNumber(box['y'])
    ) {
      return;
    }

    // eslint-disable-next-line id-length -- a frame box carries x/y, like the CDP box model it comes from
    parsed.push({ height: box['height'], width: box['width'], x: box['x'], y: box['y'] });
  }

  return {
    boxes: parsed,
    scrollX,
    scrollY,
    ...(parsedViewport === undefined ? {} : { viewport: parsedViewport }),
  };
};

export interface FrameSensitiveBoxes {
  /** Viewport-relative boxes of the frame's sensitive fields. */
  readonly boxes: readonly {
    readonly height: number;
    readonly width: number;
    // eslint-disable-next-line id-length -- a frame box carries x/y, like the CDP box model it comes from
    readonly x: number;
    // eslint-disable-next-line id-length -- see above
    readonly y: number;
  }[];
  readonly scrollX: number;
  readonly scrollY: number;
  /** The frame's own CSS viewport (`window.innerWidth/innerHeight`), used to detect CSS zoom on owners/ancestors. */
  readonly viewport?: SensitiveBoxesViewport | undefined;
}

/** The sensitive field boxes of one readable frame; empty when the frame is gone. */
export const readFrameSensitiveBoxes = async (
  session: Pick<BrowserToolPageSession, 'send' | 'probeWorlds'>,
  frameId: string,
  sessionId?: string
): Promise<FrameSensitiveBoxes> => {
  try {
    const payload = await readProbePayload(
      session,
      frameId,
      SENSITIVE_FIELD_BOXES_PROBE_EXPRESSION,
      parseSensitiveBoxesPayload,
      sessionId
    );

    return {
      boxes: payload?.boxes ?? [],
      scrollX: payload?.scrollX ?? 0,
      scrollY: payload?.scrollY ?? 0,
      ...(payload?.viewport === undefined ? {} : { viewport: payload.viewport }),
    };
  } catch {
    return { boxes: [], scrollX: 0, scrollY: 0 };
  }
};
