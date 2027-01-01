/* eslint-disable max-lines -- the frame splice keeps concurrency, budget and origin checks in one place */

import { originPatternMatches } from './browser-agent-checks';
import type { IsolatedFrameTree } from './browser-agent-isolated-probe';
import { MAX_BROWSER_TOOL_SNAPSHOT_LINES } from './browser-tool-snapshot';
import type { BrowserAriaSnapshotLine } from './browser-tool-snapshot';

/**
 * Frame scoping for the scripting backend's snapshot (Firefox, SPEC "Frame
 * scoping"): the page-side walker prints each `<iframe>`/`<frame>` as one line
 * and notes it; this module asks the content-script probe which frame each
 * element hosts, splices in the documents of the frames the agent may read, and
 * marks every other frame line `[origin withheld: <origin>]` as the debugger
 * path does. A frame the agent may not read is never asked for its content.
 * A spliced frame's refs carry its frame id, so an action on one runs in that
 * frame's document and the act gate checks that frame's origin.
 */

/** One frame line the page-side walker printed: its line index, depth, document-order owner index and ref. */
export interface ScriptingFramePlaceholder {
  readonly depth: number;
  readonly line: number;
  readonly owner: number;
  readonly ref?: string | undefined;
}

/** One element ref a document's walker printed, and the selector that finds it in that document. */
export interface ScriptingRef {
  readonly ref: string;
  readonly selector: string;
}

/** A ref inside a spliced child frame: its selector only matches in that frame's document. */
export interface ScriptingFrameRef extends ScriptingRef {
  readonly frameId: number;
}

/** One document's snapshot lines and refs, with the frame lines among them. */
export interface ScriptingSnapshotPart {
  readonly frames: readonly ScriptingFramePlaceholder[];
  readonly lines: readonly BrowserAriaSnapshotLine[];
  /** The executed document's normalized origin; a child frame's read carries it for the post-read check. */
  readonly origin?: string | undefined;
  readonly refs: readonly ScriptingRef[];
  /** True when the document's own walker stopped at the line cap before returning its lines. */
  readonly truncated?: boolean | undefined;
}

export interface ScriptingFrameScope {
  /**
   * Allocates the next ref for an accepted child frame. When provided, child
   * reads start from local ref 0 and the splice renumbers them in document
   * order during assembly, so concurrent reads never collide on refs.
   */
  readonly allocateRef?: (() => string) | undefined;
  /** The tab's frames and the frame each frame element hosts; the call's own read when it has one. */
  readonly frameTree: () => Promise<IsolatedFrameTree | undefined>;
  /** Origins the caller holds `read` for; the root frame was granted before the snapshot ran. */
  readonly readableOrigins: readonly string[];
  /** One readable frame's own snapshot with refs, at most `maxDepth` levels deep, within `timeoutMs`. */
  readonly readFrame: (
    frameId: number,
    maxDepth: number | undefined,
    timeoutMs: number
  ) => Promise<ScriptingSnapshotPart | undefined>;
  /** The frame the root document belongs to: the tab's own, or the child frame a targeted snapshot starts in. */
  readonly rootFrameId: number;
}

export interface ScriptingSplice {
  readonly lines: readonly BrowserAriaSnapshotLine[];
  /**
   * The refs of the frame lines a readable frame's document replaces. Acting on
   * one would only reach the owner element, so they are dropped as the debugger
   * path does: only a withheld frame's line keeps its ref, for a read request.
   */
  readonly readableFrameRefs: readonly string[];
  /** The refs of every spliced child frame, without its readable frame lines' refs; the root document's own refs are the caller's. */
  readonly refs: readonly ScriptingFrameRef[];
  /** The root frame and every child frame accepted into the snapshot, in document order. */
  readonly readableFrameIds: readonly number[];
  /**
   * True when the root snapshot or any accepted child snapshot was itself
   * truncated, or when the splice dropped lines past the snapshot line cap.
   */
  readonly truncated: boolean;
}

/** The origin a withheld line names when the browser could not say which frame an element hosts. */
const UNKNOWN_FRAME_ORIGIN = 'unknown';
/** Frame documents one snapshot reads; every frame after them is withheld. */
export const MAX_SCRIPTING_FRAME_READS = 20;
/** Frame reads one snapshot keeps in flight at once. */
export const MAX_SCRIPTING_FRAME_CONCURRENCY = 4;
/** The time every frame read of one snapshot shares; a frame not read by then is withheld. */
export const SCRIPTING_FRAME_READS_DEADLINE_MS = 20_000;

const withheldLine = (line: BrowserAriaSnapshotLine, origin: string): BrowserAriaSnapshotLine => ({
  ...line,
  attributes: `${line.attributes ?? ''} [origin withheld: ${origin}]`,
});

const withDepth = (line: BrowserAriaSnapshotLine, depth: number): BrowserAriaSnapshotLine =>
  line.depth === depth ? line : { ...line, depth };

const withoutRef = (line: BrowserAriaSnapshotLine): BrowserAriaSnapshotLine => {
  const { ref: _ref, ...rest } = line;

  return rest;
};

/** Renumbers one accepted child snapshot's local refs into the caller's document-order ref space. */
const renumberPart = (
  part: ScriptingSnapshotPart,
  allocateRef: () => string
): ScriptingSnapshotPart => {
  const mapping = new Map<string, string>();
  const mapRef = (ref: string): string => {
    const existing = mapping.get(ref);

    if (existing !== undefined) {
      return existing;
    }

    const allocated = allocateRef();

    mapping.set(ref, allocated);

    return allocated;
  };
  const refs = part.refs.map(ref => ({ ...ref, ref: mapRef(ref.ref) }));
  const frames = part.frames.map(frame =>
    frame.ref === undefined ? frame : { ...frame, ref: mapRef(frame.ref) }
  );
  const lines = part.lines.map(line => {
    if (line.ref === undefined) {
      return line;
    }

    const mapped = mapping.get(line.ref);

    return mapped === undefined ? line : { ...line, ref: mapped };
  });

  return { ...part, frames, lines, refs };
};

/**
 * The agent's snapshot lines with every child frame of `rootFrameId` resolved.
 * A frame the probe cannot map, or whose origin is not granted, keeps only its
 * withheld line; a readable frame's document follows its frame line one level
 * deeper, and its refs are returned with its frame id. A granted frame that is
 * not read (its read failed, or the frame count, time or line budget ran out)
 * is withheld too, so its absence says nothing about its content. The result
 * is capped at the debugger path's line limit.
 */
export const spliceScriptingFrames = async (
  root: ScriptingSnapshotPart,
  maxDepth: number | undefined,
  scope: ScriptingFrameScope
): Promise<ScriptingSplice> => {
  const tree = root.frames.length === 0 ? undefined : await scope.frameTree();
  const frames = new Map(
    (tree?.complete === true ? tree.frames : []).map(frame => [frame.id, frame])
  );
  const readable = (origin: string): boolean =>
    scope.readableOrigins.some(pattern => originPatternMatches(pattern, origin));
  // Upper bound on the reads a frame's subtree can start: its readable descendants, recursively.
  const descendantCounts = new Map<string, number>();
  const readableDescendants = (childFrameId: string): number => {
    const cached = descendantCounts.get(childFrameId);

    if (cached !== undefined) {
      return cached;
    }

    let count = 0;

    for (const owner of tree?.owners.get(childFrameId) ?? []) {
      const child = owner === undefined ? undefined : frames.get(owner);

      if (child !== undefined && readable(child.origin)) {
        count += 1 + readableDescendants(child.id);
      }
    }

    descendantCounts.set(childFrameId, count);

    return count;
  };
  const { allocateRef } = scope;
  const deadline = Date.now() + SCRIPTING_FRAME_READS_DEADLINE_MS;
  const readableFrameRefs: string[] = [];
  const readableFrameIds: number[] = [scope.rootFrameId];
  const refs: ScriptingFrameRef[] = [];
  const slotWaiters: (() => void)[] = [];
  let reads = 0;
  let produced = 0;
  let activeReads = 0;
  let partTruncated = root.truncated === true;

  const acquireSlot = async (): Promise<void> => {
    if (activeReads < MAX_SCRIPTING_FRAME_CONCURRENCY) {
      activeReads += 1;
      return;
    }

    // eslint-disable-next-line promise/avoid-new -- a slot waiter has no promise-returning primitive to defer to
    await new Promise<void>(resolve => {
      slotWaiters.push(resolve);
    });
  };
  const releaseSlot = (): void => {
    const next = slotWaiters.shift();

    if (next === undefined) {
      activeReads -= 1;
      return;
    }

    next();
  };

  type ReadOutcome =
    | { readonly inner: ScriptingSnapshotPart | undefined; readonly kind: 'read' }
    | { readonly error: unknown; readonly kind: 'failed' };

  const startRead = (childFrameId: number, remaining: number | undefined): Promise<ReadOutcome> =>
    (async () => {
      await acquireSlot();

      try {
        if (reads >= MAX_SCRIPTING_FRAME_READS || produced >= MAX_BROWSER_TOOL_SNAPSHOT_LINES) {
          return { inner: undefined, kind: 'read' };
        }

        const timeoutMs = deadline - Date.now();

        if (timeoutMs <= 0) {
          return { inner: undefined, kind: 'read' };
        }

        reads += 1;

        try {
          return { inner: await scope.readFrame(childFrameId, remaining, timeoutMs), kind: 'read' };
        } catch (error) {
          return { error, kind: 'failed' };
        }
      } finally {
        releaseSlot();
      }
    })();

  const render = async (
    part: ScriptingSnapshotPart,
    frameId: string,
    base: number
  ): Promise<readonly BrowserAriaSnapshotLine[]> => {
    const placeholders = new Map(part.frames.map(frame => [frame.line, frame]));
    const out: BrowserAriaSnapshotLine[] = [];
    const launched = new Map<number, Promise<ReadOutcome>>();

    const resolveTarget = (
      line: BrowserAriaSnapshotLine,
      placeholder: ScriptingFramePlaceholder
    ) => {
      const childId = tree?.owners.get(frameId)?.[placeholder.owner];
      const child = childId === undefined ? undefined : frames.get(childId);

      if (child === undefined || !readable(child.origin)) {
        return { kind: 'withheld', origin: child?.origin ?? UNKNOWN_FRAME_ORIGIN } as const;
      }

      const depth = base + placeholder.depth + 1;
      const remaining = maxDepth === undefined ? undefined : maxDepth - depth;
      const bare = placeholder.ref === undefined ? line : withoutRef(line);

      if (remaining !== undefined && remaining < 0) {
        return { bare, kind: 'bare' } as const;
      }

      return { bare, child, kind: 'read', remaining } as const;
    };

    const launchFrom = (start: number): void => {
      let claimed = 0;

      const launchAt = (index: number): boolean => {
        const placeholder = placeholders.get(index);
        const line = part.lines[index];

        if (launched.has(index)) {
          if (placeholder !== undefined && line !== undefined) {
            const target = resolveTarget(line, placeholder);

            if (target.kind === 'read') {
              claimed += readableDescendants(String(target.child.id));
            }
          }

          return true;
        }

        if (
          reads + claimed >= MAX_SCRIPTING_FRAME_READS ||
          produced + (index - start) >= MAX_BROWSER_TOOL_SNAPSHOT_LINES
        ) {
          return false;
        }

        if (placeholder === undefined) {
          return true;
        }

        if (activeReads >= MAX_SCRIPTING_FRAME_CONCURRENCY || deadline - Date.now() <= 0) {
          return false;
        }

        if (line === undefined) {
          return true;
        }

        const target = resolveTarget(line, placeholder);

        if (target.kind === 'read') {
          launched.set(index, startRead(Number(target.child.id), target.remaining));
          claimed += 1 + readableDescendants(String(target.child.id));
        }

        return true;
      };

      for (let index = start; index < part.lines.length; index += 1) {
        if (!launchAt(index)) {
          return;
        }
      }
    };

    const appendLine = async (
      index: number,
      line: BrowserAriaSnapshotLine,
      placeholder: ScriptingFramePlaceholder | undefined
    ): Promise<void> => {
      const adjusted = withDepth(line, base + line.depth);

      produced += 1;

      if (placeholder === undefined) {
        out.push(adjusted);
        return;
      }

      const target = resolveTarget(adjusted, placeholder);

      if (target.kind === 'withheld') {
        out.push(withheldLine(adjusted, target.origin));
        return;
      }

      if (target.kind === 'bare') {
        if (placeholder.ref !== undefined) {
          readableFrameRefs.push(placeholder.ref);
        }

        out.push(target.bare);
        return;
      }

      // Do not start or await a read whose frame cannot fit in the remaining line budget.
      if (produced >= MAX_BROWSER_TOOL_SNAPSHOT_LINES) {
        out.push(withheldLine(adjusted, target.child.origin));
        return;
      }

      if (!launched.has(index)) {
        launchFrom(index);
      }

      let pending = launched.get(index);

      if (pending === undefined) {
        if (reads >= MAX_SCRIPTING_FRAME_READS || deadline - Date.now() <= 0) {
          out.push(withheldLine(adjusted, target.child.origin));
          return;
        }

        pending = startRead(Number(target.child.id), target.remaining);
        launched.set(index, pending);
      }

      // eslint-disable-next-line no-await-in-loop -- lines assemble in document order even when reads overlap
      const outcome = await pending;

      if (outcome.kind === 'failed') {
        throw outcome.error;
      }

      const { inner } = outcome;

      // The frame tree was probed before the snapshot ran: a child frame can navigate to another origin in between, so the executed document's origin must still match the probed, granted one.
      if (
        inner === undefined ||
        produced >= MAX_BROWSER_TOOL_SNAPSHOT_LINES ||
        inner.origin === undefined ||
        inner.origin === '' ||
        inner.origin !== target.child.origin ||
        !readable(inner.origin)
      ) {
        out.push(withheldLine(adjusted, target.child.origin));
        return;
      }

      const accepted = allocateRef === undefined ? inner : renumberPart(inner, allocateRef);
      const childFrameId = Number(target.child.id);

      if (!readableFrameIds.includes(childFrameId)) {
        readableFrameIds.push(childFrameId);
      }

      if (inner.truncated === true) {
        partTruncated = true;
      }

      if (placeholder.ref !== undefined) {
        readableFrameRefs.push(placeholder.ref);
      }

      refs.push(...accepted.refs.map(ref => ({ ...ref, frameId: childFrameId })));

      // eslint-disable-next-line no-await-in-loop -- child documents follow their frame line in document order
      const nested = await render(accepted, target.child.id, base + placeholder.depth + 1);

      out.push(target.bare, ...nested);
    };

    for (const [index, line] of part.lines.entries()) {
      // eslint-disable-next-line no-await-in-loop -- lines assemble in document order even when reads overlap
      await appendLine(index, line, placeholders.get(index));
    }

    return out;
  };

  const lines = await render(root, String(scope.rootFrameId), 0);
  const dropped = new Set(readableFrameRefs);
  const truncated = partTruncated || lines.length > MAX_BROWSER_TOOL_SNAPSHOT_LINES;

  return {
    lines: truncated ? lines.slice(0, MAX_BROWSER_TOOL_SNAPSHOT_LINES) : lines,
    readableFrameIds,
    readableFrameRefs,
    refs: refs.filter(ref => !dropped.has(ref.ref)),
    truncated,
  };
};
