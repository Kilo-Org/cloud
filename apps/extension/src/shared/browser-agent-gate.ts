/* eslint-disable max-lines -- The gate owns grant matching, frame target resolution, sensitive classification and the post-navigate check; splitting it would scatter the pre-action contract. */
import {
  ambiguousSelectorError,
  looksLikeBrowserRef,
  STALE_REF_ERROR,
  hashStepTokenArguments,
  isOAuthConsentUrl,
  isOriginGranted,
  isUploadCall,
  runsPageCode,
  SENSITIVE_REASON,
  toBrowserOrigin,
  toolGrantClass,
} from './browser-agent-checks';
import type {
  BrowserGrant,
  BrowserGrantClass,
  BrowserNeedsPermission,
  BrowserOriginChanged,
  BrowserPermissionItem,
  StepTokenBinding,
  StepTokenNeed,
  StepTokenTake,
} from './browser-agent-checks';
import {
  frameParentMap,
  frameSessionIdOf,
  frameWithOwnerNode,
  mainFrameOf,
  readAgentFrameTree,
  readAgentFrames,
  readFrameOwners,
} from './browser-agent-frames';
import type { AgentFrameInventory, BrowserAgentFrame } from './browser-agent-frames';
import { readIsolatedTargetProbe } from './browser-agent-isolated-probe';
import type { IsolatedTargetProbeAnswer } from './browser-agent-isolated-probe';
import {
  argumentStringOf as argumentString,
  classifyFocusedElement,
  classifyTargetElement,
  frameExecutionContext,
  readFrameSensitiveFields,
  sensitiveTargetsOf,
  targetArgumentsOf,
} from './browser-agent-probes';
import type { ClassifiableTarget } from './browser-agent-probes';
import type { BrowserToolPageSession } from './browser-tool-snapshot';
import type {
  BrowserToolDownload,
  BrowserToolResolvedTarget,
  BrowserToolSession,
  BrowserToolUniqueTarget,
} from './browser-tool-session';
import type { WebMcpToolDescriptor } from './tab-debugger';

/**
 * The agent check module (SPEC "Permission flow", D3, D4, D11): before a CLI
 * agent's call runs, the real origin is resolved at action time — the tab
 * after redirects, or the frame a ref lives in — and a sensitive step needs a
 * single-use token bound to this exact call.
 */

type GateSession = Pick<
  BrowserToolPageSession,
  'isolatedProbe' | 'probeWorlds' | 'send' | 'resolveTarget'
> &
  Pick<BrowserToolSession, 'takeDownloads'>;

type TargetResolver = (target: string) => Promise<BrowserToolResolvedTarget | undefined>;

export interface BrowserSensitiveStep {
  readonly element?: string | undefined;
  readonly origin: string;
  readonly reason: string;
}

export type AgentPreflight =
  | {
      readonly class: 'act' | 'navigate' | 'read';
      /** Main frame id from the active frame inventory, for debugger-backed pre-dispatch re-checks. */
      readonly mainFrameId?: string | undefined;
      /** The origin the call was authorized for: the frame's, or the destination's for a navigate. */
      readonly ok: true;
      readonly origin: string;
      /**
       * The approval this call redeemed, when it was a sensitive step: the matched token, the element
       * the sensitive classification ran on, the origin the approval is bound to (the sensitive
       * element's or focused field's own frame origin), the one file the approval buys when it names
       * one, and the reason it was issued for, so the caller can tell a step approval from a download
       * approval and issues a file approval against the same binding.
       */
      readonly sensitiveToken?:
        | {
            readonly element?: string | undefined;
            readonly need?: StepTokenNeed | undefined;
            readonly origin?: string | undefined;
            readonly reason?: string | undefined;
            readonly token: string;
          }
        | undefined;
      /** The target lives inside a child frame. */
      readonly targetOriginFrame: boolean;
      /**
       * Concrete CDP targets resolved and verified during preflight, keyed by argument target text.
       * Debugger-backed interaction handlers bind to these instead of re-resolving selectors fresh.
       */
      readonly verifiedTargets?: ReadonlyMap<string, BrowserToolUniqueTarget> | undefined;
    }
  | {
      readonly failure:
        | BrowserNeedsPermission
        | BrowserOriginChanged
        | { readonly error: string; readonly kind: 'blocked' };
      readonly ok: false;
      /** Present when the refusal is a sensitive step: the runtime issues the token. */
      readonly sensitive?: BrowserSensitiveStep | undefined;
    };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  // eslint-disable-next-line anti-slop/no-runtime-typeof -- validates one protocol reply at its boundary
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isNumber = (value: unknown): value is number =>
  // eslint-disable-next-line anti-slop/no-runtime-typeof -- validates one protocol reply at its boundary
  typeof value === 'number' && !Number.isNaN(value);

const isString = (value: unknown): value is string =>
  // eslint-disable-next-line anti-slop/no-runtime-typeof -- validates one protocol reply at its boundary
  typeof value === 'string';

const isBoolean = (value: unknown): value is boolean =>
  // eslint-disable-next-line anti-slop/no-runtime-typeof -- validates one protocol reply at its boundary
  typeof value === 'boolean';

interface DescribedNode {
  readonly backendDOMNodeId?: number | undefined;
  readonly localName?: string | undefined;
  readonly nodeName?: string | undefined;
}

const describedNodeOf = (response: unknown): DescribedNode | undefined => {
  if (!isRecord(response)) {
    return undefined;
  }

  const { node } = response;

  if (!isRecord(node)) {
    return undefined;
  }

  return {
    ...(isNumber(node['backendDOMNodeId']) ? { backendDOMNodeId: node['backendDOMNodeId'] } : {}),
    ...(isString(node['localName']) ? { localName: node['localName'] } : {}),
    ...(isString(node['nodeName']) ? { nodeName: node['nodeName'] } : {}),
  };
};

const objectIdOf = (response: unknown): string | undefined => {
  if (!isRecord(response)) {
    return undefined;
  }

  const { object } = response;

  return isRecord(object) && isString(object['objectId']) ? object['objectId'] : undefined;
};

const booleanValueOf = (response: unknown): boolean | undefined => {
  if (!isRecord(response)) {
    return undefined;
  }

  const { result } = response;

  return isRecord(result) && isBoolean(result['value']) ? result['value'] : undefined;
};

/** A resolved target whose frame cannot be established: no grant can cover it. */
const OPAQUE_ORIGIN = 'opaque:null';

interface TargetFrame {
  /** The target sits in a child frame, not the tab's top-level document. */
  readonly frame: boolean;
  /** The id of the frame `origin` belongs to, when the gate found it. */
  readonly frameId?: string;
  readonly origin: string;
  /**
   * The document holding a targeted frame element: a tool on an `<iframe>`
   * runs in, reads or captures its owner's document, so the call needs that
   * document's grant as well as the hosted frame's.
   */
  readonly owner?: { readonly frame: boolean; readonly origin: string };
}

/**
 * The element references a call carries, without human-readable descriptions:
 * a description may coincide with several elements and must not be resolved.
 */
const targetReferencesOf = (args: Record<string, unknown>): readonly string[] =>
  targetArgumentsOf(args, ['target', 'startTarget', 'endTarget']);

/**
 * Every reference a call could target, including the legacy `ref`/`selector`
 * keys, for the frame and sensitive checks. A human-readable description is not
 * a reference and is never resolved.
 */
const targetTextsOf = (args: Record<string, unknown>): readonly string[] =>
  targetArgumentsOf(args, ['target', 'ref', 'selector', 'startTarget', 'endTarget']);

/**
 * Runs in the candidate frame's isolated world, where `document` is that
 * frame's own document and page script cannot shadow it, so a node only
 * matches the frame whose document holds it. A cross-origin child cannot reach
 * the embedder's document to claim it; a same-origin one shares the grant.
 */
const NODE_DOCUMENT_PROBE =
  'function () { var doc = this.ownerDocument || this; return doc === document; }';

/** One preflight call's memoized frame and node resolution, never shared across calls. */
interface PreflightMemo {
  /** Frame ownership by backend node id; concurrent probes of one node share a lookup. */
  readonly nodeOwners: Map<number, Promise<BrowserAgentFrame | undefined>>;
  /** The ref node handle resolved in the main frame's isolated world, reusable for classification. */
  readonly mainNodeObjectIds: Map<number, string>;
  /** Child frame owner nodes, read at most once for this call. */
  readonly readFrameOwners: () => Promise<ReadonlyMap<string, number>>;
  /** Target frame resolution by target text. */
  readonly targetFrames: Map<string, Promise<TargetFrame | undefined>>;
  /** Combined isolated target probe answers by target text; one injection per target. */
  readonly targetProbes: Map<string, Promise<IsolatedTargetProbeAnswer | undefined>>;
}

/** Reads a selector target's combined probe answer once, memoized by target text for one preflight. */
// eslint-disable-next-line max-params -- session, target text, selector, frame id, and the call-scoped memo stay explicit
const isolatedTargetProbeOf = (
  session: GateSession,
  target: string,
  selector: string,
  frameId: number | undefined,
  memo?: PreflightMemo
): Promise<IsolatedTargetProbeAnswer | undefined> => {
  const { isolatedProbe } = session;

  if (isolatedProbe === undefined) {
    // eslint-disable-next-line unicorn/no-useless-undefined -- no probe is the memoized undefined answer
    return Promise.resolve(undefined);
  }

  const cached = memo?.targetProbes.get(target);

  if (cached !== undefined) {
    return cached;
  }

  const pending = readIsolatedTargetProbe(isolatedProbe, selector, frameId);

  memo?.targetProbes.set(target, pending);

  return pending;
};

/** Releases a remote handle after its last use; cleanup failures never change the outcome. */
const releaseRemoteObject = async (session: GateSession, objectId: string): Promise<void> => {
  try {
    await session.send('Runtime.releaseObject', { objectId });
  } catch {
    // A destroyed context or closed tab has nothing left to release.
  }
};

/** Releases every main-frame node handle this preflight kept for classification. */
const releaseMainNodeHandles = async (session: GateSession, memo: PreflightMemo): Promise<void> => {
  const objectIds = [...memo.mainNodeObjectIds.values()];

  memo.mainNodeObjectIds.clear();
  await Promise.all(objectIds.map(objectId => releaseRemoteObject(session, objectId)));
};

/** The node handle this frame's isolated world resolved for the node when it holds its document. */
const frameNodeHandle = async (
  session: GateSession,
  frameId: string,
  backendNodeId: number
): Promise<{ readonly objectId: string } | undefined> => {
  const executionContextId = await frameExecutionContext(session, frameId);

  if (executionContextId === undefined) {
    return undefined;
  }

  let objectId: string | undefined = undefined;
  let ownedHandle: { readonly objectId: string } | undefined = undefined;

  try {
    objectId = objectIdOf(
      await session.send('DOM.resolveNode', { backendNodeId, executionContextId })
    );

    if (objectId === undefined) {
      return undefined;
    }

    const owned = booleanValueOf(
      await session.send('Runtime.callFunctionOn', {
        functionDeclaration: NODE_DOCUMENT_PROBE,
        objectId,
        returnByValue: true,
      })
    );

    if (owned === true) {
      ownedHandle = { objectId };
      objectId = undefined;
    }
  } catch {
    // Fall through to release a handle resolved before the failed probe.
  }

  if (objectId !== undefined) {
    await releaseRemoteObject(session, objectId);
  }

  return ownedHandle;
};

/** Retains a main-frame node handle for classification; releases any other probe handle. */
const retainOrReleaseFrameHandle = async (
  session: GateSession,
  probe: {
    readonly backendNodeId: number;
    readonly frame: BrowserAgentFrame;
    readonly main: BrowserAgentFrame;
    readonly memo: PreflightMemo | undefined;
    readonly objectId: string;
  }
): Promise<void> => {
  if (probe.frame === probe.main && probe.memo !== undefined) {
    probe.memo.mainNodeObjectIds.set(probe.backendNodeId, probe.objectId);

    return;
  }

  // Child handles are not reused for classification; release the probe handle.
  await releaseRemoteObject(session, probe.objectId);
};

/**
 * The frame whose document holds `backendNodeId`. `DOM.describeNode` names a
 * frame only for frame-owner elements, so an ordinary node is attributed by
 * resolving it into each candidate frame's isolated world and asking that
 * world whether the node's document is its own. A snapshot ref's owning frame
 * hint is probed first, so the common case costs one world and two commands;
 * without a matching hint the tab's frame is tried first, and only when it does
 * not hold the node are the child frames probed concurrently.
 */
// eslint-disable-next-line max-params -- session, frames, backend node id, frame hint, and the call-scoped memo stay explicit
const frameOwningNode = (
  session: GateSession,
  frames: readonly BrowserAgentFrame[],
  backendNodeId: number,
  hint?: string,
  memo?: PreflightMemo
): Promise<BrowserAgentFrame | undefined> => {
  const cached = memo?.nodeOwners.get(backendNodeId);

  if (cached !== undefined) {
    return cached;
  }

  const pending = (async () => {
    const [main, ...children] = frames;

    if (main === undefined) {
      return;
    }

    const failedHintFrameId = hint;
    const hinted = hint === undefined ? undefined : frames.find(frame => frame.id === hint);

    if (hinted !== undefined) {
      const hintedHandle = await frameNodeHandle(session, hinted.id, backendNodeId);

      if (hintedHandle !== undefined) {
        await retainOrReleaseFrameHandle(session, {
          backendNodeId,
          frame: hinted,
          main,
          memo,
          objectId: hintedHandle.objectId,
        });

        return hinted;
      }
    }

    if (main.id !== failedHintFrameId) {
      const mainHandle = await frameNodeHandle(session, main.id, backendNodeId);

      if (mainHandle !== undefined) {
        await retainOrReleaseFrameHandle(session, {
          backendNodeId,
          frame: main,
          main,
          memo,
          objectId: mainHandle.objectId,
        });

        return main;
      }
    }

    const candidates = children.filter(frame => frame.id !== failedHintFrameId);

    if (candidates.length === 0) {
      return;
    }

    const probed = await Promise.all(
      candidates.map(async frame => ({
        frame,
        handle: await frameNodeHandle(session, frame.id, backendNodeId),
      }))
    );
    const owner = probed.find(({ handle }) => handle !== undefined)?.frame;

    // Child handles are not reused for classification; release every probe left over.
    await Promise.all(
      probed.flatMap(({ handle }) =>
        handle === undefined ? [] : [releaseRemoteObject(session, handle.objectId)]
      )
    );

    return owner;
  })();

  memo?.nodeOwners.set(backendNodeId, pending);

  return pending;
};

/**
 * The frame one target lives in. An unresolvable target yields nothing — the
 * tool reports its own missing-element error, which is the accurate outcome; a
 * resolved target whose frame is unknown yields the opaque origin so the call
 * is refused instead of falling back to the tab's origin.
 */
// eslint-disable-next-line max-params -- session, frames, target text, the deduplicating resolver, and the call-scoped memo stay explicit
const resolveTargetFrameOf = async (
  session: GateSession,
  frames: readonly BrowserAgentFrame[],
  target: string,
  resolveTarget: TargetResolver,
  memo?: PreflightMemo
): Promise<TargetFrame | undefined> => {
  const resolved = await resolveTarget(target);

  if (resolved === undefined) {
    return undefined;
  }

  if (resolved.kind === 'ambiguous') {
    // The call is refused later as ambiguous; it adds no origin requirement here.
    return undefined;
  }

  // Without a debugger protocol the probe names the frame a frame element hosts (Firefox).
  if (session.isolatedProbe !== undefined && resolved.kind === 'selector') {
    const answer = await isolatedTargetProbeOf(
      session,
      target,
      resolved.selector,
      resolved.frameId,
      memo
    );
    const hosted = answer?.hostedFrame;
    const frame =
      hosted === undefined || hosted.frameId === undefined
        ? undefined
        : frames.find(candidate => candidate.id === hosted.frameId);

    // The document holding the element: the tab's own, or the spliced child frame a ref came from.
    const holder =
      resolved.frameId === undefined
        ? mainFrameOf(frames)
        : frames.find(candidate => candidate.id === String(resolved.frameId));
    const holderFrame: TargetFrame =
      holder === undefined
        ? { frame: true, origin: OPAQUE_ORIGIN }
        : { frame: resolved.frameId !== undefined, frameId: holder.id, origin: holder.origin };

    // A browser that cannot name the hosted frame leaves the element judged by the document that holds it, below.
    if (frame !== undefined) {
      return { frame: true, frameId: frame.id, origin: frame.origin, owner: holderFrame };
    }

    // A ref from a spliced child frame acts in that frame's document, so it needs that frame's grant.
    if (resolved.frameId !== undefined) {
      return holderFrame;
    }
  }

  const describePromise = (async (): Promise<DescribedNode | undefined> => {
    try {
      return describedNodeOf(
        await session.send(
          'DOM.describeNode',
          resolved.kind === 'ref'
            ? { backendNodeId: resolved.backendNodeId }
            : { nodeId: resolved.nodeId }
        )
      );
    } catch {
      return undefined;
    }
  })();
  // A ref's frame ownership is independent of its node description, so both start together.
  const refOwningPromise =
    resolved.kind === 'ref'
      ? frameOwningNode(session, frames, resolved.backendNodeId, resolved.cdpFrameId, memo)
      : undefined;
  const node = await describePromise;

  // An iframe belongs to its parent's document and hosts a child frame: a read or act on that ref needs the hosted frame's origin (how a withheld frame is targeted for its read grant).
  const nodeName = (node?.nodeName ?? node?.localName ?? '').toUpperCase();
  const ownerBackendNodeId =
    node?.backendDOMNodeId ?? (resolved.kind === 'ref' ? resolved.backendNodeId : undefined);

  if ((nodeName === 'FRAME' || nodeName === 'IFRAME') && ownerBackendNodeId !== undefined) {
    const owningPromise =
      resolved.kind === 'ref' &&
      ownerBackendNodeId === resolved.backendNodeId &&
      refOwningPromise !== undefined
        ? refOwningPromise
        : frameOwningNode(session, frames, ownerBackendNodeId, undefined, memo);
    const hostedPromise = (async () => {
      const owners = memo === undefined ? undefined : await memo.readFrameOwners();

      return owners === undefined
        ? frameWithOwnerNode(session, frames, ownerBackendNodeId)
        : frameWithOwnerNode(session, frames, ownerBackendNodeId, owners);
    })();
    const [hosted, owning] = await Promise.all([hostedPromise, owningPromise]);

    // A frame owner whose frame this tab cannot see (an out-of-process iframe, a frame still loading) has no origin the gate can judge.
    return {
      frame: true,
      ...(hosted === undefined ? {} : { frameId: hosted.id }),
      origin: hosted?.origin ?? OPAQUE_ORIGIN,
      owner:
        owning === undefined
          ? { frame: true, origin: OPAQUE_ORIGIN }
          : { frame: owning.parentId !== undefined, origin: owning.origin },
    };
  }

  // A selector is answered by the tab's own document root, so it can only name a node there.
  if (resolved.kind === 'selector') {
    const main = mainFrameOf(frames);

    return main === undefined
      ? { frame: true, origin: OPAQUE_ORIGIN }
      : { frame: false, origin: main.origin };
  }

  const owning = await (refOwningPromise ??
    frameOwningNode(session, frames, resolved.backendNodeId, resolved.cdpFrameId, memo));

  return owning === undefined
    ? { frame: true, origin: OPAQUE_ORIGIN }
    : { frame: owning.parentId !== undefined, frameId: owning.id, origin: owning.origin };
};

// eslint-disable-next-line max-params -- session, frames, target text, the deduplicating resolver, and the call-scoped memo stay explicit
const targetFrameOf = (
  session: GateSession,
  frames: readonly BrowserAgentFrame[],
  target: string,
  resolveTarget: TargetResolver,
  memo?: PreflightMemo
): Promise<TargetFrame | undefined> => {
  const cached = memo?.targetFrames.get(target);

  if (cached !== undefined) {
    return cached;
  }

  const pending = resolveTargetFrameOf(session, frames, target, resolveTarget, memo);

  memo?.targetFrames.set(target, pending);

  return pending;
};

type NavigationDestination =
  | { readonly kind: 'none' }
  | { readonly kind: 'origin'; readonly origin: string }
  | { readonly kind: 'unresolvable'; readonly url: string };

/** Where a tab-opening tool is headed: the URL it carries, and nothing for a tool that only goes back. */
const navigationDestinationOf = (args: Record<string, unknown>): NavigationDestination => {
  const url = argumentString(args, 'url');

  if (url === undefined) {
    return { kind: 'none' };
  }

  const origin = toBrowserOrigin(url);

  // `toBrowserOrigin` names http(s) and file pages only: a tab at any other URL is one the debugger cannot attach to, so no grant can cover it.
  return origin === undefined ? { kind: 'unresolvable', url } : { kind: 'origin', origin };
};

const unresolvableDestinationError = (url: string): string =>
  `Opening ${url} is blocked: a session's tab can only be opened at an http(s) or file page, which is the only kind this session can read.`;

export type NavigateDestinationCheck =
  | { readonly error: string; readonly kind: 'blocked' }
  | { readonly item: BrowserPermissionItem; readonly kind: 'needs_permission' }
  | { readonly kind: 'ok' };

/**
 * The navigate grant a `browser_navigate` needs for its destination, checked
 * before any tab exists: a session's first navigation opens its own tab at that
 * URL, so there is no tab to resolve the origin against yet. A destination no
 * grant can name is refused here, fail closed, exactly as the page path refuses
 * it for an existing tab.
 */
export const navigateDestinationCheck = (
  args: Record<string, unknown>,
  authorized: readonly BrowserGrant[]
): NavigateDestinationCheck => {
  const destination = navigationDestinationOf(args);

  if (destination.kind === 'unresolvable') {
    return { error: unresolvableDestinationError(destination.url), kind: 'blocked' };
  }

  return destination.kind === 'origin' &&
    !isOriginGranted(authorized, 'navigate', destination.origin)
    ? { item: { class: 'navigate', origin: destination.origin }, kind: 'needs_permission' }
    : { kind: 'ok' };
};

/**
 * The same check for a `browser_tabs { action: "new" }`, which is the other way
 * a session's first tab is opened. Every other action opens nothing, so it has
 * no destination to grant.
 */
export const tabsNewDestinationCheck = (
  args: Record<string, unknown>,
  authorized: readonly BrowserGrant[]
): NavigateDestinationCheck =>
  argumentString(args, 'action') === 'new'
    ? navigateDestinationCheck(args, authorized)
    : { kind: 'ok' };

/**
 * Classifies one act call as a sensitive step: a call that hands a local file's
 * contents to the page (an upload, or a drop of local paths), an OAuth consent
 * page, typing into or submitting a password/one-time-code/payment field, or a
 * call that runs page code — model-authored code or a page-registered tool — on
 * a page whose script can reach such a field. A call that runs page code probes
 * the tab's own origin plus every frame with a `read` grant, one probe per frame.
 * A download that the call starts is classified after it ran, by the runtime.
 */
const sensitiveStepFor = async (input: {
  readonly args: Record<string, unknown>;
  readonly authorized: readonly BrowserGrant[];
  readonly childSessions: ReadonlyMap<string, string>;
  readonly frames: readonly BrowserAgentFrame[];
  /** The target is a frame whose own document this read could not place, so its page is unknown. */
  readonly framePageUnknown?: boolean;
  /** Handles the main frame's isolated world resolved for ref targets during this preflight. */
  readonly mainNodeObjectIds: ReadonlyMap<number, string>;
  readonly memo: PreflightMemo;
  readonly origin: string;
  readonly pageUrl: string | undefined;
  readonly resolveTarget: TargetResolver;
  readonly session: GateSession;
  readonly toolName: string;
}): Promise<BrowserSensitiveStep | undefined> => {
  if (isUploadCall(input.toolName, input.args)) {
    return { origin: input.origin, reason: SENSITIVE_REASON.fileUpload };
  }

  if (isOAuthConsentUrl(input.pageUrl)) {
    return { origin: input.origin, reason: SENSITIVE_REASON.oauthConsent };
  }

  // The call acts in a frame this read cannot place, so no page can be ruled out: a consent screen inside it would go unnoticed.
  if (input.framePageUnknown === true) {
    return { origin: input.origin, reason: SENSITIVE_REASON.frameUnverified };
  }

  if (runsPageCode(input.toolName)) {
    // Model-authored code and page-registered code reach every field a page script can reach: the tab's own origin, and every frame with a `read` grant. One probe per such frame.
    const mainOrigin = mainFrameOf(input.frames)?.origin;
    const reachable = input.frames.filter(
      frame =>
        frame.origin === mainOrigin || isOriginGranted(input.authorized, 'read', frame.origin)
    );
    const parents = frameParentMap(input.frames);
    // Probe every reachable frame concurrently, then judge the verdicts in frame-tree order.
    const verdicts = await Promise.all(
      reachable.map(frame =>
        readFrameSensitiveFields(
          input.session,
          frame.id,
          frameSessionIdOf(parents, input.childSessions, frame.id)
        )
      )
    );

    for (const verdict of verdicts) {
      if (verdict === 'present') {
        return { origin: input.origin, reason: SENSITIVE_REASON.script };
      }

      // A frame that cannot be inspected may hold the field the script wants.
      if (verdict === 'unknown') {
        return { origin: input.origin, reason: SENSITIVE_REASON.scriptUnverified };
      }
    }

    return undefined;
  }

  const targets = sensitiveTargetsOf(input.toolName, input.args);

  if (input.toolName === 'browser_press_key' && targets.length === 0) {
    // A press without an element types into whatever the page has focused.
    const verdict = await classifyFocusedElement(input.session, mainFrameOf(input.frames)?.id);

    if (verdict.kind === 'plain') {
      return undefined;
    }

    if (verdict.kind === 'unknown') {
      return { origin: input.origin, reason: SENSITIVE_REASON.unknownField };
    }

    if (verdict.frameId !== undefined) {
      const frameOrigin =
        input.frames.find(frame => frame.id === verdict.frameId)?.origin ?? OPAQUE_ORIGIN;

      return { origin: frameOrigin, reason: `typing into a field inside ${frameOrigin}` };
    }

    if (verdict.frameBackendNodeId === undefined) {
      return { origin: input.origin, reason: verdict.reason };
    }

    // A frame the page cannot read is sensitive by itself; label it with its origin.
    const hosted = await frameWithOwnerNode(
      input.session,
      input.frames,
      verdict.frameBackendNodeId
    );
    const frameOrigin = hosted?.origin ?? OPAQUE_ORIGIN;

    return { origin: frameOrigin, reason: `typing into a field inside ${frameOrigin}` };
  }

  const mainFrameId = mainFrameOf(input.frames)?.id;
  // Probe every target concurrently, then judge the verdicts in argument order.
  const verdicts = await Promise.all(
    targets.map(async target => {
      try {
        const resolved = await input.resolveTarget(target);
        let classifiable: ClassifiableTarget | undefined = resolved;

        if (resolved?.kind === 'ref') {
          const objectId = input.mainNodeObjectIds.get(resolved.backendNodeId);

          if (objectId !== undefined) {
            classifiable = { ...resolved, objectId };
          }
        }

        const readTargetProbe =
          input.session.isolatedProbe !== undefined && resolved?.kind === 'selector'
            ? () =>
                isolatedTargetProbeOf(
                  input.session,
                  target,
                  resolved.selector,
                  resolved.frameId,
                  input.memo
                )
            : undefined;

        return await classifyTargetElement(
          input.session,
          target,
          mainFrameId,
          classifiable,
          readTargetProbe,
          { submitsForm: input.toolName === 'browser_type' && input.args['submit'] === true }
        );
      } catch {
        return { cause: 'the target could not be inspected', kind: 'unknown' } as const;
      }
    })
  );

  for (const [index, verdict] of verdicts.entries()) {
    const target = targets[index];

    if (target !== undefined) {
      if (verdict.kind === 'sensitive') {
        return { element: target, origin: input.origin, reason: verdict.reason };
      }

      if (verdict.kind === 'unknown') {
        // A target that cannot be resolved or classified is assumed sensitive.
        return { element: target, origin: input.origin, reason: SENSITIVE_REASON.unknownField };
      }
    }
  }

  return undefined;
};

/**
 * The document the call acts in, for the OAuth-consent check. A frame target
 * judged by another document's page would hide a consent screen inside it, so
 * a frame this read cannot place has no page instead of the top page's.
 */
const pageUrlFor = async (
  frame: TargetFrame | undefined,
  readFrames: () => Promise<AgentFrameInventory>
): Promise<string | undefined> => {
  const { frames } = await readFrames();

  if (frame === undefined || !frame.frame) {
    return mainFrameOf(frames)?.url;
  }

  // The frame itself when the gate found it: another document may share its origin.
  return frames.find(candidate =>
    frame.frameId === undefined ? candidate.origin === frame.origin : candidate.id === frame.frameId
  )?.url;
};

export interface AgentPreflightInput {
  readonly args: Record<string, unknown>;
  /** The pairs the CLI already approved for this session. */
  readonly authorized: readonly BrowserGrant[];
  /** The call's shared frame inventory, so the preflight and the tool read one tree. */
  readonly readFrames?: (() => Promise<AgentFrameInventory>) | undefined;
  /**
   * The frame inventory the act-time page URL is read from, so a navigation
   * during preflight cannot hide a consent screen behind the shared inventory.
   * Defaults to a fresh read; a dialog overrides it with its opening frame.
   */
  readonly readActionFrames?: (() => Promise<AgentFrameInventory>) | undefined;
  /**
   * The WebMCP tools the tab's top-level document registers, or `undefined`
   * when the page cannot report them. Required so no caller can skip the
   * origin check by omission; the session's `discoverWebMcpTools` supplies it.
   */
  readonly readWebMcpTools: () => Promise<readonly WebMcpToolDescriptor[] | undefined>;
  /** Takes a token against this exact call and burns it; provided by the runtime's store. */
  readonly consumeStepToken: (token: string, binding: StepTokenBinding) => StepTokenTake;
  readonly session: GateSession;
  /** The calling agent session's handle: a step token is bound to it, not just to the tab. */
  readonly sessionHandle: string;
  /** The step tokens the retry carried. */
  readonly stepTokens: readonly string[];
  readonly tabId: number;
  readonly toolName: string;
}

/**
 * The pre-action check: the needed class origin is granted, and an act call
 * that would be sensitive carries a token bound to this tab, tool, element
 * and argument set.
 */
export const preflightAgentCall = async (input: AgentPreflightInput): Promise<AgentPreflight> => {
  const grantClass = toolGrantClass(input.toolName);
  const readFrames = input.readFrames ?? (() => readAgentFrames(input.session));
  const readActionFrames = input.readActionFrames ?? (() => readAgentFrames(input.session));
  const { childSessions, frames } = await readFrames();
  const mainOrigin = mainFrameOf(frames)?.origin ?? OPAQUE_ORIGIN;
  let frameOwnersPromise: Promise<ReadonlyMap<string, number>> | undefined = undefined;
  const memo: PreflightMemo = {
    mainNodeObjectIds: new Map(),
    nodeOwners: new Map(),
    readFrameOwners: () =>
      (frameOwnersPromise ??= readFrameOwners(
        input.session,
        frames.filter(frame => frame.parentId !== undefined).map(frame => frame.id)
      )),
    targetFrames: new Map(),
    targetProbes: new Map(),
  };

  // `browser_tabs` is one tool over four actions: list filters per tab, and select/close enforce the session tab group in the handler; only `new` navigates, so it needs the destination's `navigate` grant here.
  if (input.toolName === 'browser_tabs') {
    const destination = navigationDestinationOf(input.args);
    const check = tabsNewDestinationCheck(input.args, input.authorized);

    if (check.kind === 'blocked') {
      return { failure: { error: check.error, kind: 'blocked' }, ok: false };
    }

    if (check.kind === 'needs_permission') {
      return { failure: { items: [check.item], kind: 'needs_permission' }, ok: false };
    }

    return {
      class: 'act',
      ok: true,
      origin: destination.kind === 'origin' ? destination.origin : mainOrigin,
      targetOriginFrame: false,
    };
  }

  const destination = grantClass === 'navigate' ? navigationDestinationOf(input.args) : undefined;

  /*
   * `browser_webmcp_call` runs a tool the page registered, and discovery and
   * execution both happen in the tab's top-level document. Page script controls
   * the descriptor, so its `origin` is never a permission target: a descriptor
   * that names no origin, or an origin other than the tab's own, is a call the
   * grant cannot describe and is refused — not turned into a prompt. Checked
   * before the required origins, so a mismatch never becomes `needs_permission`.
   */
  if (input.toolName === 'browser_webmcp_call') {
    const requestedName = argumentString(input.args, 'name');

    if (requestedName !== undefined) {
      const tools = await input.readWebMcpTools();
      const descriptor = tools?.find(tool => tool.name === requestedName);

      if (descriptor !== undefined && descriptor.origin === '') {
        return {
          failure: {
            error: `WebMCP tool "${requestedName}" does not name the origin it belongs to, so the call was refused.`,
            kind: 'blocked',
          },
          ok: false,
        };
      }

      if (descriptor !== undefined && descriptor.origin !== mainOrigin) {
        return {
          failure: {
            error: `WebMCP tool "${requestedName}" reports origin ${descriptor.origin} but runs in the tab's own document (${mainOrigin}), so the call was refused.`,
            kind: 'blocked',
          },
          ok: false,
        };
      }
    }
  }

  // A destination no grant can name (a data:, view-source: or chrome: URL) is refused before the tab is touched, matching the page path.
  if (destination?.kind === 'unresolvable') {
    return {
      failure: { error: unresolvableDestinationError(destination.url), kind: 'blocked' },
      ok: false,
    };
  }

  return runResolvedPreflight(input, {
    childSessions,
    destination,
    frames,
    grantClass,
    mainOrigin,
    memo,
    readActionFrames,
  });
};

interface ResolvedPreflightContext {
  readonly childSessions: ReadonlyMap<string, string>;
  readonly destination: NavigationDestination | undefined;
  readonly frames: readonly BrowserAgentFrame[];
  readonly grantClass: BrowserGrantClass;
  readonly mainOrigin: string;
  readonly memo: PreflightMemo;
  readonly readActionFrames: () => Promise<AgentFrameInventory>;
}

const collectVerifiedTargets = async (
  resolvedTargets: ReadonlyMap<string, Promise<BrowserToolResolvedTarget | undefined>>
): Promise<ReadonlyMap<string, BrowserToolUniqueTarget> | undefined> => {
  if (resolvedTargets.size === 0) {
    return undefined;
  }

  const entries = await Promise.all(
    [...resolvedTargets.entries()].map(async ([text, pending]) => [text, await pending] as const)
  );
  const verified = new Map<string, BrowserToolUniqueTarget>();

  for (const [text, resolved] of entries) {
    if (resolved !== undefined && resolved.kind !== 'ambiguous') {
      verified.set(text, resolved);
    }
  }

  return verified.size === 0 ? undefined : verified;
};

/** Runs the target and sensitive-step checks, releasing kept node handles on every outcome. */
const runResolvedPreflight = async (
  input: AgentPreflightInput,
  context: ResolvedPreflightContext
): Promise<AgentPreflight> => {
  try {
    return await evaluateResolvedPreflight(input, context);
  } finally {
    await releaseMainNodeHandles(input.session, context.memo);
  }
};

const evaluateResolvedPreflight = async (
  input: AgentPreflightInput,
  context: ResolvedPreflightContext
): Promise<AgentPreflight> => {
  const { childSessions, destination, frames, grantClass, mainOrigin, memo, readActionFrames } =
    context;
  const targetTexts = grantClass === 'navigate' ? [] : targetTextsOf(input.args);
  const resolvedTargets = new Map<string, Promise<BrowserToolResolvedTarget | undefined>>();
  const resolveTarget: TargetResolver = text => {
    let resolved = resolvedTargets.get(text);

    if (resolved === undefined) {
      resolved = input.session.resolveTarget(text);
      resolvedTargets.set(text, resolved);
    }

    return resolved;
  };
  const resolvedTargetFrames = await Promise.all(
    targetTexts.map(text => targetFrameOf(input.session, frames, text, resolveTarget, memo))
  );
  const targetFrames: TargetFrame[] = resolvedTargetFrames.filter(
    (frame): frame is TargetFrame => frame !== undefined
  );
  const targetFramesByText = new Map<string, TargetFrame | undefined>();

  for (const [index, text] of targetTexts.entries()) {
    targetFramesByText.set(text, resolvedTargetFrames[index]);
  }

  const destinationOrigin = destination?.kind === 'origin' ? destination.origin : undefined;
  const [primaryTargetFrame] = targetFrames;
  const targetFrame: TargetFrame | undefined =
    primaryTargetFrame === undefined
      ? undefined
      : {
          frame: primaryTargetFrame.frame,
          ...(primaryTargetFrame.frameId === undefined
            ? {}
            : { frameId: primaryTargetFrame.frameId }),
          origin: primaryTargetFrame.origin,
        };
  const origin = destinationOrigin ?? targetFrame?.origin ?? mainOrigin;
  const targetOriginFrame = grantClass !== 'navigate' && targetFrame?.frame === true;
  // Every named target's frame needs the grant, not only the tab's top-level origin, and so does the document a tool on a frame element runs in.
  const requiredFrames = targetFrames.flatMap(frame =>
    frame.owner === undefined ? [frame] : [frame.owner, frame]
  );
  const requiredOrigins = new Set<string>(requiredFrames.map(frame => frame.origin));
  // An origin is labelled a frame only when no required document of that origin is the tab's top-level one: a same-site iframe's grant also covers its owner page.
  const frameByOrigin = new Map<string, boolean>();

  for (const frame of requiredFrames) {
    frameByOrigin.set(frame.origin, (frameByOrigin.get(frame.origin) ?? true) && frame.frame);
  }

  if (requiredOrigins.size === 0) {
    requiredOrigins.add(origin);
  }

  // Screenshots capture the tab's compositor surface on every backend, and debugger snapshots of non-iframe targets fall back to the main frame.
  const needsMainDocumentRead =
    input.toolName === 'browser_take_screenshot' ||
    (input.toolName === 'browser_snapshot' &&
      input.session.isolatedProbe === undefined &&
      primaryTargetFrame?.owner === undefined);

  if (needsMainDocumentRead) {
    requiredOrigins.add(mainOrigin);
    frameByOrigin.set(mainOrigin, false);
  }

  const missing = [...requiredOrigins].filter(
    required => !isOriginGranted(input.authorized, grantClass, required)
  );

  if (missing.length > 0) {
    const items: BrowserPermissionItem[] = missing.map(required =>
      frameByOrigin.get(required) === true
        ? { class: grantClass, frame: true, origin: required }
        : { class: grantClass, origin: required }
    );

    return { failure: { items, kind: 'needs_permission' }, ok: false };
  }

  // The call is granted: a selector that names several elements, or a ref no snapshot holds any more, cannot run, so it is refused plainly with the tool's own error before any sensitive-step ask instead of prompting for a call that would fail. Targets were already resolved and memoized during frame resolution; this pass reuses those resolutions.
  const referenceTexts = targetReferencesOf(input.args);
  const resolvedReferences = await Promise.all(referenceTexts.map(text => resolveTarget(text)));

  for (const [index, resolved] of resolvedReferences.entries()) {
    const text = referenceTexts[index];

    if (resolved?.kind === 'ambiguous') {
      return {
        failure: { error: ambiguousSelectorError(resolved.matches), kind: 'blocked' },
        ok: false,
      };
    }

    if (resolved === undefined && text !== undefined && looksLikeBrowserRef(text)) {
      return { failure: { error: STALE_REF_ERROR, kind: 'blocked' }, ok: false };
    }
  }

  if (grantClass !== 'act') {
    return { class: grantClass, ok: true, origin, targetOriginFrame };
  }

  const pageUrl = await pageUrlFor(targetFrame, readActionFrames);
  const sensitive = await sensitiveStepFor({
    args: input.args,
    authorized: input.authorized,
    childSessions,
    ...(targetFrame?.frame === true && pageUrl === undefined ? { framePageUnknown: true } : {}),
    frames,
    mainNodeObjectIds: memo.mainNodeObjectIds,
    memo,
    origin,
    pageUrl,
    resolveTarget,
    session: input.session,
    toolName: input.toolName,
  });
  const isDebuggerSession = input.session.isolatedProbe === undefined;
  const mainFrameId = isDebuggerSession ? mainFrameOf(frames)?.id : undefined;
  const verifiedTargets = isDebuggerSession
    ? await collectVerifiedTargets(resolvedTargets)
    : undefined;
  const debuggerBindings = {
    ...(mainFrameId === undefined ? {} : { mainFrameId }),
    ...(verifiedTargets === undefined ? {} : { verifiedTargets }),
  };

  if (sensitive === undefined) {
    return { class: grantClass, ok: true, origin, targetOriginFrame, ...debuggerBindings };
  }

  if (!isOriginGranted(input.authorized, 'act', sensitive.origin)) {
    return {
      failure: {
        items: [
          {
            class: 'act',
            origin: sensitive.origin,
            ...(sensitive.origin === mainOrigin ? {} : { frame: true }),
          },
        ],
        kind: 'needs_permission',
      },
      ok: false,
    };
  }

  // The approval is labelled with the sensitive element's own frame origin, not the first target's: a password field may live in another frame than the form.
  let sensitiveFrame: TargetFrame | null = null;
  if (sensitive.element !== undefined) {
    sensitiveFrame = targetFramesByText.has(sensitive.element)
      ? (targetFramesByText.get(sensitive.element) ?? null)
      : ((await targetFrameOf(input.session, frames, sensitive.element, resolveTarget, memo)) ??
        null);
  }
  // A focused cross-origin press carries its own frame origin and no element.
  const sensitiveOrigin =
    sensitive.element === undefined ? sensitive.origin : (sensitiveFrame?.origin ?? origin);
  const sensitiveStep = { ...sensitive, origin: sensitiveOrigin };
  const binding: StepTokenBinding = {
    argumentHash: hashStepTokenArguments(input.args),
    // The refusal reports the element that probed sensitive; the runtime issues the token for that element, so the retry must bind exactly it.
    element: sensitive.element,
    origin: sensitiveOrigin,
    session: input.sessionHandle,
    tabId: input.tabId,
    toolName: input.toolName,
  };
  // The first token that names this exact call is the approval it redeems; consumption and single use stay in the
  // Store, so a token that does not match is burnt by its own take and can never be probed for another binding.
  for (const token of input.stepTokens) {
    const take = input.consumeStepToken(token, binding);

    if (take.ok) {
      return {
        class: 'act',
        ok: true,
        origin,
        sensitiveToken: {
          element: sensitive.element,
          need: take.need,
          // The origin the approval was stored under, which is the sensitive element's own frame when it has one.
          origin: sensitiveOrigin,
          reason: take.reason,
          token,
        },
        targetOriginFrame,
        ...debuggerBindings,
      };
    }
  }

  return {
    failure: {
      items: [{ class: 'sensitive', origin: sensitiveOrigin, reason: sensitive.reason }],
      kind: 'needs_permission',
    },
    ok: false,
    sensitive: sensitiveStep,
  };
};

/**
 * The post-action check for a navigate: a redirect moved the tab to another
 * origin than the one the navigation was approved for. A landing origin the
 * call may already open or read is the redirect's answer; any other origin
 * must be asked for before the tab may stay there.
 */
export const postAgentNavigate = async (
  session: Pick<BrowserToolPageSession, 'isolatedProbe' | 'send'>,
  approvedOrigin: string,
  authorized: readonly BrowserGrant[]
): Promise<BrowserOriginChanged | undefined> => {
  const frames = await readAgentFrameTree(session);
  const finalOrigin = mainFrameOf(frames)?.origin;

  if (
    finalOrigin === undefined ||
    finalOrigin === approvedOrigin ||
    isOriginGranted(authorized, 'navigate', finalOrigin) ||
    isOriginGranted(authorized, 'read', finalOrigin)
  ) {
    return undefined;
  }

  return { from: approvedOrigin, kind: 'origin_changed', to: finalOrigin };
};

/**
 * Downloads the tab started since the last check, drained so each is claimed
 * once. An act call that started one without a sensitive token is refused as a
 * sensitive step, and the announcement is the hold's only tab-exact attribution.
 */
export const takeStartedDownloads = (
  session: Pick<BrowserToolSession, 'takeDownloads'>
): readonly BrowserToolDownload[] => session.takeDownloads();
