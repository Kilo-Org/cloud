/* eslint-disable max-lines -- Frame scoping, snapshot splicing and the screenshot mask geometry are one unit: they all key on the same frame tree and owner nodes. */
/* eslint-disable id-length -- frame boxes and their offsets carry x/y, the names the CDP box model and the screenshot clip use. */
import { z } from 'zod';
import {
  applyAgentSnapshotLine,
  createSensitiveValueMasker,
  maskSnapshotLineName,
  originPatternMatches,
  toBrowserOrigin,
} from './browser-agent-checks';
import type { AgentSnapshotLine } from './browser-agent-checks';
import { readFrameAgentProbes, readFrameSensitiveBoxes } from './browser-agent-probes';
import type { FrameSensitiveBoxes } from './browser-agent-probes';
import { readIsolatedFrames } from './browser-agent-isolated-probe';
import type {
  BrowserConsoleMessage,
  BrowserNetworkRequest,
  BrowserToolChildFrame,
  BrowserToolRefEntry,
} from './browser-tool-session';
import type { BrowserToolPageSession } from './browser-tool-snapshot';
import type { ScreenshotBox } from './browser-screenshot-masking';
import {
  MAX_BROWSER_TOOL_NAME_LENGTH,
  MAX_BROWSER_TOOL_SNAPSHOT_LINES,
} from './browser-tool-snapshot';

/**
 * Frame scoping for agent callers (SPEC "Frame scoping"): an agent reads the
 * tab's top-level document plus the frames whose origin it holds a `read`
 * grant for. Every other frame's subtree is replaced by one line naming the
 * origin, its screenshot area is blacked out, and its console/network entries
 * are dropped.
 */

export interface BrowserAgentFrame {
  readonly id: string;
  /** Absent on the tab's main frame. */
  readonly parentId?: string;
  /** `scheme://host[:port]`, `file://`, or the raw origin for a non-web frame. */
  readonly origin: string;
  readonly url: string;
}

const framePayloadSchema = z.object({
  id: z.string(),
  parentId: z.string().optional(),
  securityOrigin: z.string().optional(),
  url: z.string(),
  urlFragment: z.string().optional(),
});
const frameTreeChildSchema = z.object({
  childFrames: z.array(z.unknown()).optional(),
  frame: framePayloadSchema,
});

const frameTreePayloadSchema = z.object({
  frameTree: z.object({
    childFrames: z.array(z.unknown()).optional(),
    frame: framePayloadSchema,
  }),
});

/** How the protocol spells the origin of a sandboxed, `about:` or `data:` document. */
const OPAQUE_SECURITY_ORIGINS: ReadonlySet<string | undefined> = new Set(['', '://', 'null']);

const frameOriginOf = (frame: z.infer<typeof framePayloadSchema>, childFrame: boolean): string => {
  // A sandboxed child frame has an opaque origin whatever its url says; the tab's own document is granted by url.
  if (childFrame && OPAQUE_SECURITY_ORIGINS.has(frame.securityOrigin)) {
    return 'opaque:null';
  }

  const url = frame.url === '' ? frame.urlFragment : frame.url;
  const fromUrl = toBrowserOrigin(url);

  if (fromUrl !== undefined) {
    return fromUrl;
  }

  const declared = frame.securityOrigin ?? '';

  return OPAQUE_SECURITY_ORIGINS.has(declared) ? 'opaque:null' : declared;
};

/** `childTarget` marks an out-of-process iframe's own tree, whose root is a child frame of the tab. */
const flattenFrameTree = (
  root: z.infer<typeof frameTreeChildSchema>,
  childTarget: boolean
): readonly BrowserAgentFrame[] => {
  const frames: BrowserAgentFrame[] = [];
  const visit = (tree: z.infer<typeof frameTreeChildSchema>): void => {
    frames.push({
      id: tree.frame.id,
      origin: frameOriginOf(tree.frame, childTarget || tree !== root),
      ...(tree.frame.parentId === undefined ? {} : { parentId: tree.frame.parentId }),
      url: tree.frame.url,
    });

    for (const child of tree.childFrames ?? []) {
      const nested = frameTreeChildSchema.safeParse(child);

      if (nested.success) {
        visit(nested.data);
      }
    }
  };

  visit(root);

  return frames;
};

/**
 * Flattens `Page.getFrameTree` into the tab's frames, main frame first. A
 * child frame with an opaque declared `securityOrigin` is reported as
 * `opaque:null` regardless of URL; otherwise the origin comes from the frame
 * URL when it is a web URL, else the declared `securityOrigin` (an
 * `about:`/`data:`/sandboxed frame whose declared `securityOrigin` is opaque
 * or absent is reported as `opaque:null`, which no grant can match).
 */
const readSameProcessFrames = async (
  session: Pick<BrowserToolPageSession, 'send'>
): Promise<readonly BrowserAgentFrame[] | undefined> => {
  let payload: Record<string, unknown> | undefined = undefined;

  try {
    payload = await session.send('Page.getFrameTree');
  } catch {
    // The tab may be gone, or a protocol implementation may refuse the call; the caller then has no same-process frame list.
    return undefined;
  }

  const parsed = frameTreePayloadSchema.safeParse(payload);

  if (!parsed.success) {
    return undefined;
  }

  return flattenFrameTree(parsed.data.frameTree, false);
};

/**
 * The tab's frame inventory. Chrome keeps out-of-process iframes out of
 * `Page.getFrameTree`, so the tab's auto-attached child frames — which carry
 * their URL as well as the child session that can read them — are appended as
 * children of the main frame and re-parented onto the document that really
 * holds their owner element.
 */
export interface AgentFrameInventory {
  /** Main frame first; every frame the tab knows about, OOPIFs included. */
  readonly frames: readonly BrowserAgentFrame[];
  /** Flattened child session per out-of-process iframe frame id. */
  readonly childSessions: ReadonlyMap<string, string>;
  /**
   * False when the browser reported no same-process frame tree at all, or
   * refused to report out-of-process iframes. A snapshot can still render the
   * main frame's own tree then, but no capture can prove which regions belong
   * to frames it never saw — so a screenshot must fail closed instead of
   * shipping pixels.
   */
  readonly complete: boolean;
  /** Without a debugger protocol: per frame id, the frame each of its `<iframe>`/`<frame>` elements hosts. */
  readonly owners?: ReadonlyMap<string, readonly (string | undefined)[]>;
}

export type AgentFrameSession = Pick<BrowserToolPageSession, 'isolatedProbe' | 'send'> & {
  readonly childFrames?: () => ReadonlyMap<
    string,
    { readonly url: string; readonly sessionId: string }
  >;
};

/**
 * An out-of-process iframe's own frame tree names the frame that owns it, which
 * is how a nested OOPIF is attached to its real parent instead of the main
 * frame. `DOM.describeNode` cannot answer this: on an iframe element its
 * `frameId` is the hosted frame, not the document holding the element.
 *
 * The same payload carries the frame's own URL and origin, which the attach
 * event may have reported before its document committed (`about:blank`, an
 * opaque origin). Reading it here means every call sees the frame as it is now
 * rather than as it was when the target attached.
 */
const readChildFrame = async (
  session: Pick<BrowserToolPageSession, 'send'>,
  sessionId: string
): Promise<readonly BrowserAgentFrame[] | undefined> => {
  try {
    const parsed = frameTreePayloadSchema.safeParse(
      await session.send('Page.getFrameTree', undefined, sessionId)
    );

    return parsed.success ? flattenFrameTree(parsed.data.frameTree, true) : undefined;
  } catch {
    return undefined;
  }
};

/** Sessions whose browser refused to report out-of-process iframes: their frame list may miss some. */
const sessionsWithoutChildTargets = new WeakSet<object>();

export const readAgentFrames = async (session: AgentFrameSession): Promise<AgentFrameInventory> => {
  // Without a debugger protocol the frame list comes from one content-script injection per frame.
  if (session.isolatedProbe !== undefined) {
    const isolated = await readIsolatedFrames(session.isolatedProbe);

    return {
      childSessions: new Map(),
      complete: isolated.complete,
      frames: isolated.frames,
      owners: isolated.owners,
    };
  }

  const sameProcess = await readSameProcessFrames(session);
  const frames: BrowserAgentFrame[] = [...(sameProcess ?? [])];
  const main = mainFrameOf(frames);
  const childSessions = new Map<string, string>();

  if (main === undefined) {
    // Without a main frame there is no anchor for an OOPIF and no way to tell the tab's own origin: report no frames so every caller withholds.
    return { childSessions, complete: false, frames };
  }

  const attached: ReadonlyMap<string, BrowserToolChildFrame> = session.childFrames?.() ?? new Map();
  const seenFrameIds = new Set(frames.map(frame => frame.id));
  const newChildren = [...attached].filter(([frameId]) => !seenFrameIds.has(frameId));

  for (const [frameId, child] of newChildren) {
    childSessions.set(frameId, child.sessionId);
    seenFrameIds.add(frameId);
  }

  const childFrames = await Promise.all(
    newChildren.map(async ([frameId, child]) => ({
      child,
      frameId,
      tree: await readChildFrame(session, child.sessionId),
    }))
  );

  for (const { child, frameId, tree } of childFrames) {
    const root = tree?.[0];
    const url = root?.url === undefined || root.url === '' ? child.url : root.url;

    frames.push({
      id: frameId,
      // A URL no origin can be read from is opaque, so no grant matches it until the frame's own document names one.
      origin: root?.origin ?? toBrowserOrigin(child.url) ?? 'opaque:null',
      parentId: root?.parentId ?? main.id,
      url,
    });

    for (const nested of tree?.slice(1) ?? []) {
      if (!seenFrameIds.has(nested.id)) {
        seenFrameIds.add(nested.id);
        frames.push({
          id: nested.id,
          origin: nested.origin,
          parentId: nested.parentId ?? frameId,
          url: nested.url,
        });
      }
    }
  }

  return { childSessions, complete: !sessionsWithoutChildTargets.has(session), frames };
};

/**
 * The frames a snapshot, mask or grant check works from. Every caller that
 * only needs the frame list uses this; the child sessions stay internal to the
 * snapshot that splices their trees.
 */
export const readAgentFrameTree = async (
  session: AgentFrameSession
): Promise<readonly BrowserAgentFrame[]> => {
  const inventory = await readAgentFrames(session);

  return inventory.frames;
};

/**
 * One phase's frame inventory. Callers that intentionally share one read
 * within a phase (a targeted snapshot, or the preflight grant check) wrap it
 * once and share the answer. Screenshot masking and post-call withheldFrames
 * reporting must call `readAgentFrames` fresh, because frames can attach or
 * navigate across those boundaries.
 */
export const createAgentFrameReader = (
  session: AgentFrameSession
): (() => Promise<AgentFrameInventory>) => {
  let pending: Promise<AgentFrameInventory> | undefined = undefined;

  return () => {
    pending ??= readAgentFrames(session);

    return pending;
  };
};

/**
 * Enables flattened auto-attach so out-of-process iframes are reachable from
 * the tab's one debugger attachment, and answers whether they are. A refusal
 * keeps the same-document behaviour instead of failing the call, but the
 * session's frame inventory is incomplete until a later attempt succeeds.
 */
export const enableAgentFrameAutoAttach = async (
  session: Pick<BrowserToolPageSession, 'send'>
): Promise<boolean> => {
  try {
    await session.send('Target.setAutoAttach', {
      autoAttach: true,
      flatten: true,
      waitForDebuggerOnStart: false,
    });
    sessionsWithoutChildTargets.delete(session);

    return true;
  } catch {
    // Page.getFrameTree still reports the same-process frames.
    sessionsWithoutChildTargets.add(session);

    return false;
  }
};

/** The tab's top-level frame, the origin every agent call already had to be granted. */
export const mainFrameOf = (frames: readonly BrowserAgentFrame[]): BrowserAgentFrame | undefined =>
  frames.find(frame => frame.parentId === undefined);

/** Active frames from the tab's frame inventory whose origin matches a `read` grant. */
export const readableFramesOf = (
  frames: readonly BrowserAgentFrame[],
  readableOrigins: readonly string[]
): readonly BrowserAgentFrame[] =>
  frames.filter(frame =>
    readableOrigins.some(pattern => originPatternMatches(pattern, frame.origin))
  );

/** Origins (one per frame) whose content the agent may read. */
export const readableFrameIds = (
  frames: readonly BrowserAgentFrame[],
  readableOrigins: readonly string[]
): ReadonlySet<string> => new Set(readableFramesOf(frames, readableOrigins).map(frame => frame.id));

export interface WithheldFrame {
  readonly frameId: string;
  readonly origin: string;
}

/**
 * Frames the agent may not read. The main frame is never withheld: the caller's
 * tab grant is checked before the snapshot runs, and withholding the main
 * document would return an empty page instead of the page it may read.
 */
export const withheldFramesOf = (
  frames: readonly BrowserAgentFrame[],
  readableOrigins: readonly string[]
): readonly WithheldFrame[] =>
  frames
    .filter(
      frame =>
        frame.parentId !== undefined &&
        !readableOrigins.some(pattern => originPatternMatches(pattern, frame.origin))
    )
    .map(frame => ({ frameId: frame.id, origin: frame.origin }));

/**
 * The withheld line a snapshot shows in place of a frame's subtree. Rendered
 * by hand because the shared renderer only emits roles with a name or a ref.
 */
export const withheldFrameLine = (
  origin: string,
  depth: number,
  ref?: string
): AgentSnapshotLine => ({
  attributes: `[origin withheld: ${origin}]`,
  depth,
  name: '',
  ...(ref === undefined ? {} : { ref }),
  role: 'iframe',
});

/* ------------------------------------------------------------------ */
/* Accessibility tree splicing                                         */
/* ------------------------------------------------------------------ */

const axValueSchema = z.object({
  type: z.string().optional(),
  value: z.union([z.boolean(), z.number(), z.string()]).optional(),
});
const axNodeSchema = z.object({
  backendDOMNodeId: z.number().optional(),
  childIds: z.array(z.string()).optional(),
  ignored: z.boolean().optional(),
  name: axValueSchema.optional(),
  nodeId: z.string(),
  properties: z.array(z.object({ name: z.string(), value: axValueSchema.optional() })).optional(),
  role: axValueSchema.optional(),
});
const axTreePayloadSchema = z.object({ nodes: z.array(axNodeSchema).optional() });
type AxNode = z.infer<typeof axNodeSchema>;

const INTERACTIVE_ROLES: ReadonlySet<string> = new Set([
  'button',
  'checkbox',
  'combobox',
  'link',
  'listbox',
  'menuitem',
  'option',
  'radio',
  'searchbox',
  'slider',
  'spinbutton',
  'switch',
  'tab',
  'textbox',
  'treeitem',
]);

const TEXT_ROLES: ReadonlySet<string> = new Set([
  'InlineTextBox',
  'LineBreak',
  'StaticText',
  'text',
]);

const collapseWhitespace = (value: string): string => value.replaceAll(/\s+/gu, ' ').trim();

const axText = (value: z.infer<typeof axValueSchema> | undefined): string =>
  value?.value === undefined ? '' : String(value.value);

const REF_PATTERN = /^e(\d+)$/u;

/** Ref → backend node id: refs encode the node id, so a withheld frame's refs can be recognised. */
export const backendNodeIdOfRef = (ref: string): number | undefined => {
  const match = REF_PATTERN.exec(ref);

  return match === null ? undefined : Number(match[1]);
};

export interface ScopedSnapshotInput {
  /** The main frame's own accessibility tree. */
  readonly topNodes: readonly AxNode[];
  /** Owner iframe backend node id → frame id, for every child frame. */
  readonly ownerFrameByBackendNodeId: ReadonlyMap<number, string>;
  /**
   * Per-frame owner maps (`backendNodeId → childFrameId`) for spliced frames
   * living in another CDP session, so each child session splices and withholds
   * its own nested subframes without colliding with tab-session node ids.
   */
  readonly ownerFramesByFrameId?: ReadonlyMap<string, ReadonlyMap<number, string>>;
  /** Accessibility trees of the frames the agent may read, keyed by frame id. */
  readonly readableTrees: ReadonlyMap<string, readonly AxNode[]>;
  /** Withheld frame id → origin. */
  readonly withheld: ReadonlyMap<string, string>;
  /**
   * Frames whose tree comes from their own CDP session. Backend node ids are
   * per agent, so an out-of-process document's ids are unrelated to the tab's:
   * matching them against the owner map would splice the wrong tree.
   */
  readonly childSessionFrameIds?: ReadonlySet<string>;
  readonly depth?: number | undefined;
  /** Lines rendered before the walk stops; a snapshot prints `MAX_BROWSER_TOOL_SNAPSHOT_LINES`, a search reads `MAX_BROWSER_TOOL_FIND_LINES`. */
  readonly maxLines?: number | undefined;
}

export interface ScopedSnapshot {
  readonly lines: readonly AgentSnapshotLine[];
  readonly refs: readonly BrowserToolRefEntry[];
  readonly truncated: boolean;
  /** Withheld frames whose owner element produced a line of their own. */
  readonly renderedWithheldFrameIds: ReadonlySet<string>;
}

/** No owner nodes live in this tree: used for a frame document read through its own session. */
const EMPTY_OWNERS: ReadonlyMap<number, string> = new Map();

/** One tree the walk renders, with the owner map that describes its own node ids. */
interface WalkTree {
  readonly nodes: readonly AxNode[];
  readonly owners: ReadonlyMap<number, string>;
}

/**
 * Renders the main frame's tree with each child frame spliced in: a readable
 * frame's document replaces the iframe node's children, a withheld frame's
 * subtree becomes the single withheld line. Ref allocation matches the shared
 * snapshot renderer (`e<backendNodeId>`), so a ref from a readable frame keeps
 * resolving after this scoped snapshot.
 */
export const buildScopedSnapshot = (input: ScopedSnapshotInput): ScopedSnapshot => {
  const lines: AgentSnapshotLine[] = [];
  const refs: BrowserToolRefEntry[] = [];
  const renderedWithheldFrameIds = new Set<string>();
  let truncated = false;

  const walk = (tree: WalkTree, depthBudget: number | undefined, depth: number): void => {
    const { nodes, owners } = tree;
    const byId = new Map<string, AxNode>();

    for (const node of nodes) {
      byId.set(node.nodeId, node);
    }

    const childIds = new Set<string>();

    for (const node of nodes) {
      for (const childId of node.childIds ?? []) {
        childIds.add(childId);
      }
    }

    const visit = (node: AxNode, atDepth: number): void => {
      if (lines.length >= (input.maxLines ?? MAX_BROWSER_TOOL_SNAPSHOT_LINES)) {
        truncated = true;

        return;
      }

      const role = collapseWhitespace(axText(node.role));
      const name = collapseWhitespace(axText(node.name)).slice(0, MAX_BROWSER_TOOL_NAME_LENGTH);
      const backendNodeId = node.backendDOMNodeId;
      const ownerFrameId = backendNodeId === undefined ? undefined : owners.get(backendNodeId);
      const withheldOrigin =
        ownerFrameId === undefined ? undefined : input.withheld.get(ownerFrameId);
      const interactive = INTERACTIVE_ROLES.has(role);
      const textRole = TEXT_ROLES.has(role);
      const ignored = node.ignored === true;
      const linesBefore = lines.length;

      if (!ignored && withheldOrigin === undefined) {
        if (textRole) {
          if (name !== '' && (node.childIds ?? []).length === 0) {
            lines.push({ depth: atDepth, name, role: '', textLeaf: true });
          }
        } else if (role !== '' && (name !== '' || interactive)) {
          const emittedRef =
            interactive && backendNodeId !== undefined ? `e${String(backendNodeId)}` : undefined;

          if (emittedRef !== undefined && backendNodeId !== undefined) {
            refs.push({ backendNodeId, ref: emittedRef });
          }

          lines.push({
            depth: atDepth,
            name,
            role,
            ...(emittedRef === undefined ? {} : { ref: emittedRef }),
          });
        }
      }

      const childDepth = lines.length > linesBefore ? atDepth + 1 : atDepth;

      if (depthBudget !== undefined && childDepth > depthBudget) {
        return;
      }

      if (withheldOrigin !== undefined) {
        // A withheld frame's owner element is all the agent may see of it: one line carrying a ref (so the frame can be targeted for `read:<origin>`) and the withheld origin, with no child node and no document content. Rendered like the Playwright backend's `- iframe [ref=eN] [origin withheld: <origin>]`.
        const emittedRef = backendNodeId === undefined ? undefined : `e${String(backendNodeId)}`;

        if (emittedRef !== undefined && backendNodeId !== undefined) {
          refs.push({ backendNodeId, ref: emittedRef });
        }

        lines.push(withheldFrameLine(withheldOrigin, atDepth, emittedRef));

        if (ownerFrameId !== undefined) {
          renderedWithheldFrameIds.add(ownerFrameId);
        }

        return;
      }

      if (ownerFrameId !== undefined) {
        const readableTree = input.readableTrees.get(ownerFrameId);

        if (readableTree !== undefined) {
          // A frame read through its own session has its own node-id space; use that session's owner map when present.
          const childOwners =
            input.ownerFramesByFrameId?.get(ownerFrameId) ??
            (input.childSessionFrameIds?.has(ownerFrameId) === true ? EMPTY_OWNERS : owners);

          walk(
            {
              nodes: readableTree,
              owners: childOwners,
            },
            depthBudget,
            childDepth
          );
          return;
        }
      }

      for (const childId of node.childIds ?? []) {
        const child = byId.get(childId);

        if (child !== undefined) {
          visit(child, childDepth);
        }
      }
    };

    for (const node of nodes) {
      if (!childIds.has(node.nodeId)) {
        visit(node, depth);
      }
    }
  };

  walk({ nodes: input.topNodes, owners: input.ownerFrameByBackendNodeId }, input.depth, 0);

  return { lines, refs, renderedWithheldFrameIds, truncated };
};

/** Maps each frame id in a tab's frame list to its parent frame id (`undefined` for the main frame). */
export const frameParentMap = (
  frames: readonly BrowserAgentFrame[]
): ReadonlyMap<string, string | undefined> => {
  const parents = new Map<string, string | undefined>();

  for (const frame of frames) {
    parents.set(frame.id, frame.parentId);
  }

  return parents;
};

const ownerSessionRootOf = (
  parents: ReadonlyMap<string, string | undefined>,
  childSessions: ReadonlyMap<string, string> | undefined,
  frameId: string
): string | undefined => {
  if (childSessions === undefined || childSessions.size === 0) {
    return undefined;
  }

  const visited = new Set<string>();
  let current = parents.get(frameId);

  while (current !== undefined && !visited.has(current)) {
    visited.add(current);

    if (childSessions.has(current)) {
      return current;
    }

    current = parents.get(current);
  }

  return undefined;
};

/**
 * CDP flattened child session id that hosts `frameId`'s document: `frameId`'s
 * own OOPIF session when it is an out-of-process root, else the enclosing
 * OOPIF's session for a same-process subframe hosted inside one.
 */
export const frameSessionIdOf = (
  parents: ReadonlyMap<string, string | undefined>,
  childSessions: ReadonlyMap<string, string> | undefined,
  frameId: string
): string | undefined => {
  const direct = childSessions?.get(frameId);

  if (direct !== undefined) {
    return direct;
  }

  const sessionRoot = ownerSessionRootOf(parents, childSessions, frameId);

  return sessionRoot === undefined ? undefined : childSessions?.get(sessionRoot);
};

/**
 * One frame's CDP channel: the tab's own session for a same-process frame, or
 * the flattened child session of an out-of-process iframe, which is the only
 * way to read that frame's document.
 */
interface FrameChannel {
  /** True when `send` addresses a child session rather than the tab. */
  readonly child: boolean;
  /** True when `send` addresses a child session's own local root document (no `frameId` param). */
  readonly childRoot: boolean;
  readonly send: (
    method: string,
    params?: Record<string, unknown>
  ) => Promise<Record<string, unknown> | undefined>;
}

const frameChannel = (input: {
  readonly childSessions: ReadonlyMap<string, string>;
  readonly frameId: string;
  readonly parents: ReadonlyMap<string, string | undefined>;
  readonly session: Pick<BrowserToolPageSession, 'send'>;
}): FrameChannel => {
  const sessionId = frameSessionIdOf(input.parents, input.childSessions, input.frameId);

  if (sessionId === undefined) {
    return {
      child: false,
      childRoot: false,
      send: (method, params) => input.session.send(method, params),
    };
  }

  return {
    child: true,
    childRoot: input.childSessions.has(input.frameId),
    send: (method, params) => input.session.send(method, params, sessionId),
  };
};

/**
 * Reads one frame's accessibility tree. `undefined` means the frame could not
 * be read at all — the caller then withholds it instead of splicing an empty
 * document, which would hide the frame from the snapshot.
 * A child session's local root reads its own document without a `frameId`,
 * while a same-process subframe hosted inside that OOPIF passes its `frameId`.
 */
const readFrameAxTree = async (
  channel: FrameChannel,
  frameId?: string
): Promise<readonly AxNode[] | undefined> => {
  try {
    const parsed = axTreePayloadSchema.safeParse(
      await channel.send(
        'Accessibility.getFullAXTree',
        frameId === undefined || channel.childRoot ? {} : { frameId }
      )
    );

    return parsed.success ? (parsed.data.nodes ?? []) : undefined;
  } catch {
    // A frame that navigated, detached, or never had a readable session.
    return undefined;
  }
};

const frameOwnerResultSchema = z.object({
  backendNodeId: z.number().optional(),
  nodeId: z.number().optional(),
});

/** One frame's owner element backend node id, or undefined when the frame has no readable owner. */
const readFrameOwner = async (
  session: Pick<BrowserToolPageSession, 'send'>,
  frameId: string,
  sessionId?: string
): Promise<number | undefined> => {
  try {
    const parsed = frameOwnerResultSchema.safeParse(
      sessionId === undefined
        ? await session.send('DOM.getFrameOwner', { frameId })
        : await session.send('DOM.getFrameOwner', { frameId }, sessionId)
    );

    return parsed.success ? parsed.data.backendNodeId : undefined;
  } catch {
    // A frame without an owner node (racing navigation) contributes no anchor.
    return undefined;
  }
};

/**
 * Owner iframe backend node id per child frame (`DOM.getFrameOwner`), the
 * anchor the tree splice and the screenshot mask both key on.
 */
export const readFrameOwners = async (
  session: Pick<BrowserToolPageSession, 'send'>,
  frameIds: readonly string[]
): Promise<ReadonlyMap<string, number>> => {
  if (frameIds.length === 0) {
    return new Map();
  }

  const entries = await Promise.all(
    frameIds.map(async frameId => [frameId, await readFrameOwner(session, frameId)] as const)
  );
  const owners = new Map<string, number>();

  for (const [frameId, owner] of entries) {
    if (owner !== undefined) {
      owners.set(frameId, owner);
    }
  }

  return owners;
};

interface FrameOwnerAnchor {
  readonly backendNodeId: number;
  readonly sessionId: string | undefined;
  readonly sessionRoot: string | undefined;
}

const readFrameOwnerAnchors = async (input: {
  readonly childSessions?: ReadonlyMap<string, string> | undefined;
  readonly frameIds: ReadonlySet<string>;
  readonly parents: ReadonlyMap<string, string | undefined>;
  readonly preloadedOwners?: ReadonlyMap<string, number> | undefined;
  readonly session: Pick<BrowserToolPageSession, 'send'>;
}): Promise<ReadonlyMap<string, FrameOwnerAnchor>> => {
  if (input.frameIds.size === 0) {
    return new Map();
  }

  const entries = await Promise.all(
    Array.from(input.frameIds, async frameId => {
      const sessionRoot = ownerSessionRootOf(input.parents, input.childSessions, frameId);
      const sessionId =
        sessionRoot === undefined ? undefined : input.childSessions?.get(sessionRoot);
      const backendNodeId =
        sessionId === undefined && input.preloadedOwners !== undefined
          ? input.preloadedOwners.get(frameId)
          : await readFrameOwner(input.session, frameId, sessionId);

      return [
        frameId,
        backendNodeId === undefined ? undefined : { backendNodeId, sessionId, sessionRoot },
      ] as const;
    })
  );
  const anchors = new Map<string, FrameOwnerAnchor>();

  for (const [frameId, anchor] of entries) {
    if (anchor !== undefined) {
      anchors.set(frameId, anchor);
    }
  }

  return anchors;
};

/**
 * The child frame whose owner element is this node. `DOM.describeNode` reports
 * an iframe element as living in its parent's document, so a target that is the
 * iframe itself is mapped to the frame it hosts through `DOM.getFrameOwner`.
 */
// eslint-disable-next-line max-params -- session, frames, owner node id, and preloaded owners stay explicit
export const frameWithOwnerNode = async (
  session: Pick<BrowserToolPageSession, 'send'>,
  frames: readonly BrowserAgentFrame[],
  backendNodeId: number,
  preloadedOwners?: ReadonlyMap<string, number>
): Promise<BrowserAgentFrame | undefined> => {
  const children = frames.filter(frame => frame.parentId !== undefined);

  if (children.length === 0) {
    return undefined;
  }

  const owners =
    preloadedOwners ??
    (await readFrameOwners(
      session,
      children.map(frame => frame.id)
    ));

  return children.find(frame => owners.get(frame.id) === backendNodeId);
};

/** Every frame below `rootId`, document order, excluding the root itself. */
const descendantFramesOf = (
  frames: readonly BrowserAgentFrame[],
  rootId: string
): readonly BrowserAgentFrame[] => {
  const childrenByParent = new Map<string, BrowserAgentFrame[]>();

  for (const frame of frames) {
    if (frame.parentId !== undefined) {
      const siblings = childrenByParent.get(frame.parentId) ?? [];

      siblings.push(frame);
      childrenByParent.set(frame.parentId, siblings);
    }
  }

  const descendants: BrowserAgentFrame[] = [];
  const visit = (parentId: string): void => {
    for (const child of childrenByParent.get(parentId) ?? []) {
      descendants.push(child);
      visit(child.id);
    }
  };

  visit(rootId);

  return descendants;
};

export interface AgentSnapshotCapture {
  readonly lines: readonly AgentSnapshotLine[];
  readonly refs: readonly BrowserToolRefEntry[];
  readonly text: string;
  readonly truncated: boolean;
  readonly withheldFrames: readonly string[];
  /** Frames whose content this capture included, for the probes that follow it. */
  readonly readableFrameIds: readonly string[];
  /** Flattened child session per out-of-process iframe, so probes read the frame's own process. */
  readonly childSessions?: ReadonlyMap<string, string>;
}

export interface AgentReadScope {
  /** Origins the caller holds `read` for; the main frame is included by the tool gate. */
  readonly readableOrigins: readonly string[];
}

const renderLine = (line: AgentSnapshotLine): string => {
  const indent = '  '.repeat(line.depth);

  if (line.textLeaf === true) {
    return `${indent}- text: ${line.name}`;
  }

  const name = line.name === '' ? '' : ` "${line.name.replaceAll('"', '')}"`;
  const ref = line.ref === undefined ? '' : ` [ref=${line.ref}]`;
  const attributes = line.attributes === undefined ? '' : ` ${line.attributes}`;

  return `${indent}- ${line.role}${name}${ref}${attributes}`;
};

/** The line renderer shared with the plain snapshot path; exported so the agent format stays one format. */
export const renderAgentSnapshotLine = renderLine;

const markFrameSubtreeUnreadable = (input: {
  readonly frames: readonly BrowserAgentFrame[];
  readonly readableTrees: Map<string, readonly AxNode[]>;
  readonly sessionRoot: string;
  readonly unreadableFrameIds: Set<string>;
  readonly withheldByFrameId: Map<string, string>;
}): boolean => {
  const rootFrame = input.frames.find(frame => frame.id === input.sessionRoot);

  if (rootFrame === undefined) {
    return false;
  }

  for (const id of [
    input.sessionRoot,
    ...descendantFramesOf(input.frames, input.sessionRoot).map(frame => frame.id),
  ]) {
    input.readableTrees.delete(id);
    input.unreadableFrameIds.add(id);
  }

  if (input.withheldByFrameId.has(input.sessionRoot)) {
    return false;
  }

  input.withheldByFrameId.set(input.sessionRoot, rootFrame.origin);

  return true;
};

const enclosingUnanchoredFrameOf = (input: {
  readonly childSessions: ReadonlyMap<string, string>;
  readonly frameId: string;
  readonly parents: ReadonlyMap<string, string | undefined>;
}): string | undefined => {
  const sessionRoot = ownerSessionRootOf(input.parents, input.childSessions, input.frameId);

  if (sessionRoot !== undefined) {
    return sessionRoot;
  }

  // An attached OOPIF runs in its own renderer process and never inlines AX nodes into the tab tree.
  return input.childSessions.has(input.frameId) ? undefined : input.parents.get(input.frameId);
};

/**
 * Fails closed when a queried withheld descendant has no readable owner element
 * in its enclosing same-process document (tab session or child OOPIF session):
 * without that anchor, walking the enclosing tree could expose inlined
 * accessibility nodes. Propagates to a fixpoint across nested frames and
 * returns true when `rootId` itself (or an ancestor containing `rootId`) must
 * be withheld.
 */
const withholdUnanchoredSubtrees = (input: {
  readonly childSessions: ReadonlyMap<string, string>;
  readonly descendantIds: ReadonlySet<string>;
  readonly frames: readonly BrowserAgentFrame[];
  readonly ownerAnchors: ReadonlyMap<string, FrameOwnerAnchor>;
  readonly parents: ReadonlyMap<string, string | undefined>;
  readonly readableTrees: Map<string, readonly AxNode[]>;
  readonly rootId: string;
  readonly unreadableFrameIds: Set<string>;
  readonly withheldByFrameId: Map<string, string>;
}): boolean => {
  let changed = true;

  while (changed) {
    changed = false;
    const unanchoredRoots = new Set<string>();

    for (const frameId of input.withheldByFrameId.keys()) {
      const enclosing =
        input.descendantIds.has(frameId) && !input.ownerAnchors.has(frameId)
          ? enclosingUnanchoredFrameOf({
              childSessions: input.childSessions,
              frameId,
              parents: input.parents,
            })
          : undefined;

      if (enclosing === input.rootId) {
        return true;
      }

      if (enclosing !== undefined) {
        unanchoredRoots.add(enclosing);
      }
    }

    for (const sessionRoot of unanchoredRoots) {
      if (
        markFrameSubtreeUnreadable({
          frames: input.frames,
          readableTrees: input.readableTrees,
          sessionRoot,
          unreadableFrameIds: input.unreadableFrameIds,
          withheldByFrameId: input.withheldByFrameId,
        })
      ) {
        changed = true;
      }

      if (input.unreadableFrameIds.has(input.rootId)) {
        return true;
      }
    }
  }

  return input.unreadableFrameIds.has(input.rootId);
};

/**
 * Captures the agent's scoped snapshot: the tab's frames are read from CDP,
 * frames without a `read` grant are withheld, and every readable frame's tree
 * is spliced into the root frame's tree at its iframe node. The root is the
 * tab's main frame unless `rootFrameId` names a frame the caller targeted (a
 * granted iframe), whose document then becomes the snapshot.
 */
export const captureAgentAriaSnapshot = async (
  session: AgentFrameSession,
  scope: AgentReadScope,
  options: {
    readonly depth?: number | undefined;
    readonly maxLines?: number | undefined;
    readonly rootFrameId?: string | undefined;
    /** The call's shared frame inventory reader; falls back to reading the tab's frames once. */
    readonly readFrames?: (() => Promise<AgentFrameInventory>) | undefined;
  } = {}
): Promise<AgentSnapshotCapture> => {
  const inventory =
    options.readFrames === undefined ? await readAgentFrames(session) : await options.readFrames();
  const { frames } = inventory;
  const tabChannel: FrameChannel = {
    child: false,
    childRoot: false,
    send: (method, params) => session.send(method, params),
  };

  const root =
    options.rootFrameId === undefined
      ? mainFrameOf(frames)
      : frames.find(frame => frame.id === options.rootFrameId);

  if (root === undefined) {
    // Fail closed on a targeted frame the tab does not know. Without any frame list the tab's own document is still readable: its tree is the one `Accessibility.getFullAXTree` returns for the target, and it never carries a child frame's content, so rendering it leaks nothing.
    const topNodes = frames.length === 0 ? ((await readFrameAxTree(tabChannel)) ?? []) : [];

    if (topNodes.length === 0) {
      return {
        childSessions: inventory.childSessions,
        lines: [],
        readableFrameIds: [],
        refs: [],
        text: '(no accessibility nodes)',
        truncated: false,
        withheldFrames: [],
      };
    }

    const unframed = buildScopedSnapshot({
      maxLines: options.maxLines,
      ownerFrameByBackendNodeId: new Map(),
      readableTrees: new Map(),
      topNodes,
      withheld: new Map(),
    });

    return {
      childSessions: inventory.childSessions,
      lines: unframed.lines,
      readableFrameIds: [],
      refs: unframed.refs,
      text: unframed.lines.map(renderLine).join('\n'),
      truncated: unframed.truncated,
      withheldFrames: [],
    };
  }

  const withheld = withheldFramesOf(frames, scope.readableOrigins);
  const withheldByFrameId = new Map(withheld.map(frame => [frame.frameId, frame.origin]));

  if (withheldByFrameId.has(root.id)) {
    // Fail closed: a root the caller may not read is not read at all.
    return {
      childSessions: inventory.childSessions,
      lines: [],
      readableFrameIds: [],
      refs: [],
      text: '(no accessibility nodes)',
      truncated: false,
      withheldFrames: withheld.map(frame => frame.origin),
    };
  }

  const descendants = descendantFramesOf(frames, root.id);
  const readableTreeFrames = descendants.filter(frame => !withheldByFrameId.has(frame.id));
  const parents = frameParentMap(frames);

  const rootChannel = frameChannel({
    childSessions: inventory.childSessions,
    frameId: root.id,
    parents,
    session,
  });
  let topNodes = await readFrameAxTree(rootChannel, root.id);

  if (topNodes === undefined && !rootChannel.child) {
    // A failed frame-addressed read falls back to the target's own tree, so a protocol that refuses the parameter cannot blank the page the agent may read.
    topNodes = await readFrameAxTree(rootChannel);
  }

  if (topNodes === undefined) {
    return {
      childSessions: inventory.childSessions,
      lines: [],
      readableFrameIds: [],
      refs: [],
      text: '(no accessibility nodes)',
      truncated: false,
      withheldFrames: withheld.map(frame => frame.origin),
    };
  }

  const readableTrees = new Map<string, readonly AxNode[]>();
  const unreadableFrameIds = new Set<string>();
  const descendantIds = new Set(descendants.map(frame => frame.id));
  const [treeReads, ownerAnchors] = await Promise.all([
    Promise.all(
      readableTreeFrames.map(async frame => ({
        frame,
        tree: await readFrameAxTree(
          frameChannel({
            childSessions: inventory.childSessions,
            frameId: frame.id,
            parents,
            session,
          }),
          frame.id
        ),
      }))
    ),
    readFrameOwnerAnchors({
      childSessions: inventory.childSessions,
      frameIds: descendantIds,
      parents,
      session,
    }),
  ]);

  // A frame can navigate between the inventory and its accessibility read: only a frame that still shows a readable document keeps its tree.
  const current = await readAgentFrames(session);
  const stillReadable = readableFrameIds(current.frames, scope.readableOrigins);
  // A withheld frame is named by the origin it shows now: that is the grant a caller would have to ask for.
  const currentOrigins = new Map(current.frames.map(frame => [frame.id, frame.origin]));

  if (!stillReadable.has(root.id) && root.parentId !== undefined) {
    return {
      childSessions: inventory.childSessions,
      lines: [],
      readableFrameIds: [],
      refs: [],
      text: '(no accessibility nodes)',
      truncated: false,
      withheldFrames: [currentOrigins.get(root.id) ?? root.origin],
    };
  }

  if (root.parentId === undefined && mainFrameOf(current.frames)?.origin !== root.origin) {
    throw new Error(
      'The tab’s page changed while it was being read, so no snapshot was returned. Try again once the page has loaded.'
    );
  }

  for (const { frame, tree } of treeReads) {
    if (tree === undefined || !stillReadable.has(frame.id)) {
      // A granted frame that cannot be read is withheld, exactly like an ungranted one: the agent must not infer content from its absence.
      unreadableFrameIds.add(frame.id);
      withheldByFrameId.set(frame.id, currentOrigins.get(frame.id) ?? frame.origin);
    } else {
      readableTrees.set(frame.id, tree);
    }
  }

  const rootWithheld = withholdUnanchoredSubtrees({
    childSessions: inventory.childSessions,
    descendantIds,
    frames,
    ownerAnchors,
    parents,
    readableTrees,
    rootId: root.id,
    unreadableFrameIds,
    withheldByFrameId,
  });

  if (rootWithheld) {
    return {
      childSessions: inventory.childSessions,
      lines: [],
      readableFrameIds: [],
      refs: [],
      text: '(no accessibility nodes)',
      truncated: false,
      withheldFrames: frames
        .filter(frame => withheldByFrameId.has(frame.id))
        .map(frame => withheldByFrameId.get(frame.id) ?? frame.origin),
    };
  }

  const scopedWithheld = frames
    .filter(frame => withheldByFrameId.has(frame.id))
    .map(frame => ({
      frameId: frame.id,
      origin: withheldByFrameId.get(frame.id) ?? frame.origin,
    }));
  const ownerFramesBySession = new Map<string, Map<number, string>>();

  for (const [frameId, anchor] of ownerAnchors) {
    const sessionKey = anchor.sessionId ?? '';
    const sessionOwners = ownerFramesBySession.get(sessionKey) ?? new Map<number, string>();

    sessionOwners.set(anchor.backendNodeId, frameId);
    ownerFramesBySession.set(sessionKey, sessionOwners);
  }

  const rootSessionKey = frameSessionIdOf(parents, inventory.childSessions, root.id) ?? '';
  const ownerFrameByBackendNodeId = ownerFramesBySession.get(rootSessionKey) ?? EMPTY_OWNERS;
  const ownerFramesByFrameId = new Map<string, ReadonlyMap<number, string>>();

  for (const frame of descendants) {
    const sessionKey = frameSessionIdOf(parents, inventory.childSessions, frame.id) ?? '';

    ownerFramesByFrameId.set(frame.id, ownerFramesBySession.get(sessionKey) ?? EMPTY_OWNERS);
  }

  const childSessionFrameIds = new Set(
    frames
      .filter(frame => frameSessionIdOf(parents, inventory.childSessions, frame.id) !== undefined)
      .map(frame => frame.id)
  );
  const snapshot = buildScopedSnapshot({
    childSessionFrameIds,
    depth: options.depth,
    maxLines: options.maxLines,
    ownerFrameByBackendNodeId,
    ownerFramesByFrameId,
    readableTrees,
    topNodes,
    withheld: withheldByFrameId,
  });
  const lines = [...snapshot.lines];
  const refs = [...snapshot.refs];
  // An out-of-process iframe's owner node need not appear in the tab's own AX tree. Its line still has to name the origin, so the agent learns the frame exists and can target it for `read:<origin>`.
  const unrendered = scopedWithheld.filter(
    frame => !snapshot.renderedWithheldFrameIds.has(frame.frameId)
  );

  for (const frame of unrendered) {
    const anchor = ownerAnchors.get(frame.frameId);
    // Only tab-session owner node ids resolve in the main document's ref registry.
    const mainOwner = anchor?.sessionId === undefined ? anchor?.backendNodeId : undefined;

    if (mainOwner !== undefined) {
      refs.push({ backendNodeId: mainOwner, ref: `e${String(mainOwner)}` });
    }

    lines.push(
      withheldFrameLine(
        frame.origin,
        0,
        mainOwner === undefined ? undefined : `e${String(mainOwner)}`
      )
    );
  }

  const body =
    lines.length === 0
      ? '(no accessibility nodes)'
      : lines.map(line => renderLine(line)).join('\n');
  const text = snapshot.truncated
    ? `${body}\n... (snapshot truncated at ${String(options.maxLines ?? MAX_BROWSER_TOOL_SNAPSHOT_LINES)} lines)`
    : body;

  return {
    childSessions: inventory.childSessions,
    lines,
    readableFrameIds: [
      root.id,
      ...readableTreeFrames
        .filter(frame => !unreadableFrameIds.has(frame.id))
        .map(frame => frame.id),
    ],
    refs,
    text,
    truncated: snapshot.truncated,
    withheldFrames: scopedWithheld.map(frame => frame.origin),
  };
};

/* ------------------------------------------------------------------ */
/* Screenshot masking                                                  */
/* ------------------------------------------------------------------ */

const boxModelSchema = z.object({
  model: z
    .object({
      border: z.array(z.number()).optional(),
      content: z.array(z.number()).optional(),
      height: z.number().optional(),
      width: z.number().optional(),
    })
    .optional(),
});

const layoutMetricsSchema = z.object({
  cssLayoutViewport: z
    .object({ clientHeight: z.number().optional(), clientWidth: z.number().optional() })
    .optional(),
  cssVisualViewport: z
    .object({ pageX: z.number().optional(), pageY: z.number().optional() })
    .optional(),
  layoutViewport: z
    .object({ clientHeight: z.number().optional(), clientWidth: z.number().optional() })
    .optional(),
});

const AXIS_ALIGNED_TOLERANCE = 1e-3;
const SCALE_TOLERANCE = 0.5;

interface ParsedBoxQuad {
  readonly axisAligned: boolean;
  readonly box: ScreenshotBox;
}

interface FrameContentBox {
  readonly box: ScreenshotBox;
  readonly transformed: boolean;
}

interface FrameViewport {
  readonly height: number;
  readonly width: number;
}

const viewportMatchesBox = (box: ScreenshotBox, viewport: FrameViewport): boolean =>
  Number.isFinite(viewport.width) &&
  Number.isFinite(viewport.height) &&
  viewport.width > 0 &&
  viewport.height > 0 &&
  Math.abs(box.width - viewport.width) <= SCALE_TOLERANCE &&
  Math.abs(box.height - viewport.height) <= SCALE_TOLERANCE;

/**
 * Parses an 8-number CDP `DOM.Quad` (`[x0, y0, x1, y1, x2, y2, x3, y3]`) into
 * its axis-aligned bounding box and whether its four corners remain an
 * unrotated, unskewed, unflipped rectangle. Malformed or non-finite quads
 * return `undefined` so callers fail closed.
 */
const parseBoxQuad = (quad: readonly number[] | undefined): ParsedBoxQuad | undefined => {
  if (quad === undefined || quad.length !== 8 || !quad.every(value => Number.isFinite(value))) {
    return undefined;
  }

  const [x0 = 0, y0 = 0, x1 = 0, y1 = 0, x2 = 0, y2 = 0, x3 = 0, y3 = 0] = quad;
  const minX = Math.min(x0, x1, x2, x3);
  const maxX = Math.max(x0, x1, x2, x3);
  const minY = Math.min(y0, y1, y2, y3);
  const maxY = Math.max(y0, y1, y2, y3);
  const width = maxX - minX;
  const height = maxY - minY;

  if (!Number.isFinite(width) || !Number.isFinite(height)) {
    return undefined;
  }

  const axisAligned =
    x1 >= x0 - AXIS_ALIGNED_TOLERANCE &&
    y3 >= y0 - AXIS_ALIGNED_TOLERANCE &&
    Math.abs(y1 - y0) <= AXIS_ALIGNED_TOLERANCE &&
    Math.abs(x2 - x1) <= AXIS_ALIGNED_TOLERANCE &&
    Math.abs(y3 - y2) <= AXIS_ALIGNED_TOLERANCE &&
    Math.abs(x3 - x0) <= AXIS_ALIGNED_TOLERANCE;

  return {
    axisAligned,
    box: { height, left: minX, top: minY, width },
  };
};

const modelIsUnscaled = (
  reference: ScreenshotBox,
  modelWidth: number | undefined,
  modelHeight: number | undefined
): boolean =>
  modelWidth !== undefined &&
  modelHeight !== undefined &&
  Number.isFinite(modelWidth) &&
  Number.isFinite(modelHeight) &&
  modelWidth >= 0 &&
  modelHeight >= 0 &&
  Math.abs(reference.width - modelWidth) <= SCALE_TOLERANCE &&
  Math.abs(reference.height - modelHeight) <= SCALE_TOLERANCE;

/**
 * One frame owner's content bounding box in the viewport coordinates of its
 * CDP session's local root frame, plus whether CSS transforms or scale distort
 * its coordinate space.
 */
const readFrameContentBox = async (
  session: Pick<BrowserToolPageSession, 'send'>,
  backendNodeId: number,
  sessionId?: string
): Promise<FrameContentBox | undefined> => {
  try {
    const parsed = boxModelSchema.safeParse(
      sessionId === undefined
        ? await session.send('DOM.getBoxModel', { backendNodeId })
        : await session.send('DOM.getBoxModel', { backendNodeId }, sessionId)
    );
    const model = parsed.success ? parsed.data.model : undefined;
    const content = model === undefined ? undefined : parseBoxQuad(model.content);

    if (model === undefined || content === undefined) {
      return undefined;
    }

    const border = model.border === undefined ? undefined : parseBoxQuad(model.border);
    const borderValid = model.border === undefined || (border !== undefined && border.axisAligned);
    const scaleReference = border === undefined ? content.box : border.box;
    const transformed =
      !content.axisAligned ||
      !borderValid ||
      !modelIsUnscaled(scaleReference, model.width, model.height);

    return { box: content.box, transformed };
  } catch {
    return undefined;
  }
};

const intersectBox = (outer: ScreenshotBox, inner: ScreenshotBox): ScreenshotBox => {
  const left = Math.max(outer.left, inner.left);
  const top = Math.max(outer.top, inner.top);
  const right = Math.min(outer.left + outer.width, inner.left + inner.width);
  const bottom = Math.min(outer.top + outer.height, inner.top + inner.height);

  return { height: Math.max(0, bottom - top), left, top, width: Math.max(0, right - left) };
};

interface ResolvedFrameGeometry {
  readonly clippedBox: ScreenshotBox | undefined;
  readonly origin: { readonly x: number; readonly y: number };
  readonly transformed: boolean;
}

const ownerBoxKey = (sessionId: string | undefined, backendNodeId: number): string =>
  `${sessionId ?? ''}:${String(backendNodeId)}`;

const readFrameContentBoxes = async (
  session: Pick<BrowserToolPageSession, 'send'>,
  anchors: readonly FrameOwnerAnchor[]
): Promise<ReadonlyMap<string, FrameContentBox>> => {
  if (anchors.length === 0) {
    return new Map();
  }

  const unique = new Map<string, FrameOwnerAnchor>();

  for (const anchor of anchors) {
    const key = ownerBoxKey(anchor.sessionId, anchor.backendNodeId);

    if (!unique.has(key)) {
      unique.set(key, anchor);
    }
  }

  const entries = await Promise.all(
    Array.from(
      unique,
      async ([key, anchor]) =>
        [key, await readFrameContentBox(session, anchor.backendNodeId, anchor.sessionId)] as const
    )
  );
  const boxes = new Map<string, FrameContentBox>();

  for (const [key, box] of entries) {
    if (box !== undefined) {
      boxes.set(key, box);
    }
  }

  return boxes;
};

const readSessionRootViewport = async (
  session: Pick<BrowserToolPageSession, 'send'>,
  sessionId: string
): Promise<FrameViewport | undefined> => {
  try {
    const parsed = layoutMetricsSchema.safeParse(
      await session.send('Page.getLayoutMetrics', undefined, sessionId)
    );
    const css = parsed.success ? parsed.data.cssLayoutViewport : undefined;

    if (
      css?.clientWidth === undefined ||
      css.clientHeight === undefined ||
      !Number.isFinite(css.clientWidth) ||
      !Number.isFinite(css.clientHeight) ||
      css.clientWidth <= 0 ||
      css.clientHeight <= 0
    ) {
      return undefined;
    }

    return { height: css.clientHeight, width: css.clientWidth };
  } catch {
    return undefined;
  }
};

interface SessionRootViewports {
  readonly unverifiedSessionRoots: ReadonlySet<string>;
  readonly viewportByFrame: ReadonlyMap<string, FrameViewport>;
}

/**
 * Reads the unzoomed CSS layout viewport of each OOPIF ancestor that hosts a
 * nested frame in `anchors`, so CSS `zoom` on that OOPIF's owner or ancestor is
 * caught before translating child-session coordinates into root viewport space.
 */
const readSessionRootViewports = async (input: {
  readonly anchors: readonly FrameOwnerAnchor[];
  readonly knownViewports?: ReadonlyMap<string, FrameViewport> | undefined;
  readonly session: Pick<BrowserToolPageSession, 'send'>;
}): Promise<SessionRootViewports> => {
  const viewportByFrame = new Map<string, FrameViewport>(input.knownViewports);
  const unverifiedSessionRoots = new Set<string>();
  const needed = new Map<string, string>();

  for (const anchor of input.anchors) {
    if (
      anchor.sessionRoot !== undefined &&
      anchor.sessionId !== undefined &&
      !viewportByFrame.has(anchor.sessionRoot) &&
      !needed.has(anchor.sessionRoot)
    ) {
      needed.set(anchor.sessionRoot, anchor.sessionId);
    }
  }

  if (needed.size === 0) {
    return { unverifiedSessionRoots, viewportByFrame };
  }

  const entries = await Promise.all(
    Array.from(
      needed,
      async ([frameId, sessionId]) =>
        [frameId, await readSessionRootViewport(input.session, sessionId)] as const
    )
  );

  for (const [frameId, viewport] of entries) {
    if (viewport === undefined) {
      unverifiedSessionRoots.add(frameId);
    } else {
      viewportByFrame.set(frameId, viewport);
    }
  }

  return { unverifiedSessionRoots, viewportByFrame };
};

/**
 * Normalizes every frame in `chain` into root-viewport CSS pixels and clips
 * along the ancestor chain. On the main CDP session `DOM.getBoxModel` already
 * returns root-viewport coordinates; on an OOPIF child session it returns
 * coordinates relative to that OOPIF's local root, so each session boundary
 * translates once by its local root's origin (or masks the transformed OOPIF
 * whole when its coordinate space is distorted).
 */
const resolveFrameChainGeometry = (input: {
  readonly boxByOwner: ReadonlyMap<string, FrameContentBox>;
  readonly chain: readonly string[];
  readonly owners: ReadonlyMap<string, FrameOwnerAnchor>;
  readonly unverifiedSessionRoots?: ReadonlySet<string> | undefined;
  readonly viewportByFrame?: ReadonlyMap<string, FrameViewport> | undefined;
}): ResolvedFrameGeometry | undefined => {
  if (input.chain.length === 0) {
    return {
      clippedBox: undefined,
      origin: { x: 0, y: 0 },
      transformed: false,
    };
  }

  let clipped: ScreenshotBox | undefined = undefined;
  let origin = { x: 0, y: 0 };
  let transformed = false;
  const rootOriginByFrame = new Map<string, { readonly x: number; readonly y: number }>();
  const transformedFrames = new Set<string>();

  for (const frameId of input.chain.toReversed()) {
    const anchor = input.owners.get(frameId);

    if (anchor === undefined) {
      return undefined;
    }

    if (anchor.sessionRoot !== undefined && transformedFrames.has(anchor.sessionRoot)) {
      // A transformed OOPIF distorts every descendant's local coordinates; mask its clipped AABB whole.
      return {
        clippedBox: clipped,
        origin,
        transformed: true,
      };
    }

    const measured = input.boxByOwner.get(ownerBoxKey(anchor.sessionId, anchor.backendNodeId));

    if (measured === undefined) {
      return undefined;
    }

    let rootBox = measured.box;

    if (anchor.sessionRoot !== undefined) {
      const sessionOrigin = rootOriginByFrame.get(anchor.sessionRoot);

      if (sessionOrigin === undefined) {
        return undefined;
      }

      rootBox = {
        height: measured.box.height,
        left: measured.box.left + sessionOrigin.x,
        top: measured.box.top + sessionOrigin.y,
        width: measured.box.width,
      };
    }

    const frameOrigin = { x: rootBox.left, y: rootBox.top };
    const viewport = input.viewportByFrame?.get(frameId);
    const viewportScaled = viewport !== undefined && !viewportMatchesBox(rootBox, viewport);
    const unverifiedRoot = input.unverifiedSessionRoots?.has(frameId) === true;

    rootOriginByFrame.set(frameId, frameOrigin);
    origin = frameOrigin;
    transformed ||= measured.transformed || viewportScaled || unverifiedRoot;

    if (transformed) {
      transformedFrames.add(frameId);
    }

    clipped = clipped === undefined ? rootBox : intersectBox(clipped, rootBox);
  }

  return {
    clippedBox: clipped,
    origin,
    transformed,
  };
};

const appendOffsetBox = (
  boxes: ScreenshotBox[],
  box: ScreenshotBox | undefined,
  offset: { readonly x: number; readonly y: number }
): void => {
  if (box === undefined || box.width <= 0 || box.height <= 0) {
    return;
  }

  boxes.push({
    height: box.height,
    left: box.left + offset.x,
    top: box.top + offset.y,
    width: box.width,
  });
};

/**
 * The frames whose boxes clip one frame's region, innermost first. `undefined`
 * when an ancestor is missing from the frame list: its box is then unknown,
 * and blacking out the wrong region would leave the frame visible, so the
 * capture fails instead.
 */
const frameChain = (
  parents: ReadonlyMap<string, string | undefined>,
  frameId: string
): readonly string[] | undefined => {
  const chain: string[] = [];
  const visited = new Set<string>();
  let current: string | undefined = frameId;

  while (current !== undefined) {
    if (visited.has(current)) {
      return undefined;
    }

    visited.add(current);

    const parent = parents.get(current);

    if (parent === undefined) {
      // The main frame ends the chain; a frame the list never saw cannot be measured.
      return parents.has(current) ? chain : undefined;
    }

    chain.push(current);
    current = parent;
  }

  return undefined;
};

/**
 * The boxes to black out, in the coordinate space the screenshot was captured
 * in. A nested frame's box is clipped by each ancestor frame's box, and
 * `offset` translates document coordinates onto a viewport screenshot.
 */
// eslint-disable-next-line max-params -- the frame tree, the withheld set and the offset are separate boundary inputs
export const readWithheldFrameBoxes = async (
  session: Pick<BrowserToolPageSession, 'send'>,
  frames: readonly BrowserAgentFrame[],
  withheld: readonly WithheldFrame[],
  options: {
    /** Flattened child session per out-of-process iframe, so nested owners inside an OOPIF are read in their own session. */
    readonly childSessions?: ReadonlyMap<string, string>;
    readonly offset?: { readonly x: number; readonly y: number };
    /** Owners the caller already read for this frame list, so a box reader does not query them again. */
    readonly owners?: ReadonlyMap<string, number> | undefined;
  } = {}
): Promise<{ readonly boxes: readonly ScreenshotBox[] } | { readonly error: string }> => {
  if (withheld.length === 0) {
    return { boxes: [] };
  }

  const offset = options.offset ?? { x: 0, y: 0 };
  const parents = frameParentMap(frames);
  const chains: { readonly chain: readonly string[]; readonly frame: WithheldFrame }[] = [];
  const neededFrameIds = new Set<string>();

  for (const frame of withheld) {
    const chain = frameChain(parents, frame.frameId);

    if (chain === undefined) {
      return {
        error: `The region of the ${frame.origin} frame could not be measured, so no screenshot was returned.`,
      };
    }

    chains.push({ chain, frame });

    for (const frameId of chain) {
      neededFrameIds.add(frameId);
    }
  }

  const owners = await readFrameOwnerAnchors({
    childSessions: options.childSessions,
    frameIds: neededFrameIds,
    parents,
    preloadedOwners: options.owners,
    session,
  });
  const ownerAnchors: FrameOwnerAnchor[] = [];

  for (const { chain, frame } of chains) {
    for (const frameId of chain) {
      const anchor = owners.get(frameId);

      if (anchor === undefined) {
        return {
          error: `The region of the ${frame.origin} frame could not be measured, so no screenshot was returned.`,
        };
      }

      ownerAnchors.push(anchor);
    }
  }

  const [boxByOwner, sessionViewports] = await Promise.all([
    readFrameContentBoxes(session, ownerAnchors),
    readSessionRootViewports({ anchors: ownerAnchors, session }),
  ]);
  const boxes: ScreenshotBox[] = [];

  for (const { chain, frame } of chains) {
    const geometry = resolveFrameChainGeometry({
      boxByOwner,
      chain,
      owners,
      unverifiedSessionRoots: sessionViewports.unverifiedSessionRoots,
      viewportByFrame: sessionViewports.viewportByFrame,
    });

    if (geometry === undefined) {
      return {
        error: `The region of the ${frame.origin} frame could not be measured, so no screenshot was returned.`,
      };
    }

    // A zero-area frame covers no pixels; nothing to mask.
    appendOffsetBox(boxes, geometry.clippedBox, offset);
  }

  return { boxes };
};

/**
 * The image's scale relative to CSS pixels. The screenshot is requested with
 * `scale: 1`, so a scaled image means the device pixel ratio the browser
 * applied; the layout viewport gives the CSS width to divide by.
 */
export const screenshotScale = (input: {
  readonly imageWidth: number | undefined;
  readonly layoutWidth: number | undefined;
}): number => {
  const { imageWidth, layoutWidth } = input;

  if (imageWidth === undefined || layoutWidth === undefined || layoutWidth <= 0) {
    return 1;
  }

  const scale = imageWidth / layoutWidth;

  return Number.isFinite(scale) && scale > 0 ? scale : 1;
};

/* ------------------------------------------------------------------ */
/* Console and network filtering                                       */
/* ------------------------------------------------------------------ */

/**
 * Keeps only console messages produced by an active readable frame. A
 * `Runtime.consoleAPICalled` entry is attributed to the frame of its execution
 * context (`frameId`); a `Log.entryAdded` entry carries its source URL. Entries
 * from withheld, detached, unknown, or unattributed producers fail closed.
 */
export const filterAgentConsoleMessages = (
  messages: readonly BrowserConsoleMessage[],
  allowedFrames: readonly BrowserAgentFrame[]
): readonly BrowserConsoleMessage[] => {
  if (allowedFrames.length === 0) {
    return [];
  }

  const allowedIds = new Set(allowedFrames.map(frame => frame.id));
  const allowedOrigins = new Set(allowedFrames.map(frame => frame.origin));

  return messages.filter(message => {
    if (message.frameUnknown === true) {
      return false;
    }

    if (message.frameId !== undefined) {
      return allowedIds.has(message.frameId);
    }

    const origin = toBrowserOrigin(message.url);

    return origin !== undefined && allowedOrigins.has(origin);
  });
};

/** Keeps only network requests whose recorded `frameId` belongs to an active readable frame. */
export const filterAgentNetworkRequests = <Request extends Pick<BrowserNetworkRequest, 'frameId'>>(
  requests: readonly Request[],
  allowedFrames: readonly BrowserAgentFrame[]
): readonly Request[] => {
  if (allowedFrames.length === 0) {
    return [];
  }

  const allowedIds = new Set(allowedFrames.map(frame => frame.id));

  return requests.filter(
    request => request.frameId !== undefined && allowedIds.has(request.frameId)
  );
};

/** Tells the agent why a snapshot is missing its text, so it does not take the page for an empty one. */
export const UNCHECKED_TEXT_NOTE =
  '... (text left out: the page is too large to check for text it hides from the user)';

export interface AgentSnapshotView extends AgentSnapshotCapture {
  /** True when the caller may not read at least one frame, so the bridge can say so. */
  readonly hasWithheldFrames: boolean;
  /** `UNCHECKED_TEXT_NOTE` when `lines` miss text that could not be checked. */
  readonly uncheckedTextNote?: string;
}

/**
 * Selects the snapshot lines whose names can affect a caller's output. Hidden
 * text is still removed from every line by name, but only the names of
 * matching lines, their ancestor path, the following context lines and the
 * last line of a truncated capture need to be probed.
 */
export interface AgentHiddenTextScope {
  /** Whether a line (as the caller sees it) can be one of the caller's matches. */
  readonly matches: (line: AgentSnapshotLine) => boolean;
  /** How many lines after each match the caller renders. */
  readonly followingLines: number;
}

/**
 * Geometric lookahead and ancestor windows normally converge in O(log lines)
 * rounds; a page crafted to defeat them still pays one full-name probe instead
 * of running a round per hidden line.
 */
const MAX_HIDDEN_TEXT_PROBE_ROUNDS = 16;

/**
 * The following-context window for the next probe round: doubles while the
 * current window can lose a hidden line, and returns to the base context size
 * as soon as the window is clean, so an expanded window never stays wide.
 */
export const nextFollowingLookahead = (input: {
  readonly current: number;
  readonly hiddenInWindow: boolean;
  readonly followingLines: number;
  readonly lineCount: number;
}): number =>
  input.hiddenInWindow ? Math.min(input.lineCount, input.current * 2) : input.followingLines;

/**
 * Adds every line that precedes a match of greater depth within `lookback`
 * lines. Scans each line once with a sliding maximum over the matches ahead of
 * it instead of rescanning the window for every match.
 */
const addAncestorLookback = (input: {
  readonly lines: readonly AgentSnapshotLine[];
  readonly matches: readonly boolean[];
  readonly lookback: number;
  readonly add: (index: number) => void;
}): void => {
  if (input.lookback <= 0) {
    return;
  }

  // Indices of matches in the current window, with strictly decreasing depth.
  const deque: number[] = [];
  let head = 0;
  let nextToAdd = 1;

  for (let index = 0; index < input.lines.length; index++) {
    const windowEnd = Math.min(input.lines.length - 1, index + input.lookback);

    while (nextToAdd <= windowEnd) {
      const candidate = input.lines[nextToAdd];

      if (candidate !== undefined && input.matches[nextToAdd] === true) {
        while (deque.length > head) {
          const tailIndex = deque.at(-1);
          const tail = tailIndex === undefined ? undefined : input.lines[tailIndex];

          if (tail !== undefined && tail.depth <= candidate.depth) {
            deque.pop();
          } else {
            break;
          }
        }

        deque.push(nextToAdd);
      }

      nextToAdd++;
    }

    for (;;) {
      const front = deque[head];

      if (front === undefined || front > index) {
        break;
      }

      head++;
    }

    const best = deque[head];
    const bestDepth = best === undefined ? undefined : input.lines[best]?.depth;
    const line = input.lines[index];

    if (line !== undefined && bestDepth !== undefined && line.depth < bestDepth) {
      input.add(index);
    }
  }
};

export interface ScopedProbeSelection {
  /** Selected ancestor-path lines plus the bounded preceding window that can replace a hidden ancestor. */
  readonly ancestorIndices: ReadonlySet<number>;
  /** Selected lines after matches whose removal would pull further lines into the context window. */
  readonly followingIndices: ReadonlySet<number>;
  readonly indices: readonly number[];
  /** The line whose name a truncated capture reports as where the caller stopped. */
  readonly trailingIndex: number | undefined;
}

export const scopedProbeIndices = (
  lines: readonly AgentSnapshotLine[],
  scope: AgentHiddenTextScope,
  options: {
    readonly ancestorLookback: number;
    readonly followingLookahead: number;
    readonly trailingLookahead: number;
    readonly truncated: boolean;
  }
): ScopedProbeSelection => {
  const indices = new Set<number>();
  const ancestorIndices = new Set<number>();
  const followingIndices = new Set<number>();
  const ancestors: { readonly depth: number; readonly index: number; marked: boolean }[] = [];
  const followingLookahead = Math.max(scope.followingLines, options.followingLookahead);
  const matches: boolean[] = [];
  let coveredFollowingEnd = -1;

  for (const [index, line] of lines.entries()) {
    let parent = ancestors.at(-1);

    while (parent !== undefined && parent.depth >= line.depth) {
      ancestors.pop();
      parent = ancestors.at(-1);
    }

    const matched = scope.matches(line);

    matches.push(matched);

    if (matched) {
      indices.add(index);

      // Marked ancestors form a prefix of the stack, so each ancestor is added once.
      for (let cursor = ancestors.length - 1; cursor >= 0; cursor--) {
        const ancestor = ancestors[cursor];

        if (ancestor === undefined || ancestor.marked) {
          break;
        }

        ancestor.marked = true;
        indices.add(ancestor.index);
        ancestorIndices.add(ancestor.index);
      }

      const lastFollowing = Math.min(index + followingLookahead, lines.length - 1);
      const followingStart = Math.max(index + 1, coveredFollowingEnd + 1);

      for (let cursor = followingStart; cursor <= lastFollowing; cursor++) {
        indices.add(cursor);
        followingIndices.add(cursor);
      }

      coveredFollowingEnd = Math.max(coveredFollowingEnd, lastFollowing);
    }

    ancestors.push({ depth: line.depth, index, marked: matched });
  }

  addAncestorLookback({
    add: cursor => {
      indices.add(cursor);
      ancestorIndices.add(cursor);
    },
    lines,
    lookback: options.ancestorLookback,
    matches,
  });

  let trailingIndex: number | undefined = undefined;

  if (options.truncated && lines.length > 0) {
    trailingIndex = lines.length - 1;
    const firstTrailing = Math.max(0, lines.length - Math.max(1, options.trailingLookahead));

    for (let cursor = firstTrailing; cursor < lines.length; cursor++) {
      indices.add(cursor);
    }
  }

  return {
    ancestorIndices,
    followingIndices,
    indices: [...indices].toSorted((left, right) => left - right),
    trailingIndex,
  };
};

/**
 * The snapshot an agent caller sees: frame-scoped, with the page's hidden text
 * dropped and every password/one-time-code/payment value masked. Registering
 * the refs here keeps a ref from a readable frame resolvable by the next call.
 */
export const captureAgentSnapshotView = async (
  session: Pick<BrowserToolPageSession, 'probeWorlds' | 'send' | 'registerRefs'>,
  scope: AgentReadScope,
  options: {
    readonly depth?: number | undefined;
    /** See `ScopedSnapshotInput.maxLines`. */
    readonly maxLines?: number | undefined;
    readonly mergeRefs?: boolean;
    /** The frame a targeted snapshot starts from; defaults to the tab's main frame. */
    readonly rootFrameId?: string | undefined;
    /** The call's shared frame inventory reader; falls back to reading the tab's frames once. */
    readonly readFrames?: (() => Promise<AgentFrameInventory>) | undefined;
    /** Restricts hidden-text probing to the names that can affect the caller's output. */
    readonly hiddenTextScope?: AgentHiddenTextScope | undefined;
  } = {}
): Promise<AgentSnapshotView> => {
  let inventoryPromise: Promise<AgentFrameInventory> | undefined = undefined;
  const readFrames = (): Promise<AgentFrameInventory> => {
    inventoryPromise ??=
      options.readFrames === undefined ? readAgentFrames(session) : options.readFrames();

    return inventoryPromise;
  };
  const capture = await captureAgentAriaSnapshot(session, scope, {
    depth: options.depth,
    maxLines: options.maxLines,
    ...(options.rootFrameId === undefined ? {} : { rootFrameId: options.rootFrameId }),
    readFrames,
  });
  const inventory = await readFrames();
  const parents = frameParentMap(inventory.frames);
  const hiddenText = new Set<string>();
  const sensitiveValues = new Set<string>();
  let unchecked = false;
  const probeFrames = async (candidates: readonly string[]): Promise<void> => {
    const frameProbes = await Promise.all(
      capture.readableFrameIds.map(frameId => {
        const sessionId = frameSessionIdOf(parents, capture.childSessions, frameId);

        return readFrameAgentProbes(session, frameId, candidates, sessionId);
      })
    );

    for (const probe of frameProbes) {
      for (const text of probe.hiddenText) {
        hiddenText.add(text);
      }

      for (const value of probe.sensitiveValues) {
        sensitiveValues.add(value);
      }

      if (probe.hiddenTextUnchecked === true) {
        unchecked = true;
      }
    }
  };

  if (options.hiddenTextScope === undefined) {
    // The hidden-text filter only ever asks about the names these lines print, so the probe checks those and no other text.
    const candidates = [
      ...new Set(capture.lines.map(line => line.name.trim()).filter(name => name !== '')),
    ];

    await probeFrames(candidates);
  } else {
    const { hiddenTextScope } = options;
    const probedNames = new Set<string>();
    let followingLookahead = hiddenTextScope.followingLines;
    let trailingLookahead = 1;
    let ancestorLookback = 0;
    let firstRound = true;
    let probeAllRemaining = false;
    let rounds = 0;

    for (;;) {
      const mask = createSensitiveValueMasker([...sensitiveValues]);
      const processed = capture.lines.flatMap(original => {
        const kept = applyAgentSnapshotLine(original, { hiddenText, sensitiveValues });

        return kept === undefined
          ? []
          : [{ line: { ...kept, name: maskSnapshotLineName(kept, mask) }, original }];
      });
      const visibleLines = processed.map(entry => entry.line);
      const selection = scopedProbeIndices(visibleLines, hiddenTextScope, {
        ancestorLookback,
        followingLookahead,
        trailingLookahead,
        truncated: capture.truncated,
      });
      const newCandidates: string[] = [];
      const addCandidate = (rawName: string): void => {
        const name = rawName.trim();

        if (name !== '' && !probedNames.has(name)) {
          probedNames.add(name);
          newCandidates.push(name);
        }
      };

      for (const index of selection.indices) {
        addCandidate(processed[index]?.original.name ?? '');
      }

      if (probeAllRemaining) {
        for (const original of capture.lines) {
          addCandidate(original.name);
        }
      }

      if (!firstRound && newCandidates.length === 0) {
        break;
      }

      firstRound = false;
      // eslint-disable-next-line no-await-in-loop -- each probe round uses the previous round's hidden names to choose the next candidates.
      await probeFrames(newCandidates);
      rounds += 1;

      const hiddenAt = (index: number): boolean => {
        const name = processed[index]?.original.name.trim() ?? '';

        return name !== '' && hiddenText.has(name);
      };
      const hiddenInFollowing = [...selection.followingIndices].some(index => hiddenAt(index));

      followingLookahead = nextFollowingLookahead({
        current: followingLookahead,
        followingLines: hiddenTextScope.followingLines,
        hiddenInWindow: hiddenInFollowing,
        lineCount: capture.lines.length,
      });

      const hiddenInAncestors = [...selection.ancestorIndices].some(index => hiddenAt(index));
      ancestorLookback = hiddenInAncestors
        ? Math.min(capture.lines.length, Math.max(1, ancestorLookback * 2))
        : 0;

      if (selection.trailingIndex !== undefined && hiddenAt(selection.trailingIndex)) {
        trailingLookahead = Math.min(visibleLines.length, trailingLookahead * 2);
      }

      if (rounds >= MAX_HIDDEN_TEXT_PROBE_ROUNDS) {
        probeAllRemaining = true;
      }
    }
  }

  const lines: AgentSnapshotLine[] = [];
  const mask = createSensitiveValueMasker([...sensitiveValues]);

  for (const line of capture.lines) {
    const kept = applyAgentSnapshotLine(line, { hiddenText, sensitiveValues });

    if (kept !== undefined) {
      lines.push({ ...kept, name: maskSnapshotLineName(kept, mask) });
    }
  }

  session.registerRefs(capture.refs, { merge: options.mergeRefs === true });

  const body =
    lines.length === 0
      ? '(no accessibility nodes)'
      : lines.map(line => renderLine(line)).join('\n');
  const checked = unchecked ? `${body}\n${UNCHECKED_TEXT_NOTE}` : body;
  const text = capture.truncated
    ? `${checked}\n... (snapshot truncated at ${String(options.maxLines ?? MAX_BROWSER_TOOL_SNAPSHOT_LINES)} lines)`
    : checked;

  return {
    ...(capture.childSessions === undefined ? {} : { childSessions: capture.childSessions }),
    hasWithheldFrames: capture.withheldFrames.length > 0,
    lines,
    readableFrameIds: capture.readableFrameIds,
    refs: capture.refs,
    text: mask(text),
    truncated: capture.truncated,
    ...(unchecked ? { uncheckedTextNote: UNCHECKED_TEXT_NOTE } : {}),
    withheldFrames: capture.withheldFrames,
  };
};

export interface AgentScreenshotGeometry {
  /** Device pixels per CSS pixel, used to scale frame boxes onto the image. */
  readonly scale: number;
  /**
   * The page's scroll position: `DOM.getBoxModel` quads are viewport-relative,
   * while a `Page.captureScreenshot` clip is document-relative, so this is the
   * translation between the two.
   */
  readonly scroll: { readonly x: number; readonly y: number };
  /** The viewport in CSS pixels: the clip a CSS-pixel capture cuts, and never a device-pixel one. */
  readonly viewport: { readonly height: number; readonly width: number } | undefined;
}

/**
 * The screenshot's pixel geometry: the device scale factor (the layout
 * viewport is in device pixels, the CSS one in CSS pixels) and the page's
 * scroll position.
 */
export const readAgentScreenshotGeometry = async (
  session: Pick<BrowserToolPageSession, 'send'>
): Promise<AgentScreenshotGeometry> => {
  const parsed = layoutMetricsSchema.safeParse(await session.send('Page.getLayoutMetrics'));
  const layoutWidth = parsed.success ? parsed.data.layoutViewport?.clientWidth : undefined;
  const cssWidth = parsed.success ? parsed.data.cssLayoutViewport?.clientWidth : undefined;
  const cssHeight = parsed.success ? parsed.data.cssLayoutViewport?.clientHeight : undefined;
  const visual = parsed.success ? parsed.data.cssVisualViewport : undefined;
  const scale =
    layoutWidth !== undefined && cssWidth !== undefined && cssWidth > 0 && layoutWidth > 0
      ? layoutWidth / cssWidth
      : 1;

  return {
    scale,
    scroll: { x: visual?.pageX ?? 0, y: visual?.pageY ?? 0 },
    viewport:
      cssWidth === undefined || cssHeight === undefined || cssWidth <= 0 || cssHeight <= 0
        ? undefined
        : { height: cssHeight, width: cssWidth },
  };
};

const appendSensitiveFieldBoxes = (
  boxes: ScreenshotBox[],
  input: {
    readonly geometry: ResolvedFrameGeometry;
    readonly offset: { readonly x: number; readonly y: number };
    readonly probe: FrameSensitiveBoxes;
  }
): void => {
  if (input.geometry.transformed) {
    // A CSS-transformed owner frame distorts its subtree's local coordinates; mask its full clipped AABB instead.
    appendOffsetBox(boxes, input.geometry.clippedBox, input.offset);

    return;
  }

  for (const box of input.probe.boxes) {
    const fieldBox: ScreenshotBox = {
      height: box.height,
      left: input.geometry.origin.x + box.x,
      top: input.geometry.origin.y + box.y,
      width: box.width,
    };
    const visible =
      input.geometry.clippedBox === undefined
        ? fieldBox
        : intersectBox(input.geometry.clippedBox, fieldBox);

    appendOffsetBox(boxes, visible, input.offset);
  }
};

/**
 * The screenshot-mask boxes of the readable frames' password/payment fields,
 * normalized into root-viewport coordinates and clipped along each frame's
 * ancestor chain. A transformed owner frame whose document holds a sensitive
 * field masks its full clipped bounding box; a frame whose geometry cannot be
 * measured fails the capture rather than guessing.
 */
// eslint-disable-next-line max-params -- the frame tree, the read grants and the offset are separate boundary inputs
export const readSensitiveFieldBoxes = async (
  session: Pick<BrowserToolPageSession, 'probeWorlds' | 'send'>,
  frames: readonly BrowserAgentFrame[],
  readableOrigins: readonly string[],
  options: {
    readonly offset?: { readonly x: number; readonly y: number };
    /** Flattened child session per out-of-process iframe, so its own document is probed. */
    readonly childSessions?: ReadonlyMap<string, string>;
    /** Owners the caller already read for this frame list, so a box reader does not query them again. */
    readonly owners?: ReadonlyMap<string, number> | undefined;
  } = {}
): Promise<{ readonly boxes: readonly ScreenshotBox[] } | { readonly error: string }> => {
  const readable = frames.filter(frame =>
    readableOrigins.some(pattern => originPatternMatches(pattern, frame.origin))
  );

  if (readable.length === 0) {
    return { boxes: [] };
  }

  const offset = options.offset ?? { x: 0, y: 0 };
  const parents = frameParentMap(frames);
  const probes = await Promise.all(
    readable.map(frame =>
      readFrameSensitiveBoxes(
        session,
        frame.id,
        frameSessionIdOf(parents, options.childSessions, frame.id)
      )
    )
  );

  const chains: {
    readonly chain: readonly string[];
    readonly frame: BrowserAgentFrame;
    readonly probe: FrameSensitiveBoxes;
  }[] = [];
  const neededFrameIds = new Set<string>();
  const knownViewports = new Map<string, FrameViewport>();

  for (const [index, frame] of readable.entries()) {
    const chain = frameChain(parents, frame.id);

    if (chain === undefined) {
      return {
        error: `The region of a ${frame.origin} form field could not be measured, so no screenshot was returned.`,
      };
    }

    const probe = probes[index] ?? { boxes: [], scrollX: 0, scrollY: 0 };

    if (probe.viewport !== undefined) {
      knownViewports.set(frame.id, probe.viewport);
    }

    if (probe.boxes.length > 0) {
      chains.push({ chain, frame, probe });

      for (const frameId of chain) {
        neededFrameIds.add(frameId);
      }
    }
  }

  if (chains.length === 0) {
    return { boxes: [] };
  }

  const owners = await readFrameOwnerAnchors({
    childSessions: options.childSessions,
    frameIds: neededFrameIds,
    parents,
    preloadedOwners: options.owners,
    session,
  });
  const ownerAnchors: FrameOwnerAnchor[] = [];

  for (const { chain, frame } of chains) {
    for (const frameId of chain) {
      const anchor = owners.get(frameId);

      if (anchor === undefined) {
        return {
          error: `The region of a ${frame.origin} form field could not be measured, so no screenshot was returned.`,
        };
      }

      ownerAnchors.push(anchor);
    }
  }

  const [boxByOwner, sessionViewports] = await Promise.all([
    readFrameContentBoxes(session, ownerAnchors),
    readSessionRootViewports({ anchors: ownerAnchors, knownViewports, session }),
  ]);
  const boxes: ScreenshotBox[] = [];

  for (const { chain, frame, probe } of chains) {
    const geometry = resolveFrameChainGeometry({
      boxByOwner,
      chain,
      owners,
      unverifiedSessionRoots: sessionViewports.unverifiedSessionRoots,
      viewportByFrame: sessionViewports.viewportByFrame,
    });

    if (geometry === undefined) {
      return {
        error: `The region of a ${frame.origin} form field could not be measured, so no screenshot was returned.`,
      };
    }

    appendSensitiveFieldBoxes(boxes, { geometry, offset, probe });
  }

  return { boxes };
};
