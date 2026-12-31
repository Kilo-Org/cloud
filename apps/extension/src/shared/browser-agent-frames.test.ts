/* eslint-disable max-lines, require-await -- the suite covers frame tree reading, scoped snapshots, masking, and filtering against one fake CDP session whose channel is async by contract. */
import { describe, expect, it } from 'vitest';
import {
  UNCHECKED_TEXT_NOTE,
  buildScopedSnapshot,
  captureAgentAriaSnapshot,
  captureAgentSnapshotView,
  enableAgentFrameAutoAttach,
  filterAgentConsoleMessages,
  filterAgentNetworkRequests,
  frameWithOwnerNode,
  nextFollowingLookahead,
  readAgentFrames,
  readAgentFrameTree,
  readAgentScreenshotGeometry,
  readSensitiveFieldBoxes,
  readWithheldFrameBoxes,
  screenshotScale,
  scopedProbeIndices,
  withheldFramesOf,
  withheldFrameLine,
} from './browser-agent-frames';
import type { BrowserAgentFrame, ScopedProbeSelection } from './browser-agent-frames';
import type { AgentSnapshotLine } from './browser-agent-checks';
import type { BrowserConsoleMessage, BrowserToolRefEntry } from './browser-tool-session';

type CdpHandler = (
  params: Record<string, unknown> | undefined,
  /** Set when the command addressed a flattened child session (an out-of-process iframe). */
  sessionId?: string
) => Record<string, unknown> | undefined;

// The screenshot clip names its translation `x` and `y`; the quotes keep those
// CDP names out of the identifier-length rule.
// prettier-ignore
const offsetOf = (horizontal: number, vertical: number) => ({
  'x': horizontal,
  'y': vertical,
});

// Backend node 10 is the iframe's owner; every other node reports the outer frame's box.
const frameBoxModel: CdpHandler = params =>
  params?.['backendNodeId'] === 10
    ? { model: { content: [40, 60, 240, 60, 240, 260, 40, 260], height: 200, width: 200 } }
    : { model: { content: [0, 0, 100, 0, 100, 100, 0, 100], height: 100, width: 100 } };

const sessionScopedKey = (sessionId: string | undefined, key: string): string =>
  `${sessionId ?? ''}:${key}`;

const createSessionScopedBoxHandlers = (input: {
  readonly boxModels: ReadonlyMap<string, Record<string, unknown>>;
  readonly layoutMetrics?: ReadonlyMap<string, Record<string, unknown>>;
  readonly owners: ReadonlyMap<string, number>;
}): Record<string, CdpHandler> => ({
  'DOM.getBoxModel': (params, sessionId) =>
    input.boxModels.get(sessionScopedKey(sessionId, String(params?.['backendNodeId']))),
  'DOM.getFrameOwner': (params, sessionId) => ({
    backendNodeId: input.owners.get(sessionScopedKey(sessionId, String(params?.['frameId']))),
  }),
  'Page.getLayoutMetrics': (_params, sessionId) =>
    input.layoutMetrics?.get(sessionScopedKey(sessionId, 'metrics')),
});

interface FakeSession {
  readonly refs: BrowserToolRefEntry[][];
  readonly send: (
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string
  ) => Promise<Record<string, unknown> | undefined>;
  readonly registerRefs: (entries: readonly BrowserToolRefEntry[]) => void;
}

const hiddenProbeReply = (
  expression: string,
  hidden: readonly string[]
): Record<string, unknown> => ({
  result: {
    value: JSON.stringify({
      hidden: expression.includes('CANDIDATES')
        ? hidden.filter(name => expression.includes(JSON.stringify(name)))
        : [],
      values: [],
    }),
  },
});

/** The candidate names a hidden-text probe expression was built for. */
const probeCandidatesOf = (expression: string): string[] => {
  const encoded = /var CANDIDATES = new Set\((\[.*?\])\);/u.exec(expression)?.[1];
  const parsed: unknown = encoded === undefined ? [] : JSON.parse(encoded);

  return Array.isArray(parsed)
    ? parsed.filter((name): name is string => typeof name === 'string')
    : [];
};

/** Replies that every probed candidate except `visible` is hidden text. */
const hiddenCandidatesReply = (
  expression: string,
  visible: ReadonlySet<string>
): Record<string, unknown> => ({
  result: {
    value: JSON.stringify({
      hidden: probeCandidatesOf(expression).filter(name => !visible.has(name)),
      values: [],
    }),
  },
});

const createFakeSession = (
  handlers: Record<string, CdpHandler>,
  /** Out-of-process iframes the tab auto-attached, as `childFrames()` reports them. */
  childFrames?: ReadonlyMap<string, { readonly sessionId: string; readonly url: string }>,
  /** Makes every command addressed to a child session fail, like a detached OOPIF. */
  brokenChildSession = false
): FakeSession => {
  const refs: BrowserToolRefEntry[][] = [];

  return {
    ...(childFrames === undefined ? {} : { childFrames: () => childFrames }),
    refs,
    registerRefs: entries => {
      refs.push([...entries]);
    },
    send: async (method, params, sessionId) => {
      if (brokenChildSession && sessionId !== undefined) {
        throw new Error('Session with given id not found.');
      }

      const handler = handlers[method];

      if (handler === undefined) {
        throw new Error(`unexpected CDP method ${method}`);
      }

      return handler(params, sessionId);
    },
  };
};

const flushEventLoop = async (): Promise<void> => {
  const { promise, resolve } = Promise.withResolvers<void>();

  setTimeout(resolve, 0);
  await promise;
};

/** Holds DOM.getBoxModel and Runtime.evaluate calls until released, recording when they start. */
const createGatedSession = (
  base: FakeSession,
  callbacks: {
    readonly onBox: (backendNodeId: number) => void;
    readonly onProbe: () => void;
  }
): { readonly release: () => void; readonly session: FakeSession } => {
  const gate = Promise.withResolvers<void>();
  const session: FakeSession = {
    ...base,
    send: async (method, params, sessionId) => {
      if (method === 'DOM.getBoxModel') {
        callbacks.onBox(Number(params?.['backendNodeId']));
        await gate.promise;
      }

      if (method === 'Runtime.evaluate') {
        callbacks.onProbe();
        await gate.promise;
      }

      return base.send(method, params, sessionId);
    },
  };

  return {
    release: () => {
      gate.resolve();
    },
    session,
  };
};

const FRAMES: readonly BrowserAgentFrame[] = [
  { id: 'main', origin: 'https://app.example.com', url: 'https://app.example.com/dashboard' },
  {
    id: 'f1',
    origin: 'https://pay.example.com',
    parentId: 'main',
    url: 'https://pay.example.com/widget',
  },
];

const frameTreePayload = (frames: readonly BrowserAgentFrame[]): Record<string, unknown> => {
  const childFrames = frames
    .filter(frame => frame.parentId !== undefined)
    .map(frame => ({
      frame: {
        id: frame.id,
        parentId: frame.parentId,
        securityOrigin: frame.origin,
        url: frame.url,
      },
    }));

  return {
    frameTree: {
      childFrames,
      frame: {
        id: 'main',
        securityOrigin: 'https://app.example.com',
        url: 'https://app.example.com/dashboard',
      },
    },
  };
};

const MAIN_TREE = {
  nodes: [
    { backendDOMNodeId: 1, childIds: ['2', '4'], nodeId: '1', role: { value: 'RootWebArea' } },
    { backendDOMNodeId: 2, name: { value: 'Submit' }, nodeId: '2', role: { value: 'button' } },
    { backendDOMNodeId: 10, childIds: ['5'], nodeId: '4', role: { value: 'Iframe' } },
    {
      backendDOMNodeId: 11,
      name: { value: 'leaked inner text' },
      nodeId: '5',
      role: { value: 'StaticText' },
    },
  ],
};

const CHILD_TREE = {
  nodes: [
    { childIds: ['2'], nodeId: '1', role: { value: 'RootWebArea' } },
    {
      backendDOMNodeId: 21,
      name: { value: 'card marker-42' },
      nodeId: '2',
      role: { value: 'StaticText' },
    },
  ],
};

const snapshotHandlers = (childTree: Record<string, unknown>): Record<string, CdpHandler> => ({
  'Accessibility.getFullAXTree': params =>
    (params ?? {})['frameId'] === 'main' ? MAIN_TREE : childTree,
  'Page.createIsolatedWorld': () => ({ executionContextId: 5 }),
  'Page.getFrameTree': () => frameTreePayload(FRAMES),
  'Runtime.evaluate': () => ({ result: { value: '{"hidden":[],"values":[]}' } }),
});

/** The probes of a page past the node bound: its document is not handed out, and no name is proven visible. */
const evaluateInTooLargePage: CdpHandler = params => ({
  result:
    params?.['objectGroup'] === undefined
      ? { value: JSON.stringify({ hidden: [], unproven: true, values: [] }) }
      : { subtype: 'null', type: 'object', value: null },
});

describe('frame tree reading', () => {
  it('flattens parent and child frames with their origins', async () => {
    const session = createFakeSession({ 'Page.getFrameTree': () => frameTreePayload(FRAMES) });

    await expect(readAgentFrameTree(session)).resolves.toStrictEqual(FRAMES);
  });

  it('gives a sandboxed child frame an opaque origin, whatever its url says', async () => {
    const session = createFakeSession({
      'Page.getFrameTree': () => ({
        frameTree: {
          childFrames: [
            {
              frame: {
                id: 'ad',
                parentId: 'main',
                securityOrigin: 'null',
                url: 'https://app.example.com/ad',
              },
            },
          ],
          frame: {
            id: 'main',
            securityOrigin: 'https://app.example.com',
            url: 'https://app.example.com/dashboard',
          },
        },
      }),
    });

    const frames = await readAgentFrameTree(session);

    expect(withheldFramesOf(frames, ['https://app.example.com'])).toStrictEqual([
      { frameId: 'ad', origin: 'opaque:null' },
    ]);
  });

  it('is incomplete until the browser agrees to report out-of-process iframes', async () => {
    let attach: () => Record<string, unknown> = () => {
      throw new Error('Not allowed');
    };
    const session = createFakeSession({
      'Page.getFrameTree': () => frameTreePayload(FRAMES),
      'Target.setAutoAttach': () => attach(),
    });

    await expect(enableAgentFrameAutoAttach(session)).resolves.toBe(false);
    await expect(readAgentFrames(session)).resolves.toMatchObject({ complete: false });

    attach = () => ({});
    await expect(enableAgentFrameAutoAttach(session)).resolves.toBe(true);
    await expect(readAgentFrames(session)).resolves.toMatchObject({ complete: true });
  });
});

describe('withheld frame detection', () => {
  it('withholds a child frame whose origin lacks read and never the main frame', () => {
    expect(withheldFramesOf(FRAMES, ['https://app.example.com'])).toStrictEqual([
      { frameId: 'f1', origin: 'https://pay.example.com' },
    ]);
    expect(
      withheldFramesOf(FRAMES, ['https://app.example.com', 'https://pay.example.com'])
    ).toStrictEqual([]);
  });
});

describe('a page that changes while it is read', () => {
  const grants = { readableOrigins: ['https://app.example.com', 'https://pay.example.com'] };
  /** Frames that show `after` once the first accessibility tree was read. */
  const navigatingSession = (after: readonly BrowserAgentFrame[]) => {
    let read = false;

    return createFakeSession({
      ...snapshotHandlers(CHILD_TREE),
      'Accessibility.getFullAXTree': params => {
        read = true;

        return params?.['frameId'] === 'main' ? MAIN_TREE : CHILD_TREE;
      },
      'DOM.getFrameOwner': () => ({ backendNodeId: 10 }),
      'Page.getFrameTree': () => frameTreePayload(read ? after : FRAMES),
    });
  };

  it('withholds a granted frame that navigated to an ungranted origin', async () => {
    const evil = {
      id: 'f1',
      origin: 'https://evil.example.com',
      parentId: 'main',
      url: 'https://evil.example.com/',
    };
    const afterFrames = [...FRAMES.slice(0, 1), evil];
    const session = navigatingSession(afterFrames);
    const capture = await captureAgentAriaSnapshot(session, grants);

    expect(capture.text).toContain('- button "Submit" [ref=e2]');
    expect(capture.text).not.toContain('marker-42');
    expect(capture.text).toContain('[origin withheld: https://evil.example.com]');
    expect(capture.readableFrameIds).toStrictEqual(['main']);
  });

  const quotedMainTree = (params?: Record<string, unknown>): Record<string, unknown> =>
    params?.['frameId'] === 'main'
      ? {
          nodes: [
            { childIds: ['2'], nodeId: '1', role: { value: 'RootWebArea' } },
            {
              backendDOMNodeId: 2,
              name: { value: 'Your code is SYN"VALUE' },
              nodeId: '2',
              role: { value: 'button' },
            },
          ],
        }
      : CHILD_TREE;

  it('masks a sensitive value the printed name spells without its quotes', async () => {
    const session = createFakeSession({
      ...snapshotHandlers(CHILD_TREE),
      'Accessibility.getFullAXTree': quotedMainTree,
      'DOM.getFrameOwner': () => ({ backendNodeId: 10 }),
      'Runtime.evaluate': () => ({
        result: { value: JSON.stringify({ hidden: [], values: ['SYN"VALUE', 'SYNVALUE'] }) },
      }),
    });
    const view = await captureAgentSnapshotView(session, grants);

    expect(view.text).toContain('- button "Your code is [masked]" [ref=e2]');
    // `browser_find` prints these lines itself, so they carry the mask too.
    expect(JSON.stringify(view.lines)).not.toMatch(/SYN.{0,2}VALUE/u);
  });
});

interface ReferenceSnapshotLine {
  readonly depth: number;
  readonly match: boolean;
}

interface ReferenceAncestor {
  readonly depth: number;
  readonly index: number;
  marked: boolean;
}

const createLookbackProbeFixture = (
  lineCount: number
): {
  readonly depthReads: () => number;
  readonly lines: AgentSnapshotLine[];
  readonly raw: readonly ReferenceSnapshotLine[];
} => {
  const raw = Array.from({ length: lineCount }, (_unused, index) => ({
    depth: (index * 37 + (index % 7) * 11) % 5,
    match: index % 6 === 0 || index % 17 === 0,
  }));
  let depthReads = 0;
  const lines = raw.map(({ depth, match }): AgentSnapshotLine => {
    const line: AgentSnapshotLine = { depth, name: match ? 'match' : 'other', role: 'button' };

    Object.defineProperty(line, 'depth', {
      enumerable: true,
      get: () => {
        depthReads++;
        return depth;
      },
    });

    return line;
  });

  return { depthReads: () => depthReads, lines, raw };
};

const createSelectionLines = (
  depths: readonly number[],
  matchIndices: ReadonlySet<number>
): AgentSnapshotLine[] =>
  depths.map((depth, index) => ({
    depth,
    name: matchIndices.has(index) ? 'match' : 'other',
    role: 'button',
  }));

const generateRandomLookbackCase = (
  next: () => number
): {
  readonly lines: readonly AgentSnapshotLine[];
  readonly options: {
    readonly ancestorLookback: number;
    readonly followingLines: number;
    readonly followingLookahead: number;
    readonly trailingLookahead: number;
    readonly truncated: boolean;
  };
  readonly raw: readonly ReferenceSnapshotLine[];
} => {
  const lineCount = Math.floor(next() * 12);
  const raw = Array.from({ length: lineCount }, () => ({
    depth: Math.floor(next() * 5),
    match: next() < 0.35,
  }));
  const followingLines = Math.floor(next() * 3);
  const followingLookahead = Math.floor(next() * 4);
  const lookback = Math.floor(next() * 5);
  const trailingLookahead = Math.floor(next() * 3);
  const truncated = next() < 0.5;
  const lines = raw.map(({ depth, match }): AgentSnapshotLine => ({
    depth,
    name: match ? 'match' : 'other',
    role: 'button',
  }));

  return {
    lines,
    options: {
      ancestorLookback: lookback,
      followingLines,
      followingLookahead,
      trailingLookahead,
      truncated,
    },
    raw,
  };
};

const hiddenProbeCandidateLists = (expressions: readonly string[]): string[][] =>
  expressions
    .filter(expression => expression.includes('CANDIDATES'))
    .map(expression => probeCandidatesOf(expression));

const markReferenceAncestors = (
  ancestors: ReferenceAncestor[],
  indices: Set<number>,
  ancestorIndices: Set<number>
): void => {
  for (let cursor = ancestors.length - 1; cursor >= 0; cursor--) {
    const ancestor = ancestors[cursor]!;

    if (ancestor.marked) {
      break;
    }

    ancestor.marked = true;
    indices.add(ancestor.index);
    ancestorIndices.add(ancestor.index);
  }
};

const addReferenceLookback = (input: {
  readonly ancestorIndices: Set<number>;
  readonly depth: number;
  readonly index: number;
  readonly indices: Set<number>;
  readonly lookback: number;
  readonly raw: readonly ReferenceSnapshotLine[];
}): void => {
  for (let cursor = Math.max(0, input.index - input.lookback); cursor < input.index; cursor++) {
    if (input.raw[cursor]!.depth < input.depth) {
      input.indices.add(cursor);
      input.ancestorIndices.add(cursor);
    }
  }
};

const referenceScopedProbeSelection = (
  raw: readonly ReferenceSnapshotLine[],
  options: {
    readonly followingLines: number;
    readonly followingLookahead?: number;
    readonly lookback: number;
    readonly trailingLookahead: number;
    readonly truncated?: boolean;
  }
): ScopedProbeSelection => {
  const indices = new Set<number>();
  const ancestorIndices = new Set<number>();
  const followingIndices = new Set<number>();
  const ancestors: ReferenceAncestor[] = [];
  const followingLookahead = Math.max(
    options.followingLines,
    options.followingLookahead ?? options.followingLines
  );
  let coveredFollowingEnd = -1;

  for (let index = 0; index < raw.length; index++) {
    const line = raw[index]!;
    let parent = ancestors.at(-1);

    while (parent !== undefined && parent.depth >= line.depth) {
      ancestors.pop();
      parent = ancestors.at(-1);
    }

    if (line.match) {
      indices.add(index);
      markReferenceAncestors(ancestors, indices, ancestorIndices);
      addReferenceLookback({
        ancestorIndices,
        depth: line.depth,
        index,
        indices,
        lookback: options.lookback,
        raw,
      });

      const lastFollowing = Math.min(index + followingLookahead, raw.length - 1);
      const followingStart = Math.max(index + 1, coveredFollowingEnd + 1);

      for (let cursor = followingStart; cursor <= lastFollowing; cursor++) {
        indices.add(cursor);
        followingIndices.add(cursor);
      }

      coveredFollowingEnd = Math.max(coveredFollowingEnd, lastFollowing);
    }

    ancestors.push({ depth: line.depth, index, marked: line.match });
  }

  const truncated = options.truncated ?? true;
  const trailingIndex = truncated && raw.length > 0 ? raw.length - 1 : undefined;

  if (truncated && raw.length > 0) {
    const firstTrailing = Math.max(0, raw.length - Math.max(1, options.trailingLookahead));

    for (let cursor = firstTrailing; cursor < raw.length; cursor++) {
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

describe('scoped snapshot', () => {
  it('replaces a withheld frame subtree with its origin line', async () => {
    const session = createFakeSession({
      ...snapshotHandlers(CHILD_TREE),
      'DOM.getFrameOwner': () => ({ backendNodeId: 10 }),
    });

    const capture = await captureAgentAriaSnapshot(session, {
      readableOrigins: ['https://app.example.com'],
    });

    expect(capture.text).toContain('- iframe [ref=e10] [origin withheld: https://pay.example.com]');
    expect(capture.text).toContain('- button "Submit" [ref=e2]');
    expect(capture.text).not.toContain('marker-42');
    expect(capture.text).not.toContain('leaked inner text');
    expect(capture.withheldFrames).toStrictEqual(['https://pay.example.com']);
  });

  it('fails closed instead of leaking inlined AX nodes when a tab-session withheld frame lacks an owner anchor', async () => {
    const session = createFakeSession({
      ...snapshotHandlers(CHILD_TREE),
      'DOM.getFrameOwner': () => ({}),
    });

    const capture = await captureAgentAriaSnapshot(session, {
      readableOrigins: ['https://app.example.com'],
    });

    expect(capture.text).toBe('(no accessibility nodes)');
    expect(capture.text).not.toContain('leaked inner text');
    expect(capture.readableFrameIds).toStrictEqual([]);
    expect(capture.withheldFrames).toStrictEqual(['https://pay.example.com']);
  });

  it('withholds an anchored same-process parent frame when its nested withheld child lacks an owner anchor', async () => {
    const nestedFrames = {
      frameTree: {
        childFrames: [
          {
            childFrames: [
              {
                frame: {
                  id: 'secret',
                  parentId: 'mid',
                  securityOrigin: 'https://secret.example.com',
                  url: 'https://secret.example.com/embed',
                },
              },
            ],
            frame: {
              id: 'mid',
              parentId: 'main',
              securityOrigin: 'https://mid.example.com',
              url: 'https://mid.example.com/',
            },
          },
        ],
        frame: {
          id: 'main',
          securityOrigin: 'https://app.example.com',
          url: 'https://app.example.com/dashboard',
        },
      },
    };
    const midTree = {
      nodes: [
        { childIds: ['2'], nodeId: '1', role: { value: 'RootWebArea' } },
        {
          backendDOMNodeId: 21,
          name: { value: 'inlined nested secret' },
          nodeId: '2',
          role: { value: 'StaticText' },
        },
      ],
    };
    const trees = new Map<string, Record<string, unknown>>([
      ['main', MAIN_TREE],
      ['mid', midTree],
    ]);
    const owners = new Map<string, number>([['mid', 10]]);
    const session = createFakeSession({
      'Accessibility.getFullAXTree': params => trees.get(String(params?.['frameId'])),
      'DOM.getFrameOwner': params => ({ backendNodeId: owners.get(String(params?.['frameId'])) }),
      'Page.getFrameTree': () => nestedFrames,
    });

    const capture = await captureAgentAriaSnapshot(session, {
      readableOrigins: ['https://app.example.com', 'https://mid.example.com'],
    });

    expect(capture.text).toContain('- button "Submit" [ref=e2]');
    expect(capture.text).toContain('- iframe [ref=e10] [origin withheld: https://mid.example.com]');
    expect(capture.text).not.toContain('inlined nested secret');
    expect(capture.text).not.toContain('leaked inner text');
    expect(capture.readableFrameIds).toStrictEqual(['main']);
  });

  it('maps an iframe owner node to the frame it hosts', async () => {
    const session = createFakeSession({
      ...snapshotHandlers(CHILD_TREE),
      'DOM.getFrameOwner': () => ({ backendNodeId: 10 }),
    });

    await expect(frameWithOwnerNode(session, FRAMES, 10)).resolves.toStrictEqual(FRAMES[1]);
    await expect(frameWithOwnerNode(session, FRAMES, 2)).resolves.toBeUndefined();
  });

  it('renders a targeted, granted frame’s own document', async () => {
    const session = createFakeSession({
      ...snapshotHandlers(CHILD_TREE),
      'DOM.getFrameOwner': () => ({ backendNodeId: 10 }),
    });

    const capture = await captureAgentAriaSnapshot(
      session,
      { readableOrigins: ['https://app.example.com', 'https://pay.example.com'] },
      { rootFrameId: 'f1' }
    );

    expect(capture.text).toContain('- text: card marker-42');
    expect(capture.text).not.toContain('Submit');
    expect(capture.withheldFrames).toStrictEqual([]);
  });

  it('fails closed when the targeted frame itself is withheld', async () => {
    const session = createFakeSession({
      ...snapshotHandlers(CHILD_TREE),
      'DOM.getFrameOwner': () => ({ backendNodeId: 10 }),
    });

    const capture = await captureAgentAriaSnapshot(
      session,
      { readableOrigins: ['https://app.example.com'] },
      { rootFrameId: 'f1' }
    );

    expect(capture.text).toBe('(no accessibility nodes)');
    expect(capture.withheldFrames).toStrictEqual(['https://pay.example.com']);
  });

  it('splices a readable frame’s tree in at the iframe node', async () => {
    const session = createFakeSession({
      ...snapshotHandlers(CHILD_TREE),
      'DOM.getFrameOwner': () => ({ backendNodeId: 10 }),
    });

    const capture = await captureAgentAriaSnapshot(session, {
      readableOrigins: ['https://app.example.com', 'https://pay.example.com'],
    });

    expect(capture.text).toContain('- text: card marker-42');
    expect(capture.text).not.toContain('origin withheld');
    expect(capture.withheldFrames).toStrictEqual([]);
  });

  it('drops hidden text and masks password values before the text leaves', async () => {
    const session = createFakeSession({
      ...snapshotHandlers({
        nodes: [
          { childIds: ['2', '3'], nodeId: '1', role: { value: 'RootWebArea' } },
          {
            backendDOMNodeId: 31,
            name: { value: 'hidden banner' },
            nodeId: '2',
            role: { value: 'StaticText' },
          },
          {
            backendDOMNodeId: 32,
            name: { value: 'hunter2' },
            nodeId: '3',
            role: { value: 'StaticText' },
          },
        ],
      }),
      'DOM.getFrameOwner': () => ({ backendNodeId: 10 }),
      'Runtime.evaluate': () => ({
        result: { value: JSON.stringify({ hidden: ['hidden banner'], values: ['hunter2'] }) },
      }),
    });

    const view = await captureAgentSnapshotView(session, {
      readableOrigins: ['https://app.example.com', 'https://pay.example.com'],
    });

    expect(view.text).not.toContain('hidden banner');
    expect(view.text).not.toContain('hunter2');
    expect(view.text).toContain('- text: [masked]');
    expect(session.refs.at(-1)?.map(entry => entry.ref)).toStrictEqual(['e2']);
  });

  it('leaves out the text of a page too large to check, and says so', async () => {
    const session = createFakeSession({
      ...snapshotHandlers(CHILD_TREE),
      'DOM.getFrameOwner': () => ({ backendNodeId: 10 }),
      'Runtime.evaluate': evaluateInTooLargePage,
    });

    const view = await captureAgentSnapshotView(session, {
      readableOrigins: ['https://app.example.com', 'https://pay.example.com'],
    });

    expect(view.text).not.toContain('card marker-42');
    expect(view.text).toContain(UNCHECKED_TEXT_NOTE);
  });

  it('asks the hidden-text probe about the names the snapshot prints and nothing else', async () => {
    const expressions: string[] = [];
    const session = createFakeSession({
      ...snapshotHandlers({
        nodes: [
          { childIds: ['2', '3'], nodeId: '1', role: { value: 'RootWebArea' } },
          {
            backendDOMNodeId: 31,
            name: { value: '  hidden banner ' },
            nodeId: '2',
            role: { value: 'StaticText' },
          },
          {
            backendDOMNodeId: 32,
            name: { value: 'Submit' },
            nodeId: '3',
            role: { value: 'StaticText' },
          },
        ],
      }),
      'DOM.getFrameOwner': () => ({ backendNodeId: 10 }),
      'Runtime.evaluate': params => {
        expressions.push(String(params?.['expression']));

        return { result: { value: '{"hidden":[],"values":[]}' } };
      },
    });

    await captureAgentSnapshotView(session, {
      readableOrigins: ['https://app.example.com', 'https://pay.example.com'],
    });

    const hiddenProbes = expressions.filter(expression => expression.includes('CANDIDATES'));

    // One probe per readable frame, each carrying the printed names once, trimmed, in print order.
    expect(hiddenProbes).toHaveLength(2);
    for (const probe of hiddenProbes) {
      expect(probe).toContain('new Set(["Submit","hidden banner"])');
    }
  });

  it('creates one isolated world per readable frame and reuses it for both probes', async () => {
    const worlds: string[] = [];
    const evaluations: { contextId: number; expression: string }[] = [];
    let nextContext = 0;
    const session = createFakeSession({
      ...snapshotHandlers(CHILD_TREE),
      'DOM.getFrameOwner': () => ({ backendNodeId: 10 }),
      'Page.createIsolatedWorld': params => {
        worlds.push(String(params?.['frameId']));
        nextContext += 1;
        return { executionContextId: nextContext };
      },
      'Runtime.evaluate': params => {
        evaluations.push({
          contextId: Number(params?.['contextId']),
          expression: String(params?.['expression']),
        });
        return { result: { value: '{"hidden":[],"values":[]}' } };
      },
    });

    await captureAgentSnapshotView(session, {
      readableOrigins: ['https://app.example.com', 'https://pay.example.com'],
    });

    expect(worlds).toHaveLength(2);
    expect(new Set(worlds)).toStrictEqual(new Set(['main', 'f1']));
    expect(evaluations).toHaveLength(4);

    for (const frameId of ['main', 'f1']) {
      const contextId = worlds.indexOf(frameId) + 1;
      const frameEvaluations = evaluations.filter(evaluation => evaluation.contextId === contextId);

      expect(frameEvaluations).toHaveLength(2);
      expect(
        frameEvaluations.some(evaluation => evaluation.expression.includes('CANDIDATES'))
      ).toBe(true);
    }
  });

  it('treats a frame whose isolated world cannot be created as empty and keeps the snapshot', async () => {
    const worlds = new Map<unknown, () => Record<string, unknown>>([
      [
        'f1',
        () => {
          throw new Error('Frame with the given id was not found.');
        },
      ],
      ['main', () => ({ executionContextId: 1 })],
    ]);
    const session = createFakeSession({
      ...snapshotHandlers(CHILD_TREE),
      'DOM.getFrameOwner': () => ({ backendNodeId: 10 }),
      'Page.createIsolatedWorld': params => worlds.get(params?.['frameId'])!(),
      'Runtime.evaluate': () => ({
        result: { value: JSON.stringify({ hidden: ['Submit'], values: [] }) },
      }),
    });

    const view = await captureAgentSnapshotView(session, {
      readableOrigins: ['https://app.example.com', 'https://pay.example.com'],
    });

    expect(view.text).not.toContain('- button "Submit"');
    expect(view.text).toContain('- text: card marker-42');
  });

  it('probes the last line of a truncated capture even when it is not a match or context line', async () => {
    const session = createFakeSession({
      'Accessibility.getFullAXTree': () => ({
        nodes: [
          { childIds: ['2', '3', '4', '5'], nodeId: '1', role: { value: 'RootWebArea' } },
          {
            backendDOMNodeId: 11,
            name: { value: 'Needle' },
            nodeId: '2',
            role: { value: 'button' },
          },
          {
            backendDOMNodeId: 12,
            name: { value: 'After context' },
            nodeId: '3',
            role: { value: 'StaticText' },
          },
          {
            backendDOMNodeId: 13,
            name: { value: 'Hidden tail' },
            nodeId: '4',
            role: { value: 'StaticText' },
          },
          {
            backendDOMNodeId: 14,
            name: { value: 'Beyond the bound' },
            nodeId: '5',
            role: { value: 'StaticText' },
          },
        ],
      }),
      'Page.createIsolatedWorld': () => ({ executionContextId: 5 }),
      'Page.getFrameTree': () => frameTreePayload([FRAMES[0]!]),
      'Runtime.evaluate': params =>
        hiddenProbeReply(String(params?.['expression']), ['Hidden tail']),
    });
    const view = await captureAgentSnapshotView(
      session,
      { readableOrigins: ['https://app.example.com'] },
      {
        hiddenTextScope: {
          followingLines: 1,
          matches: line => line.name === 'Needle',
        },
        maxLines: 3,
      }
    );

    expect(view.truncated).toBe(true);
    expect(view.text).toContain('After context');
    expect(view.text).not.toContain('Hidden tail');
    expect(view.lines.map(line => line.name)).not.toContain('Hidden tail');
  });

  it('resets the following-context lookahead once the probe window is clean', () => {
    const next = (current: number, hiddenInWindow: boolean): number =>
      nextFollowingLookahead({ current, followingLines: 3, hiddenInWindow, lineCount: 100 });

    expect(next(3, true)).toBe(6);
    expect(next(6, true)).toBe(12);
    expect(next(12, true)).toBe(24);
    expect(next(24, false)).toBe(3);
    expect(next(100, true)).toBe(100);
  });

  it('computes ancestor lookback selections in one bounded pass', () => {
    const lineCount = 3000;
    const lookback = 2000;
    const followingLines = 3;
    const trailingLookahead = 2;
    const fixture = createLookbackProbeFixture(lineCount);
    const actual = scopedProbeIndices(
      fixture.lines,
      { followingLines, matches: line => line.name === 'match' },
      {
        ancestorLookback: lookback,
        followingLookahead: followingLines,
        trailingLookahead,
        truncated: true,
      }
    );
    const expected = referenceScopedProbeSelection(fixture.raw, {
      followingLines,
      lookback,
      trailingLookahead,
    });

    expect(actual).toStrictEqual(expected);
    expect(fixture.depthReads()).toBeLessThan(lineCount * 5);
  });

  it('bounds ancestor lookback to the exact forward window', () => {
    const lines = createSelectionLines([0, 1, 0, 5, 1, 0], new Set([3]));
    const actual = scopedProbeIndices(
      lines,
      { followingLines: 0, matches: line => line.name === 'match' },
      {
        ancestorLookback: 2,
        followingLookahead: 0,
        trailingLookahead: 1,
        truncated: false,
      }
    );

    expect(actual.ancestorIndices).toStrictEqual(new Set([1, 2]));
    expect(actual.indices).toStrictEqual([1, 2, 3]);
  });

  it('expires matches that leave the ancestor lookback window', () => {
    const lines = createSelectionLines([0, 0, 5, 4, 2, 0, 0], new Set([2, 4]));
    const actual = scopedProbeIndices(
      lines,
      { followingLines: 0, matches: line => line.name === 'match' },
      {
        ancestorLookback: 2,
        followingLookahead: 0,
        trailingLookahead: 1,
        truncated: false,
      }
    );

    expect(actual.ancestorIndices).toStrictEqual(new Set([0, 1]));
    expect(actual.indices).toStrictEqual([0, 1, 2, 4]);
  });

  it('selects the matching ancestor path even when no lookback window applies', () => {
    const lines = createSelectionLines([0, 1, 5, 2, 5], new Set([2, 4]));
    const actual = scopedProbeIndices(
      lines,
      { followingLines: 0, matches: line => line.name === 'match' },
      {
        ancestorLookback: 0,
        followingLookahead: 0,
        trailingLookahead: 0,
        truncated: false,
      }
    );

    expect(actual.ancestorIndices).toStrictEqual(new Set([0, 1, 3]));
    expect(actual.indices).toStrictEqual([0, 1, 2, 3, 4]);
  });

  it('uses the larger of the scope and lookahead following windows', () => {
    const lines = createSelectionLines([0, 1, 2, 3], new Set([0]));
    const actual = scopedProbeIndices(
      lines,
      { followingLines: 2, matches: line => line.name === 'match' },
      {
        ancestorLookback: 0,
        followingLookahead: 0,
        trailingLookahead: 0,
        truncated: false,
      }
    );

    expect(actual.followingIndices).toStrictEqual(new Set([1, 2]));
    expect(actual.indices).toStrictEqual([0, 1, 2]);
  });

  it('reports no trailing line for an empty truncated capture', () => {
    const actual = scopedProbeIndices(
      [],
      { followingLines: 0, matches: () => false },
      {
        ancestorLookback: 0,
        followingLookahead: 0,
        trailingLookahead: 2,
        truncated: true,
      }
    );

    expect(actual).toStrictEqual({
      ancestorIndices: new Set(),
      followingIndices: new Set(),
      indices: [],
      trailingIndex: undefined,
    });
  });

  it('matches a brute-force selection across small randomized trees', () => {
    let seed = 2_654_435_769;
    const next = (): number => {
      seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
      return seed / 4_294_967_296;
    };

    for (let caseIndex = 0; caseIndex < 200; caseIndex++) {
      const { lines, options, raw } = generateRandomLookbackCase(next);
      const actual = scopedProbeIndices(
        lines,
        { followingLines: options.followingLines, matches: line => line.name === 'match' },
        options
      );
      const expected = referenceScopedProbeSelection(raw, {
        followingLines: options.followingLines,
        followingLookahead: options.followingLookahead,
        lookback: options.ancestorLookback,
        trailingLookahead: options.trailingLookahead,
        truncated: options.truncated,
      });

      expect(actual).toStrictEqual(expected);
    }
  });

  it('probes only scoped hidden-text candidates and keeps a checked snapshot unmarked', async () => {
    const probeExpressions: string[] = [];
    const session = createFakeSession({
      'Accessibility.getFullAXTree': () => ({
        nodes: [
          { childIds: ['2', '3', '4'], nodeId: '1', role: { value: 'RootWebArea' } },
          {
            backendDOMNodeId: 11,
            name: { value: 'Needle' },
            nodeId: '2',
            role: { value: 'button' },
          },
          {
            backendDOMNodeId: 12,
            name: { value: 'Unrelated' },
            nodeId: '3',
            role: { value: 'StaticText' },
          },
          {
            backendDOMNodeId: 13,
            name: { value: 'After' },
            nodeId: '4',
            role: { value: 'StaticText' },
          },
        ],
      }),
      'Page.createIsolatedWorld': () => ({ executionContextId: 5 }),
      'Page.getFrameTree': () => frameTreePayload([FRAMES[0]!]),
      'Runtime.evaluate': params => {
        const expression = String(params?.['expression']);

        probeExpressions.push(expression);

        return hiddenProbeReply(expression, []);
      },
    });
    const view = await captureAgentSnapshotView(
      session,
      { readableOrigins: ['https://app.example.com'] },
      {
        hiddenTextScope: {
          followingLines: 0,
          matches: line => line.name === 'Needle',
        },
      }
    );

    expect(hiddenProbeCandidateLists(probeExpressions)).toStrictEqual([['Needle']]);
    expect(view.uncheckedTextNote).toBeUndefined();
    expect(view.text).not.toContain(UNCHECKED_TEXT_NOTE);
    expect(view.text).toMatch(/Needle[\s\S]*Unrelated[\s\S]*After/u);
  });

  it('still masks sensitive values when the scope selects no candidates', async () => {
    const session = createFakeSession({
      'Accessibility.getFullAXTree': () => ({
        nodes: [
          { childIds: ['2'], nodeId: '1', role: { value: 'RootWebArea' } },
          {
            backendDOMNodeId: 11,
            name: { value: 'hunter2' },
            nodeId: '2',
            role: { value: 'StaticText' },
          },
        ],
      }),
      'Page.createIsolatedWorld': () => ({ executionContextId: 5 }),
      'Page.getFrameTree': () => frameTreePayload([FRAMES[0]!]),
      'Runtime.evaluate': () => ({
        result: { value: JSON.stringify({ values: ['hunter2'] }) },
      }),
    });
    const view = await captureAgentSnapshotView(
      session,
      { readableOrigins: ['https://app.example.com'] },
      {
        hiddenTextScope: {
          followingLines: 0,
          matches: () => false,
        },
      }
    );

    expect(view.text).not.toContain('hunter2');
    expect(view.text).toContain('[masked]');
  });

  it('widens ancestor lookback geometrically as hidden ancestors are removed', async () => {
    const siblingCount = 64;
    const siblingNames = Array.from(
      { length: siblingCount },
      (_unused, index) => `Hidden sibling ${String(index)}`
    );
    const probeExpressions: string[] = [];
    const session = createFakeSession({
      'Accessibility.getFullAXTree': () => ({
        nodes: [
          {
            childIds: [...siblingNames.map((_unused, index) => `s${String(index)}`), 'ancestor'],
            nodeId: '1',
            role: { value: 'generic' },
          },
          ...siblingNames.map((name, index) => ({
            backendDOMNodeId: 100 + index,
            name: { value: name },
            nodeId: `s${String(index)}`,
            role: { value: 'group' },
          })),
          {
            childIds: ['match'],
            name: { value: 'Hidden ancestor' },
            nodeId: 'ancestor',
            role: { value: 'group' },
          },
          {
            backendDOMNodeId: 999,
            name: { value: 'Needle' },
            nodeId: 'match',
            role: { value: 'button' },
          },
        ],
      }),
      'Page.createIsolatedWorld': () => ({ executionContextId: 5 }),
      'Page.getFrameTree': () => frameTreePayload([FRAMES[0]!]),
      'Runtime.evaluate': params => {
        const expression = String(params?.['expression']);

        probeExpressions.push(expression);

        return hiddenProbeReply(expression, [...siblingNames, 'Hidden ancestor']);
      },
    });
    const view = await captureAgentSnapshotView(
      session,
      { readableOrigins: ['https://app.example.com'] },
      {
        hiddenTextScope: {
          followingLines: 0,
          matches: line => line.name === 'Needle',
        },
      }
    );
    const probedCandidates = hiddenProbeCandidateLists(probeExpressions);

    expect(probedCandidates.slice(0, 3)).toStrictEqual([
      ['Hidden ancestor', 'Needle'],
      ['Hidden sibling 63'],
      ['Hidden sibling 61', 'Hidden sibling 62'],
    ]);
    expect(view.text).toContain('Needle');
    for (const name of [...siblingNames, 'Hidden ancestor']) {
      expect(view.text).not.toContain(name);
    }
  });

  it('widens trailing lookahead geometrically across hidden tail lines', async () => {
    const tailCount = 8;
    const tailNames = Array.from(
      { length: tailCount },
      (_unused, index) => `Hidden tail ${String(index)}`
    );
    const probeExpressions: string[] = [];
    const session = createFakeSession({
      'Accessibility.getFullAXTree': () => ({
        nodes: [
          {
            childIds: [
              'match',
              ...tailNames.map((_unused, index) => `t${String(index)}`),
              'beyond',
            ],
            nodeId: '1',
            role: { value: 'RootWebArea' },
          },
          {
            backendDOMNodeId: 11,
            name: { value: 'Needle' },
            nodeId: 'match',
            role: { value: 'button' },
          },
          ...tailNames.map((name, index) => ({
            backendDOMNodeId: 100 + index,
            name: { value: name },
            nodeId: `t${String(index)}`,
            role: { value: 'StaticText' },
          })),
          {
            backendDOMNodeId: 999,
            name: { value: 'Beyond the bound' },
            nodeId: 'beyond',
            role: { value: 'StaticText' },
          },
        ],
      }),
      'Page.createIsolatedWorld': () => ({ executionContextId: 5 }),
      'Page.getFrameTree': () => frameTreePayload([FRAMES[0]!]),
      'Runtime.evaluate': params => {
        const expression = String(params?.['expression']);

        probeExpressions.push(expression);

        return hiddenProbeReply(expression, tailNames);
      },
    });
    const view = await captureAgentSnapshotView(
      session,
      { readableOrigins: ['https://app.example.com'] },
      {
        hiddenTextScope: {
          followingLines: 0,
          matches: line => line.name === 'Needle',
        },
        maxLines: 1 + tailCount,
      }
    );

    expect(hiddenProbeCandidateLists(probeExpressions)).toStrictEqual([
      ['Needle', 'Hidden tail 7'],
      ['Hidden tail 5', 'Hidden tail 6'],
      ['Hidden tail 1', 'Hidden tail 2', 'Hidden tail 3', 'Hidden tail 4'],
      ['Hidden tail 0'],
    ]);
    expect(view.truncated).toBe(true);
    expect(view.text).toContain('Needle');
    for (const name of tailNames) {
      expect(view.text).not.toContain(name);
    }
  });

  it('caps hidden-text probe rounds and probes the remaining names once', async () => {
    // 2^16 hidden lines need 16 geometric rounds; the cap then finishes in one probe.
    const tailCount = 65_536;
    const tailPrefix = 'Hidden tail ';
    const hiddenProbeExpressions: string[] = [];
    const visibleNames = new Set(['Needle']);
    const session = createFakeSession({
      'Accessibility.getFullAXTree': () => ({
        nodes: [
          {
            childIds: [
              'lead',
              'match',
              ...Array.from({ length: tailCount }, (_unused, index) => `t${String(index)}`),
            ],
            nodeId: '1',
            role: { value: 'RootWebArea' },
          },
          {
            backendDOMNodeId: 10,
            name: { value: 'Leading hidden' },
            nodeId: 'lead',
            role: { value: 'StaticText' },
          },
          {
            backendDOMNodeId: 11,
            name: { value: 'Needle' },
            nodeId: 'match',
            role: { value: 'button' },
          },
          ...Array.from({ length: tailCount }, (_unused, index) => ({
            backendDOMNodeId: 100 + index,
            name: { value: `${tailPrefix}${String(index)}` },
            nodeId: `t${String(index)}`,
            role: { value: 'StaticText' },
          })),
        ],
      }),
      'Page.createIsolatedWorld': () => ({ executionContextId: 5 }),
      'Page.getFrameTree': () => frameTreePayload([FRAMES[0]!]),
      'Runtime.evaluate': params => {
        const expression = String(params?.['expression']);

        hiddenProbeExpressions.push(expression);

        return hiddenCandidatesReply(expression, visibleNames);
      },
    });
    const view = await captureAgentSnapshotView(
      session,
      { readableOrigins: ['https://app.example.com'] },
      {
        hiddenTextScope: {
          followingLines: 1,
          matches: line => line.name === 'Needle',
        },
        maxLines: tailCount + 2,
      }
    );

    expect(hiddenProbeCandidateLists(hiddenProbeExpressions)).toHaveLength(17);
    expect(view.text).toContain('Needle');
    expect(view.text).not.toContain('Leading hidden');
    expect(view.text).not.toContain(`${tailPrefix}${String(tailCount - 1)}`);
  });

  it('runs no hidden-text probe when the snapshot prints no name', async () => {
    const expressions: string[] = [];
    const session = createFakeSession({
      ...snapshotHandlers({ nodes: [{ nodeId: '1', role: { value: 'RootWebArea' } }] }),
      'Accessibility.getFullAXTree': () => ({
        nodes: [{ nodeId: '1', role: { value: 'RootWebArea' } }],
      }),
      'Runtime.evaluate': params => {
        expressions.push(String(params?.['expression']));

        return { result: { value: '{"hidden":[],"values":[]}' } };
      },
    });

    await captureAgentSnapshotView(session, { readableOrigins: ['https://app.example.com'] });

    expect(expressions.some(expression => expression.includes('CANDIDATES'))).toBe(false);
  });

  it('renders the withheld line at the iframe’s depth', () => {
    const snapshot = buildScopedSnapshot({
      ownerFrameByBackendNodeId: new Map([[10, 'f1']]),
      readableTrees: new Map(),
      topNodes: MAIN_TREE.nodes,
      withheld: new Map([['f1', 'https://pay.example.com']]),
    });

    expect(snapshot.lines).toStrictEqual([
      { depth: 0, name: 'Submit', ref: 'e2', role: 'button' },
      withheldFrameLine('https://pay.example.com', 0, 'e10'),
    ]);
    // The owner's ref is registered, so a targeted snapshot can resolve it.
    expect(snapshot.refs).toContainEqual({ backendNodeId: 10, ref: 'e10' });
  });

  it('nests lines, spliced frames and withheld frames only under printed lines', () => {
    const topNodes = [
      {
        childIds: ['2'],
        name: { value: 'Dashboard' },
        nodeId: '1',
        role: { value: 'RootWebArea' },
      },
      { childIds: ['3', '4', '6'], nodeId: '2', role: { value: 'generic' } },
      { backendDOMNodeId: 3, name: { value: 'Submit' }, nodeId: '3', role: { value: 'button' } },
      { childIds: ['5'], ignored: true, nodeId: '4', role: { value: 'none' } },
      { childIds: ['7'], nodeId: '5', role: { value: 'paragraph' } },
      { childIds: ['8', '9'], nodeId: '6', role: { value: 'generic' } },
      { name: { value: 'idle' }, nodeId: '7', role: { value: 'StaticText' } },
      { backendDOMNodeId: 10, nodeId: '8', role: { value: 'Iframe' } },
      { backendDOMNodeId: 20, nodeId: '9', role: { value: 'Iframe' } },
    ];
    const widgetTree = [
      { childIds: ['2'], name: { value: 'Widget' }, nodeId: '1', role: { value: 'RootWebArea' } },
      { childIds: ['3'], nodeId: '2', role: { value: 'generic' } },
      { backendDOMNodeId: 31, name: { value: 'Pay' }, nodeId: '3', role: { value: 'button' } },
    ];

    const snapshot = buildScopedSnapshot({
      ownerFrameByBackendNodeId: new Map([
        [10, 'f1'],
        [20, 'f2'],
      ]),
      readableTrees: new Map([['f1', widgetTree]]),
      topNodes,
      withheld: new Map([['f2', 'https://ads.example.com']]),
    });

    expect(snapshot.lines).toStrictEqual([
      { depth: 0, name: 'Dashboard', role: 'RootWebArea' },
      { depth: 1, name: 'Submit', ref: 'e3', role: 'button' },
      { depth: 1, name: 'idle', role: '', textLeaf: true },
      { depth: 1, name: 'Widget', role: 'RootWebArea' },
      { depth: 2, name: 'Pay', ref: 'e31', role: 'button' },
      withheldFrameLine('https://ads.example.com', 1, 'e20'),
    ]);
  });

  it('counts only printed levels against depth', () => {
    const snapshot = buildScopedSnapshot({
      depth: 1,
      ownerFrameByBackendNodeId: new Map(),
      readableTrees: new Map(),
      topNodes: [
        {
          childIds: ['2'],
          name: { value: 'Dashboard' },
          nodeId: '1',
          role: { value: 'RootWebArea' },
        },
        { childIds: ['3'], nodeId: '2', role: { value: 'generic' } },
        { childIds: ['4'], name: { value: 'Help' }, nodeId: '3', role: { value: 'navigation' } },
        { backendDOMNodeId: 4, name: { value: 'FAQ' }, nodeId: '4', role: { value: 'link' } },
      ],
      withheld: new Map(),
    });

    expect(snapshot.lines).toStrictEqual([
      { depth: 0, name: 'Dashboard', role: 'RootWebArea' },
      { depth: 1, name: 'Help', role: 'navigation' },
    ]);
  });
});

describe('screenshot geometry', () => {
  it('masks the withheld frame box and clips nested frames', async () => {
    const session = createFakeSession({
      'DOM.getBoxModel': frameBoxModel,
      'DOM.getFrameOwner': () => ({ backendNodeId: 10 }),
    });

    const boxes = await readWithheldFrameBoxes(
      session,
      FRAMES,
      [{ frameId: 'f1', origin: 'https://pay.example.com' }],
      { offset: offsetOf(-10, -20) }
    );

    expect(boxes).toStrictEqual({ boxes: [{ height: 200, left: 30, top: 40, width: 200 }] });
  });

  it('fetches each shared ancestor owner box once for multiple withheld descendants', async () => {
    const frames: readonly BrowserAgentFrame[] = [
      { id: 'main', origin: 'https://app.example.com', url: 'https://app.example.com/' },
      {
        id: 'mid',
        origin: 'https://mid.example.com',
        parentId: 'main',
        url: 'https://mid.example.com/',
      },
      {
        id: 'a',
        origin: 'https://a.example.com',
        parentId: 'mid',
        url: 'https://a.example.com/',
      },
      {
        id: 'b',
        origin: 'https://b.example.com',
        parentId: 'mid',
        url: 'https://b.example.com/',
      },
    ];
    const boxBackendIds: number[] = [];
    const boxModels = new Map<number, Record<string, unknown>>([
      [10, { model: { content: [10, 20, 110, 20, 110, 120, 10, 120], height: 100, width: 100 } }],
      [20, { model: { content: [20, 30, 70, 30, 70, 80, 20, 80], height: 50, width: 50 } }],
      [30, { model: { content: [30, 40, 80, 40, 80, 90, 30, 90], height: 50, width: 50 } }],
    ]);
    const ownerNodes = new Map<unknown, number>([
      ['a', 20],
      ['b', 30],
      ['mid', 10],
    ]);
    const session = createFakeSession({
      'DOM.getBoxModel': params => {
        const backendNodeId = Number(params?.['backendNodeId']);

        boxBackendIds.push(backendNodeId);

        return boxModels.get(backendNodeId);
      },
      'DOM.getFrameOwner': params => ({
        backendNodeId: ownerNodes.get(params?.['frameId']),
      }),
    });

    const result = await readWithheldFrameBoxes(session, frames, [
      { frameId: 'a', origin: 'https://a.example.com' },
      { frameId: 'b', origin: 'https://b.example.com' },
    ]);

    expect(result).toStrictEqual({
      boxes: [
        { height: 50, left: 20, top: 30, width: 50 },
        { height: 50, left: 30, top: 40, width: 50 },
      ],
    });
    expect(boxBackendIds.filter(backendNodeId => backendNodeId === 10)).toHaveLength(1);
    expect(boxBackendIds.toSorted((left, right) => left - right)).toStrictEqual([10, 20, 30]);
  });

  it('reads owners only for frames in withheld chains', async () => {
    const frames: readonly BrowserAgentFrame[] = [
      { id: 'main', origin: 'https://app.example.com', url: 'https://app.example.com/' },
      {
        id: 'mid',
        origin: 'https://mid.example.com',
        parentId: 'main',
        url: 'https://mid.example.com/',
      },
      {
        id: 'a',
        origin: 'https://a.example.com',
        parentId: 'mid',
        url: 'https://a.example.com/',
      },
      {
        id: 'b',
        origin: 'https://b.example.com',
        parentId: 'mid',
        url: 'https://b.example.com/',
      },
    ];
    const ownerCalls: string[] = [];
    const ownerNodes = new Map<unknown, number>([
      ['a', 20],
      ['mid', 10],
    ]);
    const boxModels = new Map<number, Record<string, unknown>>([
      [10, { model: { content: [10, 20, 110, 20, 110, 120, 10, 120], height: 100, width: 100 } }],
      [20, { model: { content: [20, 30, 70, 30, 70, 80, 20, 80], height: 50, width: 50 } }],
    ]);
    const session = createFakeSession({
      'DOM.getBoxModel': params => boxModels.get(Number(params?.['backendNodeId'])),
      'DOM.getFrameOwner': params => {
        const frameId = String(params?.['frameId']);

        ownerCalls.push(frameId);

        return { backendNodeId: ownerNodes.get(frameId) };
      },
    });

    const result = await readWithheldFrameBoxes(session, frames, [
      { frameId: 'a', origin: 'https://a.example.com' },
    ]);

    expect(result).toStrictEqual({ boxes: [{ height: 50, left: 20, top: 30, width: 50 }] });
    expect(ownerCalls.toSorted()).toStrictEqual(['a', 'mid']);
  });

  it('fails the capture when a withheld box cannot be measured', async () => {
    const session = createFakeSession({
      'DOM.getFrameOwner': () => ({}),
    });

    const boxes = await readWithheldFrameBoxes(session, FRAMES, [
      { frameId: 'f1', origin: 'https://pay.example.com' },
    ]);

    expect(boxes).toHaveProperty('error');
    expect('boxes' in boxes).toBe(false);
  });

  it('masks the axis-aligned bounding box of rotated, scaled, skewed, and flipped withheld frames', async () => {
    const readForModel = (model: Record<string, unknown>) =>
      readWithheldFrameBoxes(
        createFakeSession({
          'DOM.getBoxModel': () => ({ model }),
          'DOM.getFrameOwner': () => ({ backendNodeId: 10 }),
        }),
        FRAMES,
        [{ frameId: 'f1', origin: 'https://pay.example.com' }]
      );

    await expect(
      readForModel({ content: [140, 20, 280, 160, 140, 300, 0, 160], height: 200, width: 200 })
    ).resolves.toStrictEqual({ boxes: [{ height: 280, left: 0, top: 20, width: 280 }] });
    await expect(
      readForModel({ content: [40, 60, 440, 60, 440, 260, 40, 260], height: 100, width: 200 })
    ).resolves.toStrictEqual({ boxes: [{ height: 200, left: 40, top: 60, width: 400 }] });
    await expect(
      readForModel({ content: [40, 60, 240, 60, 300, 260, 100, 260], height: 200, width: 200 })
    ).resolves.toStrictEqual({ boxes: [{ height: 200, left: 40, top: 60, width: 260 }] });
    await expect(
      readForModel({ content: [240, 60, 40, 60, 40, 260, 240, 260], height: 200, width: 200 })
    ).resolves.toStrictEqual({ boxes: [{ height: 200, left: 40, top: 60, width: 200 }] });
  });

  it('fails closed when a withheld frame box-model quad is malformed or non-finite', async () => {
    const readForQuad = (content: readonly number[]) =>
      readWithheldFrameBoxes(
        createFakeSession({
          'DOM.getBoxModel': () => ({ model: { content, height: 100, width: 100 } }),
          'DOM.getFrameOwner': () => ({ backendNodeId: 10 }),
        }),
        FRAMES,
        [{ frameId: 'f1', origin: 'https://pay.example.com' }]
      );

    await expect(readForQuad([10, 20, 110, 20, 110, 120])).resolves.toHaveProperty('error');
    await expect(readForQuad([10, 20, 110, 20, 110, 120, 10, 120, 0, 0])).resolves.toHaveProperty(
      'error'
    );
    await expect(readForQuad([Number.NaN, 20, 110, 20, 110, 120, 10, 120])).resolves.toHaveProperty(
      'error'
    );
    await expect(
      readForQuad([-1e308, 0, 1e308, 0, 1e308, 100, -1e308, 100])
    ).resolves.toHaveProperty('error');
  });

  it('normalizes and clips nested withheld frames inside an out-of-process iframe', async () => {
    const frames: readonly BrowserAgentFrame[] = [
      { id: 'main', origin: 'https://app.example.com', url: 'https://app.example.com/' },
      {
        id: 'mid',
        origin: 'https://mid.example.com',
        parentId: 'main',
        url: 'https://mid.example.com/',
      },
      {
        id: 'inner',
        origin: 'https://mid.example.com',
        parentId: 'mid',
        url: 'https://mid.example.com/inner',
      },
      {
        id: 'leaf',
        origin: 'https://pay.example.com',
        parentId: 'inner',
        url: 'https://pay.example.com/',
      },
    ];
    const childSessions = new Map([['mid', 'child-session-mid']]);
    const session = createFakeSession(
      createSessionScopedBoxHandlers({
        boxModels: new Map<string, Record<string, unknown>>([
          [
            ':10',
            {
              model: { content: [100, 200, 220, 200, 220, 300, 100, 300], height: 100, width: 120 },
            },
          ],
          [
            'child-session-mid:20',
            {
              model: { content: [20, 30, 160, 30, 160, 120, 20, 120], height: 90, width: 140 },
            },
          ],
          [
            'child-session-mid:30',
            {
              model: { content: [40, 50, 130, 50, 130, 110, 40, 110], height: 60, width: 90 },
            },
          ],
        ]),
        layoutMetrics: new Map<string, Record<string, unknown>>([
          [
            'child-session-mid:metrics',
            { cssLayoutViewport: { clientHeight: 100, clientWidth: 120 } },
          ],
        ]),
        owners: new Map<string, number>([
          [':mid', 10],
          ['child-session-mid:inner', 20],
          ['child-session-mid:leaf', 30],
        ]),
      })
    );

    await expect(
      readWithheldFrameBoxes(
        session,
        frames,
        [{ frameId: 'leaf', origin: 'https://pay.example.com' }],
        { childSessions }
      )
    ).resolves.toStrictEqual({
      boxes: [{ height: 50, left: 140, top: 250, width: 80 }],
    });
  });

  it('masks a transformed OOPIF whole when it holds a withheld nested frame', async () => {
    const frames: readonly BrowserAgentFrame[] = [
      { id: 'main', origin: 'https://app.example.com', url: 'https://app.example.com/' },
      {
        id: 'mid',
        origin: 'https://mid.example.com',
        parentId: 'main',
        url: 'https://mid.example.com/',
      },
      {
        id: 'leaf',
        origin: 'https://pay.example.com',
        parentId: 'mid',
        url: 'https://pay.example.com/',
      },
    ];
    const session = createFakeSession(
      createSessionScopedBoxHandlers({
        boxModels: new Map<string, Record<string, unknown>>([
          [
            ':10',
            {
              model: { content: [140, 20, 280, 160, 140, 300, 0, 160], height: 200, width: 200 },
            },
          ],
          [
            'child-session-mid:20',
            {
              model: { content: [10, 10, 50, 10, 50, 50, 10, 50], height: 40, width: 40 },
            },
          ],
        ]),
        layoutMetrics: new Map<string, Record<string, unknown>>([
          [
            'child-session-mid:metrics',
            { cssLayoutViewport: { clientHeight: 200, clientWidth: 200 } },
          ],
        ]),
        owners: new Map<string, number>([
          [':mid', 10],
          ['child-session-mid:leaf', 20],
        ]),
      })
    );

    await expect(
      readWithheldFrameBoxes(
        session,
        frames,
        [{ frameId: 'leaf', origin: 'https://pay.example.com' }],
        { childSessions: new Map([['mid', 'child-session-mid']]) }
      )
    ).resolves.toStrictEqual({
      boxes: [{ height: 280, left: 0, top: 20, width: 280 }],
    });
  });

  it('masks a zoomed or unverified OOPIF whole when it holds a withheld nested frame', async () => {
    const frames: readonly BrowserAgentFrame[] = [
      { id: 'main', origin: 'https://app.example.com', url: 'https://app.example.com/' },
      {
        id: 'mid',
        origin: 'https://mid.example.com',
        parentId: 'main',
        url: 'https://mid.example.com/',
      },
      {
        id: 'leaf',
        origin: 'https://pay.example.com',
        parentId: 'mid',
        url: 'https://pay.example.com/',
      },
    ];
    const childSessions = new Map([['mid', 'child-session-mid']]);
    const createZoomedOopifSession = (
      layoutMetrics: ReadonlyMap<string, Record<string, unknown>>
    ) =>
      createFakeSession(
        createSessionScopedBoxHandlers({
          boxModels: new Map<string, Record<string, unknown>>([
            [
              ':10',
              {
                model: {
                  border: [100, 200, 340, 200, 340, 400, 100, 400],
                  content: [100, 200, 340, 200, 340, 400, 100, 400],
                  height: 200,
                  width: 240,
                },
              },
            ],
            [
              'child-session-mid:20',
              {
                model: { content: [20, 30, 70, 30, 70, 80, 20, 80], height: 50, width: 50 },
              },
            ],
          ]),
          layoutMetrics,
          owners: new Map<string, number>([
            [':mid', 10],
            ['child-session-mid:leaf', 20],
          ]),
        })
      );

    await expect(
      readWithheldFrameBoxes(
        createZoomedOopifSession(
          new Map([
            [
              'child-session-mid:metrics',
              { cssLayoutViewport: { clientHeight: 100, clientWidth: 120 } },
            ],
          ])
        ),
        frames,
        [{ frameId: 'leaf', origin: 'https://pay.example.com' }],
        { childSessions }
      )
    ).resolves.toStrictEqual({
      boxes: [{ height: 200, left: 100, top: 200, width: 240 }],
    });
    await expect(
      readWithheldFrameBoxes(
        createZoomedOopifSession(new Map()),
        frames,
        [{ frameId: 'leaf', origin: 'https://pay.example.com' }],
        { childSessions }
      )
    ).resolves.toStrictEqual({
      boxes: [{ height: 200, left: 100, top: 200, width: 240 }],
    });
  });

  it('derives the device scale from the layout metrics', async () => {
    const session = createFakeSession({
      'Page.getLayoutMetrics': () => ({
        cssLayoutViewport: { clientHeight: 400, clientWidth: 800 },
        cssVisualViewport: { pageX: 12, pageY: 34 },
        layoutViewport: { clientHeight: 800, clientWidth: 1600 },
      }),
    });

    await expect(readAgentScreenshotGeometry(session)).resolves.toStrictEqual({
      scale: 2,
      scroll: offsetOf(12, 34),
      viewport: { height: 400, width: 800 },
    });
    expect(screenshotScale({ imageWidth: undefined, layoutWidth: 800 })).toBe(1);
  });

  it('has no CSS viewport to clip when the metrics carry none', async () => {
    const session = createFakeSession({
      'Page.getLayoutMetrics': () => ({
        cssLayoutViewport: { clientWidth: 800 },
        cssVisualViewport: { pageX: 12, pageY: 34 },
        layoutViewport: { clientWidth: 1600 },
      }),
    });

    await expect(readAgentScreenshotGeometry(session)).resolves.toStrictEqual({
      scale: 2,
      scroll: offsetOf(12, 34),
      viewport: undefined,
    });
  });
});

describe('sensitive field masking', () => {
  const probePayload = JSON.stringify({
    // prettier-ignore
    boxes: [{ height: 20, width: 120, 'x': 30, 'y': 40 }],
    scrollX: 5,
    scrollY: 7,
  });

  it('translates a password field box into viewport coordinates', async () => {
    const session = createFakeSession({
      'DOM.getFrameOwner': () => ({ backendNodeId: 10 }),
      'Page.createIsolatedWorld': () => ({ executionContextId: 9 }),
      'Runtime.evaluate': () => ({ result: { value: probePayload } }),
    });

    await expect(
      readSensitiveFieldBoxes(session, FRAMES, ['https://app.example.com'], {
        offset: offsetOf(-1, -2),
      })
    ).resolves.toStrictEqual({ boxes: [{ height: 20, left: 29, top: 38, width: 120 }] });
  });

  it('adds the iframe origin for a field inside a readable frame', async () => {
    const session = createFakeSession({
      'DOM.getBoxModel': () => ({
        model: { content: [40, 60, 240, 60, 240, 260, 40, 260], height: 200, width: 200 },
      }),
      'DOM.getFrameOwner': () => ({ backendNodeId: 10 }),
      'Page.createIsolatedWorld': () => ({ executionContextId: 9 }),
      'Runtime.evaluate': () => ({ result: { value: probePayload } }),
    });

    const result = await readSensitiveFieldBoxes(session, FRAMES, [
      'https://app.example.com',
      'https://pay.example.com',
    ]);

    // The main frame's field stays in root-viewport coordinates; the child frame's adds the iframe's content origin.
    expect(result).toStrictEqual({
      boxes: [
        { height: 20, left: 30, top: 40, width: 120 },
        { height: 20, left: 70, top: 100, width: 120 },
      ],
    });
  });

  it('refuses the capture when a field frame cannot be measured', async () => {
    const session = createFakeSession({
      'DOM.getFrameOwner': () => ({}),
      'Page.createIsolatedWorld': () => ({ executionContextId: 9 }),
      'Runtime.evaluate': () => ({ result: { value: probePayload } }),
    });

    const result = await readSensitiveFieldBoxes(session, FRAMES, [
      'https://app.example.com',
      'https://pay.example.com',
    ]);

    expect(result).toHaveProperty('error');
  });

  it('still refuses a readable frame whose ancestor is unknown when it has no fields', async () => {
    const frames: readonly BrowserAgentFrame[] = [
      { id: 'main', origin: 'https://app.example.com', url: 'https://app.example.com/' },
      {
        id: 'orphan',
        origin: 'https://pay.example.com',
        parentId: 'missing',
        url: 'https://pay.example.com/',
      },
    ];
    const session = createFakeSession({
      'Page.createIsolatedWorld': () => ({ executionContextId: 9 }),
      'Runtime.evaluate': () => ({
        result: { value: JSON.stringify({ boxes: [], scrollX: 0, scrollY: 0 }) },
      }),
    });

    const result = await readSensitiveFieldBoxes(session, frames, [
      'https://app.example.com',
      'https://pay.example.com',
    ]);

    expect(result).toHaveProperty('error');
  });

  const NESTED_FRAMES: readonly BrowserAgentFrame[] = [
    { id: 'main', origin: 'https://app.example.com', url: 'https://app.example.com/' },
    {
      id: 'mid',
      origin: 'https://mid.example.com',
      parentId: 'main',
      url: 'https://mid.example.com/',
    },
    {
      id: 'a',
      origin: 'https://a.example.com',
      parentId: 'mid',
      url: 'https://a.example.com/',
    },
    {
      id: 'b',
      origin: 'https://b.example.com',
      parentId: 'mid',
      url: 'https://b.example.com/',
    },
  ];
  const NESTED_ORIGINS = [
    'https://app.example.com',
    'https://mid.example.com',
    'https://a.example.com',
    'https://b.example.com',
  ];
  const NESTED_OWNER_NODES = new Map<unknown, number>([
    ['mid', 10],
    ['a', 20],
    ['b', 30],
  ]);
  const NESTED_BOX_MODELS = new Map<number, Record<string, unknown>>([
    [10, { model: { content: [10, 20, 110, 20, 110, 120, 10, 120], height: 100, width: 100 } }],
    [20, { model: { content: [20, 30, 70, 30, 70, 80, 20, 80], height: 50, width: 50 } }],
    [30, { model: { content: [30, 40, 80, 40, 80, 90, 30, 90], height: 50, width: 50 } }],
  ]);
  const NESTED_FIELD_BOXES = [
    { height: 20, left: 30, top: 40, width: 120 },
    { height: 20, left: 40, top: 60, width: 70 },
    { height: 10, left: 50, top: 70, width: 20 },
    { height: 10, left: 60, top: 80, width: 20 },
  ];

  const nestedHandlers = (): Record<string, CdpHandler> => ({
    'DOM.getBoxModel': params => NESTED_BOX_MODELS.get(Number(params?.['backendNodeId'])),
    'DOM.getFrameOwner': params => ({
      backendNodeId: NESTED_OWNER_NODES.get(params?.['frameId']),
    }),
    'Page.createIsolatedWorld': () => ({ executionContextId: 9 }),
    'Runtime.evaluate': () => ({ result: { value: probePayload } }),
  });

  it('deduplicates ancestor boxes and reads owners only for readable chains', async () => {
    const ownerCalls: string[] = [];
    const boxCalls: number[] = [];
    const session = createFakeSession({
      ...nestedHandlers(),
      'DOM.getBoxModel': params => {
        const backendNodeId = Number(params?.['backendNodeId']);

        boxCalls.push(backendNodeId);

        return NESTED_BOX_MODELS.get(backendNodeId);
      },
      'DOM.getFrameOwner': params => {
        const frameId = String(params?.['frameId']);

        ownerCalls.push(frameId);

        return { backendNodeId: NESTED_OWNER_NODES.get(frameId) };
      },
    });

    const result = await readSensitiveFieldBoxes(session, NESTED_FRAMES, NESTED_ORIGINS);

    expect(result).toStrictEqual({ boxes: NESTED_FIELD_BOXES });
    expect(ownerCalls.toSorted()).toStrictEqual(['a', 'b', 'mid']);
    expect(boxCalls.toSorted((left, right) => left - right)).toStrictEqual([10, 20, 30]);
    expect(boxCalls.filter(backendNodeId => backendNodeId === 10)).toHaveLength(1);
  });

  it('awaits frame probes before reading ancestor boxes', async () => {
    const base = createFakeSession(nestedHandlers());
    const boxCalls: number[] = [];
    let probeCalls = 0;
    const gated = createGatedSession(base, {
      onBox: backendNodeId => {
        boxCalls.push(backendNodeId);
      },
      onProbe: () => {
        probeCalls += 1;
      },
    });

    const pending = readSensitiveFieldBoxes(gated.session, NESTED_FRAMES, NESTED_ORIGINS);

    await flushEventLoop();
    const beforeRelease = {
      boxCalls: boxCalls.toSorted((left, right) => left - right),
      probeCalls,
    };

    gated.release();

    await expect(pending).resolves.toStrictEqual({ boxes: NESTED_FIELD_BOXES });
    expect(beforeRelease).toStrictEqual({
      boxCalls: [],
      probeCalls: NESTED_FRAMES.length,
    });
  });

  it('skips owner and box queries for frames without sensitive fields', async () => {
    const ownerCalls: string[] = [];
    const boxCalls: number[] = [];
    const emptyPayload = JSON.stringify({ boxes: [], scrollX: 0, scrollY: 0 });
    const contextByFrame = new Map<unknown, number>([
      ['main', 1],
      ['mid', 2],
      ['a', 3],
      ['b', 4],
    ]);
    const payloadByContext = new Map<number, string>([
      [1, emptyPayload],
      [2, emptyPayload],
      [3, probePayload],
      [4, emptyPayload],
    ]);
    const ownerNodes = new Map<unknown, number>([
      ['mid', 10],
      ['a', 20],
    ]);
    const session = createFakeSession({
      'DOM.getBoxModel': params => {
        const backendNodeId = Number(params?.['backendNodeId']);

        boxCalls.push(backendNodeId);

        return NESTED_BOX_MODELS.get(backendNodeId);
      },
      'DOM.getFrameOwner': params => {
        const frameId = String(params?.['frameId']);

        ownerCalls.push(frameId);

        return { backendNodeId: ownerNodes.get(frameId) };
      },
      'Page.createIsolatedWorld': params => ({
        executionContextId: contextByFrame.get(String(params?.['frameId'])),
      }),
      'Runtime.evaluate': params => ({
        result: { value: payloadByContext.get(Number(params?.['contextId'])) },
      }),
    });

    const result = await readSensitiveFieldBoxes(session, NESTED_FRAMES, NESTED_ORIGINS);

    expect(result).toStrictEqual({
      boxes: [{ height: 10, left: 50, top: 70, width: 20 }],
    });
    expect(ownerCalls.toSorted()).toStrictEqual(['a', 'mid']);
    expect(boxCalls.toSorted((left, right) => left - right)).toStrictEqual([10, 20]);
  });

  it('keeps a sensitive field masked inside a scrolled readable iframe', async () => {
    const scrolledPayload = JSON.stringify({
      // prettier-ignore
      boxes: [{ height: 24, width: 100, 'x': 20, 'y': 50 }],
      scrollX: 150,
      scrollY: 200,
    });
    const session = createFakeSession({
      'DOM.getBoxModel': () => ({
        model: { content: [40, 100, 240, 100, 240, 300, 40, 300], height: 200, width: 200 },
      }),
      'DOM.getFrameOwner': () => ({ backendNodeId: 10 }),
      'Page.createIsolatedWorld': () => ({ executionContextId: 9 }),
      'Runtime.evaluate': () => ({ result: { value: scrolledPayload } }),
    });

    await expect(
      readSensitiveFieldBoxes(session, FRAMES, ['https://pay.example.com'])
    ).resolves.toStrictEqual({
      boxes: [{ height: 24, left: 60, top: 150, width: 100 }],
    });
  });

  it('masks the full AABB of a rotated, scaled, or flipped readable frame with a sensitive field', async () => {
    const fieldPayload = JSON.stringify({
      // prettier-ignore
      boxes: [{ height: 20, width: 80, 'x': 10, 'y': 20 }],
      scrollX: 0,
      scrollY: 0,
    });
    const readForModel = (model: Record<string, unknown>, payload = fieldPayload) =>
      readSensitiveFieldBoxes(
        createFakeSession({
          'DOM.getBoxModel': () => ({ model }),
          'DOM.getFrameOwner': () => ({ backendNodeId: 10 }),
          'Page.createIsolatedWorld': () => ({ executionContextId: 9 }),
          'Runtime.evaluate': () => ({ result: { value: payload } }),
        }),
        FRAMES,
        ['https://pay.example.com']
      );

    await expect(
      readForModel({ content: [140, 20, 280, 160, 140, 300, 0, 160], height: 200, width: 200 })
    ).resolves.toStrictEqual({ boxes: [{ height: 280, left: 0, top: 20, width: 280 }] });
    await expect(
      readForModel({ content: [40, 60, 440, 60, 440, 260, 40, 260], height: 100, width: 200 })
    ).resolves.toStrictEqual({ boxes: [{ height: 200, left: 40, top: 60, width: 400 }] });
    await expect(
      readForModel({ content: [240, 60, 40, 60, 40, 260, 240, 260], height: 200, width: 200 })
    ).resolves.toStrictEqual({ boxes: [{ height: 200, left: 40, top: 60, width: 200 }] });
    await expect(
      readForModel(
        { content: [140, 20, 280, 160, 140, 300, 0, 160], height: 200, width: 200 },
        JSON.stringify({ boxes: [], scrollX: 0, scrollY: 0 })
      )
    ).resolves.toStrictEqual({ boxes: [] });
  });

  it('keeps exact field masks for an untransformed iframe whose border quad matches model dimensions', async () => {
    const fieldPayload = JSON.stringify({
      // prettier-ignore
      boxes: [{ height: 20, width: 80, 'x': 10, 'y': 20 }],
      scrollX: 0,
      scrollY: 0,
    });
    const session = createFakeSession({
      'DOM.getBoxModel': () => ({
        model: {
          border: [40, 60, 248, 60, 248, 268, 40, 268],
          content: [44, 64, 244, 64, 244, 264, 44, 264],
          height: 208,
          width: 208,
        },
      }),
      'DOM.getFrameOwner': () => ({ backendNodeId: 10 }),
      'Page.createIsolatedWorld': () => ({ executionContextId: 9 }),
      'Runtime.evaluate': () => ({ result: { value: fieldPayload } }),
    });

    await expect(
      readSensitiveFieldBoxes(session, FRAMES, ['https://pay.example.com'])
    ).resolves.toStrictEqual({
      boxes: [{ height: 20, left: 54, top: 84, width: 80 }],
    });
  });

  it('fails closed on subtle sub-pixel scale transforms while keeping rounding ties exact', async () => {
    const fieldPayload = JSON.stringify({
      // prettier-ignore
      boxes: [{ height: 20, width: 80, 'x': 10, 'y': 20 }],
      scrollX: 0,
      scrollY: 0,
    });
    const readForModel = (model: Record<string, unknown>) =>
      readSensitiveFieldBoxes(
        createFakeSession({
          'DOM.getBoxModel': () => ({ model }),
          'DOM.getFrameOwner': () => ({ backendNodeId: 10 }),
          'Page.createIsolatedWorld': () => ({ executionContextId: 9 }),
          'Runtime.evaluate': () => ({ result: { value: fieldPayload } }),
        }),
        FRAMES,
        ['https://pay.example.com']
      );

    await expect(
      readForModel({ content: [0, 0, 200, 0, 200, 1001, 0, 1001], height: 1000, width: 200 })
    ).resolves.toStrictEqual({ boxes: [{ height: 1001, left: 0, top: 0, width: 200 }] });
    await expect(
      readForModel({ content: [40, 60, 240.4, 60, 240.4, 260, 40, 260], height: 200, width: 200 })
    ).resolves.toStrictEqual({ boxes: [{ height: 20, left: 50, top: 80, width: 80 }] });
  });

  it('masks the full AABB when CSS zoom scales a readable iframe or its ancestor', async () => {
    const readWithViewport = (
      model: Record<string, unknown>,
      viewport: { readonly height: number; readonly width: number }
    ) =>
      readSensitiveFieldBoxes(
        createFakeSession({
          'DOM.getBoxModel': () => ({ model }),
          'DOM.getFrameOwner': () => ({ backendNodeId: 10 }),
          'Page.createIsolatedWorld': () => ({ executionContextId: 9 }),
          'Runtime.evaluate': () => ({
            result: {
              value: JSON.stringify({
                // prettier-ignore
                boxes: [{ height: 20, width: 80, 'x': 10, 'y': 20 }],
                scrollX: 0,
                scrollY: 0,
                viewport,
              }),
            },
          }),
        }),
        FRAMES,
        ['https://pay.example.com']
      );

    await expect(
      readWithViewport(
        {
          border: [40, 60, 440, 60, 440, 260, 40, 260],
          content: [40, 60, 440, 60, 440, 260, 40, 260],
          height: 200,
          width: 400,
        },
        { height: 100, width: 200 }
      )
    ).resolves.toStrictEqual({ boxes: [{ height: 200, left: 40, top: 60, width: 400 }] });
    await expect(
      readWithViewport(
        {
          border: [0, 0, 200, 0, 200, 1001, 0, 1001],
          content: [0, 0, 200, 0, 200, 1001, 0, 1001],
          height: 1001,
          width: 200,
        },
        { height: 1000, width: 200 }
      )
    ).resolves.toStrictEqual({ boxes: [{ height: 1001, left: 0, top: 0, width: 200 }] });
    await expect(
      readWithViewport(
        {
          border: [40, 60, 440, 60, 440, 260, 40, 260],
          content: [40, 60, 440, 60, 440, 260, 40, 260],
          height: 200,
          width: 400,
        },
        { height: 200, width: 400 }
      )
    ).resolves.toStrictEqual({ boxes: [{ height: 20, left: 50, top: 80, width: 80 }] });
  });

  it('translates nested sensitive fields from root-viewport owner boxes and clips to the ancestor chain', async () => {
    const frames: readonly BrowserAgentFrame[] = [
      { id: 'main', origin: 'https://app.example.com', url: 'https://app.example.com/' },
      {
        id: 'mid',
        origin: 'https://mid.example.com',
        parentId: 'main',
        url: 'https://mid.example.com/',
      },
      {
        id: 'inner',
        origin: 'https://pay.example.com',
        parentId: 'mid',
        url: 'https://pay.example.com/',
      },
    ];
    const innerFields = JSON.stringify({
      boxes: [
        // prettier-ignore
        { height: 5, width: 10, 'x': 5, 'y': 0 },
        // prettier-ignore
        { height: 20, width: 40, 'x': 10, 'y': 5 },
        // prettier-ignore
        { height: 30, width: 50, 'x': 110, 'y': 95 },
      ],
      scrollX: 0,
      scrollY: 0,
    });
    const boxModels = new Map<number, Record<string, unknown>>([
      [
        10,
        {
          model: { content: [100, 100, 220, 100, 220, 200, 100, 200], height: 100, width: 120 },
        },
      ],
      [20, { model: { content: [80, 90, 240, 90, 240, 220, 80, 220], height: 130, width: 160 } }],
    ]);
    const ownerNodes = new Map<unknown, number>([
      ['inner', 20],
      ['mid', 10],
    ]);
    const session = createFakeSession({
      'DOM.getBoxModel': params => boxModels.get(Number(params?.['backendNodeId'])),
      'DOM.getFrameOwner': params => ({ backendNodeId: ownerNodes.get(params?.['frameId']) }),
      'Page.createIsolatedWorld': () => ({ executionContextId: 9 }),
      'Runtime.evaluate': () => ({ result: { value: innerFields } }),
    });

    await expect(
      readWithheldFrameBoxes(session, frames, [
        { frameId: 'inner', origin: 'https://pay.example.com' },
      ])
    ).resolves.toStrictEqual({
      boxes: [{ height: 100, left: 100, top: 100, width: 120 }],
    });
    await expect(
      readSensitiveFieldBoxes(session, frames, ['https://pay.example.com'])
    ).resolves.toStrictEqual({
      boxes: [
        { height: 15, left: 100, top: 100, width: 30 },
        { height: 15, left: 190, top: 185, width: 30 },
      ],
    });
  });

  it('normalizes and clips nested sensitive fields inside an out-of-process iframe', async () => {
    const frames: readonly BrowserAgentFrame[] = [
      { id: 'main', origin: 'https://app.example.com', url: 'https://app.example.com/' },
      {
        id: 'mid',
        origin: 'https://mid.example.com',
        parentId: 'main',
        url: 'https://mid.example.com/',
      },
      {
        id: 'inner',
        origin: 'https://pay.example.com',
        parentId: 'mid',
        url: 'https://pay.example.com/',
      },
    ];
    const childSessions = new Map([['mid', 'child-session-mid']]);
    const probeSessions: (string | undefined)[] = [];
    const evaluateSessions: (string | undefined)[] = [];
    const innerFields = JSON.stringify({
      // prettier-ignore
      boxes: [{ height: 20, width: 110, 'x': 10, 'y': 15 }],
      scrollX: 0,
      scrollY: 0,
    });
    const createOopifFieldSession = (midModel: Record<string, unknown>) =>
      createFakeSession({
        ...createSessionScopedBoxHandlers({
          boxModels: new Map<string, Record<string, unknown>>([
            [':10', { model: midModel }],
            [
              'child-session-mid:20',
              {
                model: { content: [20, 30, 160, 30, 160, 120, 20, 120], height: 90, width: 140 },
              },
            ],
          ]),
          layoutMetrics: new Map<string, Record<string, unknown>>([
            [
              'child-session-mid:metrics',
              { cssLayoutViewport: { clientHeight: 100, clientWidth: 120 } },
            ],
          ]),
          owners: new Map<string, number>([
            [':mid', 10],
            ['child-session-mid:inner', 20],
          ]),
        }),
        'Page.createIsolatedWorld': (_params, sessionId) => {
          probeSessions.push(sessionId);

          return { executionContextId: 9 };
        },
        'Runtime.evaluate': (_params, sessionId) => {
          evaluateSessions.push(sessionId);

          return { result: { value: innerFields } };
        },
      });

    await expect(
      readSensitiveFieldBoxes(
        createOopifFieldSession({
          content: [100, 200, 220, 200, 220, 300, 100, 300],
          height: 100,
          width: 120,
        }),
        frames,
        ['https://pay.example.com'],
        { childSessions }
      )
    ).resolves.toStrictEqual({
      boxes: [{ height: 20, left: 130, top: 245, width: 90 }],
    });
    await expect(
      readSensitiveFieldBoxes(
        createOopifFieldSession({
          content: [140, 20, 280, 160, 140, 300, 0, 160],
          height: 200,
          width: 200,
        }),
        frames,
        ['https://pay.example.com'],
        { childSessions }
      )
    ).resolves.toStrictEqual({
      boxes: [{ height: 280, left: 0, top: 20, width: 280 }],
    });
    expect(probeSessions).toStrictEqual(['child-session-mid', 'child-session-mid']);
    expect(evaluateSessions).toStrictEqual(['child-session-mid', 'child-session-mid']);
  });

  it('fails closed when a readable frame box-model quad is malformed', async () => {
    const session = createFakeSession({
      'DOM.getBoxModel': () => ({
        model: {
          content: [Number.POSITIVE_INFINITY, 0, 100, 0, 100, 100, 0, 100],
          height: 100,
          width: 100,
        },
      }),
      'DOM.getFrameOwner': () => ({ backendNodeId: 10 }),
      'Page.createIsolatedWorld': () => ({ executionContextId: 9 }),
      'Runtime.evaluate': () => ({ result: { value: probePayload } }),
    });

    await expect(
      readSensitiveFieldBoxes(session, FRAMES, ['https://pay.example.com'])
    ).resolves.toHaveProperty('error');
  });
});

describe('console and network filtering', () => {
  const mainOnlyFrames = [
    { id: 'main', origin: 'https://app.example.com', url: 'https://app.example.com/dashboard' },
  ];
  const messages: readonly BrowserConsoleMessage[] = [
    { level: 'error', text: 'from frame', url: 'https://pay.example.com/widget.js' },
    { frameId: 'f1', level: 'log', text: 'attributed to frame', url: 'about:blank' },
    {
      frameId: 'detached',
      level: 'log',
      text: 'from detached frame',
      url: 'https://app.example.com/app.js',
    },
    {
      frameId: 'main',
      level: 'log',
      text: 'from main context',
      url: 'https://cdn.example.com/lib.js',
    },
    { level: 'log', text: 'from page', url: 'https://app.example.com/app.js' },
    {
      frameUnknown: true,
      level: 'error',
      text: 'from page or a frame that is gone',
      url: 'https://app.example.com/app.js',
    },
    { level: 'log', text: 'no source' },
  ];

  it('admits only console entries from active readable frames and fails closed on detached or unknown frames', () => {
    expect(
      filterAgentConsoleMessages(messages, mainOnlyFrames).map(message => message.text)
    ).toStrictEqual(['from main context', 'from page']);
    expect(filterAgentConsoleMessages(messages, [])).toStrictEqual([]);
  });

  it('admits only network requests from active readable frames and drops detached, withheld, or unattributed records', () => {
    const requests = [
      { frameId: 'f1', requestId: '1', url: 'https://pay.example.com/charge' },
      { frameId: 'main', requestId: '2', url: 'https://app.example.com/app.js' },
      { requestId: '3', url: 'https://cdn.example.com/x.js' },
      { frameId: 'detached', requestId: '4', url: 'https://pay.example.com/leaked' },
    ];

    expect(
      filterAgentNetworkRequests(requests, mainOnlyFrames).map(request => request.requestId)
    ).toStrictEqual(['2']);
    expect(filterAgentNetworkRequests(requests, [])).toStrictEqual([]);
  });
});

/*
 * An out-of-process iframe: Chrome leaves it out of `Page.getFrameTree`, so the
 * tab learns it only from `Target.attachedToTarget` and reads it through a
 * flattened child session. The shapes below mirror a real cross-site frame:
 * the parent's AX tree carries the iframe owner node without children, and the
 * child session reports the frame's own document and its parent frame id.
 */
const OOPIF_ID = 'oopif-1';
const OOPIF_ORIGIN = 'http://127.0.0.2:5555';
const OOPIF_SESSION = 'child-session-1';

const OOPIF_MAIN_TREE = {
  nodes: [
    { backendDOMNodeId: 1, childIds: ['2', '4'], nodeId: '1', role: { value: 'RootWebArea' } },
    { backendDOMNodeId: 2, name: { value: 'Submit' }, nodeId: '2', role: { value: 'button' } },
    { backendDOMNodeId: 5, childIds: [], nodeId: '4', role: { value: 'Iframe' } },
  ],
};

const OOPIF_CHILD_TREE = {
  nodes: [
    { childIds: ['2'], nodeId: '1', role: { value: 'RootWebArea' } },
    {
      backendDOMNodeId: 51,
      name: { value: 'oopif marker-9' },
      nodeId: '2',
      role: { value: 'StaticText' },
    },
  ],
};

/** A tab whose frame tree holds only the main frame, plus one auto-attached OOPIF. */
const oopifSession = (
  overrides: Record<string, CdpHandler> = {},
  childFrames:
    | ReadonlyMap<string, { readonly sessionId: string; readonly url: string }>
    | undefined = new Map([[OOPIF_ID, { sessionId: OOPIF_SESSION, url: `${OOPIF_ORIGIN}/frame` }]]),
  brokenChildSession = false
): FakeSession =>
  createFakeSession(
    {
      'Accessibility.getFullAXTree': (_params, sessionId) =>
        sessionId === OOPIF_SESSION ? OOPIF_CHILD_TREE : OOPIF_MAIN_TREE,
      'DOM.getBoxModel': params =>
        params?.['backendNodeId'] === 5
          ? { model: { content: [40, 120, 440, 120, 440, 320, 40, 320], height: 200, width: 400 } }
          : { model: { content: [0, 0, 10, 0, 10, 10, 0, 10], height: 10, width: 10 } },
      'DOM.getFrameOwner': params => (params?.['frameId'] === OOPIF_ID ? { backendNodeId: 5 } : {}),
      'Page.createIsolatedWorld': () => ({ executionContextId: 7 }),
      'Page.getFrameTree': (_params, sessionId) =>
        sessionId === OOPIF_SESSION
          ? {
              frameTree: {
                frame: { id: OOPIF_ID, parentId: 'main', url: `${OOPIF_ORIGIN}/frame` },
              },
            }
          : {
              frameTree: {
                frame: {
                  id: 'main',
                  securityOrigin: 'http://127.0.0.1:4444',
                  url: 'http://127.0.0.1:4444/',
                },
              },
            },
      'Runtime.evaluate': () => ({ result: { value: '{"hidden":[],"values":[]}' } }),
      ...overrides,
    },
    childFrames,
    brokenChildSession
  );

const MAIN_ORIGIN = 'http://127.0.0.1:4444';

describe('out-of-process iframes', () => {
  it('keeps the main frame’s nodes and emits the withheld line for a frame the frame tree omits', async () => {
    const capture = await captureAgentAriaSnapshot(oopifSession(), {
      readableOrigins: [MAIN_ORIGIN],
    });

    expect(capture.text).toContain('- button "Submit" [ref=e2]');
    expect(capture.text).toContain(`- iframe [ref=e5] [origin withheld: ${OOPIF_ORIGIN}]`);
    expect(capture.text).not.toContain('oopif marker-9');
    expect(capture.withheldFrames).toStrictEqual([OOPIF_ORIGIN]);
  });

  it('reads the frame origin from the child session when the attach predates its document', async () => {
    // A target attaches while the frame is still blank, which is what a tab opened before its page loads reports.
    // The origin must come from the frame's own tree, not from the attach event.
    const session = oopifSession(
      {},
      new Map([[OOPIF_ID, { sessionId: OOPIF_SESSION, url: 'about:blank' }]])
    );

    const withheld = await captureAgentAriaSnapshot(session, { readableOrigins: [MAIN_ORIGIN] });

    expect(withheld.text).toContain(`[origin withheld: ${OOPIF_ORIGIN}]`);
    expect(withheld.withheldFrames).toStrictEqual([OOPIF_ORIGIN]);

    const granted = await captureAgentAriaSnapshot(
      oopifSession({}, new Map([[OOPIF_ID, { sessionId: OOPIF_SESSION, url: 'about:blank' }]])),
      { readableOrigins: [MAIN_ORIGIN, OOPIF_ORIGIN] }
    );

    expect(granted.text).toContain('- text: oopif marker-9');
    expect(granted.withheldFrames).toStrictEqual([]);
  });

  it('splices the child session’s tree in when the frame origin is granted', async () => {
    const capture = await captureAgentAriaSnapshot(oopifSession(), {
      readableOrigins: [MAIN_ORIGIN, OOPIF_ORIGIN],
    });

    expect(capture.text).toContain('- text: oopif marker-9');
    expect(capture.text).not.toContain('origin withheld');
    expect(capture.withheldFrames).toStrictEqual([]);
  });

  it('renders a targeted, granted OOPIF through its child session', async () => {
    const capture = await captureAgentAriaSnapshot(
      oopifSession(),
      { readableOrigins: [MAIN_ORIGIN, OOPIF_ORIGIN] },
      { rootFrameId: OOPIF_ID }
    );

    expect(capture.text).toContain('- text: oopif marker-9');
    expect(capture.text).not.toContain('Submit');
  });

  it('masks the owner box of an OOPIF the frame tree omits', async () => {
    const session = oopifSession();
    const inventory = await readAgentFrames(session);
    const withheld = withheldFramesOf(inventory.frames, [MAIN_ORIGIN]);

    expect(withheld).toStrictEqual([{ frameId: OOPIF_ID, origin: OOPIF_ORIGIN }]);

    const boxes = await readWithheldFrameBoxes(session, inventory.frames, withheld);

    expect(boxes).toStrictEqual({ boxes: [{ height: 200, left: 40, top: 120, width: 400 }] });
  });

  it('still withholds and masks when the child session cannot be read', async () => {
    const session = oopifSession({}, undefined, true);

    const capture = await captureAgentAriaSnapshot(session, {
      readableOrigins: [MAIN_ORIGIN, OOPIF_ORIGIN],
    });

    // A frame whose session is broken is treated as unreadable, never as empty.
    expect(capture.text).toContain('- button "Submit" [ref=e2]');
    expect(capture.text).toContain(`[origin withheld: ${OOPIF_ORIGIN}]`);

    const inventory = await readAgentFrames(session);
    const withheld = withheldFramesOf(inventory.frames, [MAIN_ORIGIN]);
    const boxes = await readWithheldFrameBoxes(session, inventory.frames, withheld);

    expect(boxes).toStrictEqual({ boxes: [{ height: 200, left: 40, top: 120, width: 400 }] });
  });

  it('renders the tab’s own tree when the frame tree call fails', async () => {
    const capture = await captureAgentAriaSnapshot(
      createFakeSession({
        'Accessibility.getFullAXTree': () => OOPIF_MAIN_TREE,
        'Page.createIsolatedWorld': () => ({ executionContextId: 7 }),
        'Page.getFrameTree': () => {
          throw new Error('Target closed.');
        },
        'Runtime.evaluate': () => ({ result: { value: '{"hidden":[],"values":[]}' } }),
      }),
      { readableOrigins: [MAIN_ORIGIN] }
    );

    expect(capture.text).toContain('- button "Submit" [ref=e2]');
    expect(capture.text).not.toContain('origin withheld');
  });

  it('withholds a frame whose child session is unknown and still keeps the owner box measurable', async () => {
    // No auto-attach record means the frame is invisible to the tab, exactly as when only the frame tree is read.
    const session = oopifSession({}, new Map());

    const inventory = await readAgentFrames(session);

    expect(inventory.frames).toStrictEqual([
      { id: 'main', origin: MAIN_ORIGIN, url: `${MAIN_ORIGIN}/` },
    ]);
  });

  it('discovers same-process subframes hosted inside an out-of-process iframe', async () => {
    const frameTrees = new Map<string, Record<string, unknown>>([
      [
        ':tree',
        {
          frameTree: {
            frame: {
              id: 'main',
              securityOrigin: MAIN_ORIGIN,
              url: `${MAIN_ORIGIN}/`,
            },
          },
        },
      ],
      [
        `${OOPIF_SESSION}:tree`,
        {
          frameTree: {
            childFrames: [
              {
                childFrames: [
                  {
                    frame: {
                      id: 'oopif-leaf',
                      parentId: 'oopif-inner',
                      url: `${OOPIF_ORIGIN}/leaf`,
                    },
                  },
                ],
                frame: {
                  id: 'oopif-inner',
                  parentId: OOPIF_ID,
                  url: `${OOPIF_ORIGIN}/inner`,
                },
              },
            ],
            frame: { id: OOPIF_ID, parentId: 'main', url: `${OOPIF_ORIGIN}/frame` },
          },
        },
      ],
    ]);
    const session = oopifSession({
      'Page.getFrameTree': (_params, sessionId) =>
        frameTrees.get(sessionScopedKey(sessionId, 'tree')),
    });

    const inventory = await readAgentFrames(session);

    expect(inventory.frames).toStrictEqual([
      { id: 'main', origin: MAIN_ORIGIN, url: `${MAIN_ORIGIN}/` },
      { id: OOPIF_ID, origin: OOPIF_ORIGIN, parentId: 'main', url: `${OOPIF_ORIGIN}/frame` },
      {
        id: 'oopif-inner',
        origin: OOPIF_ORIGIN,
        parentId: OOPIF_ID,
        url: `${OOPIF_ORIGIN}/inner`,
      },
      {
        id: 'oopif-leaf',
        origin: OOPIF_ORIGIN,
        parentId: 'oopif-inner',
        url: `${OOPIF_ORIGIN}/leaf`,
      },
    ]);
    expect([...inventory.childSessions.entries()]).toStrictEqual([[OOPIF_ID, OOPIF_SESSION]]);
  });

  it('routes Accessibility.getFullAXTree with frameId and snapshot probes through the enclosing OOPIF session for nested subframes', async () => {
    const axCalls: {
      readonly params: Record<string, unknown> | undefined;
      readonly sessionId: string | undefined;
    }[] = [];
    const probeWorldCalls: {
      readonly frameId: unknown;
      readonly sessionId: string | undefined;
    }[] = [];
    const frameTrees = new Map<string, Record<string, unknown>>([
      [
        ':tree',
        {
          frameTree: {
            frame: {
              id: 'main',
              securityOrigin: MAIN_ORIGIN,
              url: `${MAIN_ORIGIN}/`,
            },
          },
        },
      ],
      [
        `${OOPIF_SESSION}:tree`,
        {
          frameTree: {
            childFrames: [
              {
                frame: {
                  id: 'oopif-inner',
                  parentId: OOPIF_ID,
                  url: `${OOPIF_ORIGIN}/inner`,
                },
              },
            ],
            frame: { id: OOPIF_ID, parentId: 'main', url: `${OOPIF_ORIGIN}/frame` },
          },
        },
      ],
    ]);
    const oopifTreeWithChild = {
      nodes: [
        { childIds: ['2', '3'], nodeId: '1', role: { value: 'RootWebArea' } },
        {
          backendDOMNodeId: 51,
          name: { value: 'oopif marker-9' },
          nodeId: '2',
          role: { value: 'StaticText' },
        },
        { backendDOMNodeId: 60, childIds: [], nodeId: '3', role: { value: 'Iframe' } },
      ],
    };
    const axTrees = new Map<string, Record<string, unknown>>([
      [':main', OOPIF_MAIN_TREE],
      [`${OOPIF_SESSION}:undefined`, oopifTreeWithChild],
      [
        `${OOPIF_SESSION}:oopif-inner`,
        {
          nodes: [
            { childIds: ['2'], nodeId: '1', role: { value: 'RootWebArea' } },
            {
              backendDOMNodeId: 61,
              name: { value: 'nested subframe text' },
              nodeId: '2',
              role: { value: 'StaticText' },
            },
          ],
        },
      ],
    ]);
    const owners = new Map<string, number>([
      [`:${OOPIF_ID}`, 5],
      [`${OOPIF_SESSION}:oopif-inner`, 60],
    ]);
    const session = oopifSession({
      'Accessibility.getFullAXTree': (params, sessionId) => {
        axCalls.push({ params, sessionId });

        return axTrees.get(sessionScopedKey(sessionId, String(params?.['frameId'])));
      },
      'DOM.getFrameOwner': (params, sessionId) => ({
        backendNodeId: owners.get(sessionScopedKey(sessionId, String(params?.['frameId']))),
      }),
      'Page.createIsolatedWorld': (params, sessionId) => {
        probeWorldCalls.push({ frameId: params?.['frameId'], sessionId });

        return { executionContextId: 7 };
      },
      'Page.getFrameTree': (_params, sessionId) =>
        frameTrees.get(sessionScopedKey(sessionId, 'tree')),
    });

    const view = await captureAgentSnapshotView(session, {
      readableOrigins: [MAIN_ORIGIN, OOPIF_ORIGIN],
    });

    expect(view.readableFrameIds).toStrictEqual(['main', OOPIF_ID, 'oopif-inner']);
    expect(view.text).toContain('- text: nested subframe text');
    expect(axCalls).toContainEqual({ params: {}, sessionId: OOPIF_SESSION });
    expect(axCalls).toContainEqual({
      params: { frameId: 'oopif-inner' },
      sessionId: OOPIF_SESSION,
    });
    expect(probeWorldCalls).toContainEqual({
      frameId: 'oopif-inner',
      sessionId: OOPIF_SESSION,
    });
  });

  it('withholds a nested subframe at its OOPIF owner node and fails closed if that owner cannot be read', async () => {
    const secretOrigin = 'https://secret.example.com';
    const frameTrees = new Map<string, Record<string, unknown>>([
      [
        ':tree',
        {
          frameTree: {
            frame: {
              id: 'main',
              securityOrigin: MAIN_ORIGIN,
              url: `${MAIN_ORIGIN}/`,
            },
          },
        },
      ],
      [
        `${OOPIF_SESSION}:tree`,
        {
          frameTree: {
            childFrames: [
              {
                frame: {
                  id: 'oopif-secret',
                  parentId: OOPIF_ID,
                  url: `${secretOrigin}/embed`,
                },
              },
            ],
            frame: { id: OOPIF_ID, parentId: 'main', url: `${OOPIF_ORIGIN}/frame` },
          },
        },
      ],
    ]);
    const oopifTreeWithInlinedSecret = {
      nodes: [
        { childIds: ['2', '3'], nodeId: '1', role: { value: 'RootWebArea' } },
        {
          backendDOMNodeId: 51,
          name: { value: 'oopif marker-9' },
          nodeId: '2',
          role: { value: 'StaticText' },
        },
        { backendDOMNodeId: 60, childIds: ['4'], nodeId: '3', role: { value: 'Iframe' } },
        {
          backendDOMNodeId: 61,
          name: { value: 'inlined secret token' },
          nodeId: '4',
          role: { value: 'StaticText' },
        },
      ],
    };
    const axTrees = new Map<string, Record<string, unknown>>([
      [':main', OOPIF_MAIN_TREE],
      [`${OOPIF_SESSION}:undefined`, oopifTreeWithInlinedSecret],
    ]);
    const createNestedWithheldSession = (owners: ReadonlyMap<string, number>) =>
      oopifSession({
        'Accessibility.getFullAXTree': (params, sessionId) =>
          axTrees.get(sessionScopedKey(sessionId, String(params?.['frameId']))),
        'DOM.getFrameOwner': (params, sessionId) => ({
          backendNodeId: owners.get(sessionScopedKey(sessionId, String(params?.['frameId']))),
        }),
        'Page.getFrameTree': (_params, sessionId) =>
          frameTrees.get(sessionScopedKey(sessionId, 'tree')),
      });

    const anchored = await captureAgentAriaSnapshot(
      createNestedWithheldSession(
        new Map<string, number>([
          [`:${OOPIF_ID}`, 5],
          [`${OOPIF_SESSION}:oopif-secret`, 60],
        ])
      ),
      { readableOrigins: [MAIN_ORIGIN, OOPIF_ORIGIN] }
    );

    expect(anchored.text).toContain('- text: oopif marker-9');
    expect(anchored.text).toContain(`- iframe [ref=e60] [origin withheld: ${secretOrigin}]`);
    expect(anchored.text).not.toContain('inlined secret token');

    const unanchored = await captureAgentAriaSnapshot(
      createNestedWithheldSession(new Map<string, number>([[`:${OOPIF_ID}`, 5]])),
      { readableOrigins: [MAIN_ORIGIN, OOPIF_ORIGIN] }
    );

    expect(unanchored.text).not.toContain('inlined secret token');
    expect(unanchored.text).toContain(`[origin withheld: ${OOPIF_ORIGIN}]`);
  });

  it('fails closed when targeting a subframe inside an OOPIF whose withheld child lacks an owner anchor', async () => {
    const secretOrigin = 'https://secret.example.com';
    const frameTrees = new Map<string, Record<string, unknown>>([
      [
        ':tree',
        {
          frameTree: {
            frame: { id: 'main', securityOrigin: MAIN_ORIGIN, url: `${MAIN_ORIGIN}/` },
          },
        },
      ],
      [
        `${OOPIF_SESSION}:tree`,
        {
          frameTree: {
            childFrames: [
              {
                childFrames: [
                  {
                    frame: {
                      id: 'oopif-secret',
                      parentId: 'oopif-sub',
                      url: `${secretOrigin}/embed`,
                    },
                  },
                ],
                frame: {
                  id: 'oopif-sub',
                  parentId: OOPIF_ID,
                  url: `${OOPIF_ORIGIN}/sub`,
                },
              },
            ],
            frame: { id: OOPIF_ID, parentId: 'main', url: `${OOPIF_ORIGIN}/frame` },
          },
        },
      ],
    ]);
    const axTrees = new Map<string, Record<string, unknown>>([
      [
        `${OOPIF_SESSION}:oopif-sub`,
        {
          nodes: [
            { childIds: ['2'], nodeId: '1', role: { value: 'RootWebArea' } },
            {
              backendDOMNodeId: 61,
              name: { value: 'inlined secret token' },
              nodeId: '2',
              role: { value: 'StaticText' },
            },
          ],
        },
      ],
    ]);
    const session = oopifSession({
      'Accessibility.getFullAXTree': (params, sessionId) =>
        axTrees.get(sessionScopedKey(sessionId, String(params?.['frameId']))),
      'DOM.getFrameOwner': () => ({}),
      'Page.getFrameTree': (_params, sessionId) =>
        frameTrees.get(sessionScopedKey(sessionId, 'tree')),
    });

    const capture = await captureAgentAriaSnapshot(
      session,
      { readableOrigins: [MAIN_ORIGIN, OOPIF_ORIGIN] },
      { rootFrameId: 'oopif-sub' }
    );

    expect(capture.text).toBe('(no accessibility nodes)');
    expect(capture.readableFrameIds).toStrictEqual([]);
    expect(capture.text).not.toContain('inlined secret token');
  });

  it('propagates unanchored withheld owners across nested OOPIFs to a fixpoint', async () => {
    const innerOrigin = 'https://inner.example.com';
    const secretOrigin = 'https://secret.example.com';
    const innerSession = 'child-session-2';
    const frameTrees = new Map<string, Record<string, unknown>>([
      [
        ':tree',
        {
          frameTree: {
            frame: { id: 'main', securityOrigin: MAIN_ORIGIN, url: `${MAIN_ORIGIN}/` },
          },
        },
      ],
      [
        `${OOPIF_SESSION}:tree`,
        {
          frameTree: {
            frame: { id: OOPIF_ID, parentId: 'main', url: `${OOPIF_ORIGIN}/frame` },
          },
        },
      ],
      [
        `${innerSession}:tree`,
        {
          frameTree: {
            childFrames: [
              {
                frame: {
                  id: 'oopif-secret',
                  parentId: 'oopif-inner',
                  url: `${secretOrigin}/embed`,
                },
              },
            ],
            frame: { id: 'oopif-inner', parentId: OOPIF_ID, url: `${innerOrigin}/inner` },
          },
        },
      ],
    ]);
    const axTrees = new Map<string, Record<string, unknown>>([
      [':main', OOPIF_MAIN_TREE],
      [`${OOPIF_SESSION}:undefined`, OOPIF_CHILD_TREE],
      [
        `${innerSession}:undefined`,
        {
          nodes: [
            { childIds: ['2'], nodeId: '1', role: { value: 'RootWebArea' } },
            {
              backendDOMNodeId: 71,
              name: { value: 'inlined secret token' },
              nodeId: '2',
              role: { value: 'StaticText' },
            },
          ],
        },
      ],
    ]);
    const owners = new Map<string, number>([[`:${OOPIF_ID}`, 5]]);
    const session = oopifSession(
      {
        'Accessibility.getFullAXTree': (params, sessionId) =>
          axTrees.get(sessionScopedKey(sessionId, String(params?.['frameId']))),
        'DOM.getFrameOwner': (params, sessionId) => ({
          backendNodeId: owners.get(sessionScopedKey(sessionId, String(params?.['frameId']))),
        }),
        'Page.getFrameTree': (_params, sessionId) =>
          frameTrees.get(sessionScopedKey(sessionId, 'tree')),
      },
      new Map([
        [OOPIF_ID, { sessionId: OOPIF_SESSION, url: `${OOPIF_ORIGIN}/frame` }],
        ['oopif-inner', { sessionId: innerSession, url: `${innerOrigin}/inner` }],
      ])
    );

    const capture = await captureAgentAriaSnapshot(session, {
      readableOrigins: [MAIN_ORIGIN, OOPIF_ORIGIN, innerOrigin],
    });

    expect(capture.readableFrameIds).toStrictEqual(['main']);
    expect(capture.text).toContain(`- iframe [ref=e5] [origin withheld: ${OOPIF_ORIGIN}]`);
    expect(capture.text).not.toContain('oopif marker-9');
    expect(capture.text).not.toContain('inlined secret token');
  });

  it('does not withhold an unrelated sibling OOPIF when targeting another OOPIF', async () => {
    const siblingOrigin = 'https://sibling.example.com';
    const secretOrigin = 'https://secret.example.com';
    const siblingSession = 'child-session-b';
    const frameTrees = new Map<string, Record<string, unknown>>([
      [
        ':tree',
        {
          frameTree: {
            frame: { id: 'main', securityOrigin: MAIN_ORIGIN, url: `${MAIN_ORIGIN}/` },
          },
        },
      ],
      [
        `${OOPIF_SESSION}:tree`,
        {
          frameTree: {
            childFrames: [
              {
                frame: {
                  id: 'secret-a',
                  parentId: OOPIF_ID,
                  url: `${secretOrigin}/embed`,
                },
              },
            ],
            frame: { id: OOPIF_ID, parentId: 'main', url: `${OOPIF_ORIGIN}/frame` },
          },
        },
      ],
      [
        `${siblingSession}:tree`,
        {
          frameTree: {
            frame: { id: 'oopif-b', parentId: 'main', url: `${siblingOrigin}/panel` },
          },
        },
      ],
    ]);
    const axTrees = new Map<string, Record<string, unknown>>([
      [
        `${siblingSession}:undefined`,
        {
          nodes: [
            { childIds: ['2'], nodeId: '1', role: { value: 'RootWebArea' } },
            {
              backendDOMNodeId: 81,
              name: { value: 'oopif-b text' },
              nodeId: '2',
              role: { value: 'StaticText' },
            },
          ],
        },
      ],
    ]);
    const session = oopifSession(
      {
        'Accessibility.getFullAXTree': (params, sessionId) =>
          axTrees.get(sessionScopedKey(sessionId, String(params?.['frameId']))),
        'DOM.getFrameOwner': () => ({}),
        'Page.getFrameTree': (_params, sessionId) =>
          frameTrees.get(sessionScopedKey(sessionId, 'tree')),
      },
      new Map([
        [OOPIF_ID, { sessionId: OOPIF_SESSION, url: `${OOPIF_ORIGIN}/frame` }],
        ['oopif-b', { sessionId: siblingSession, url: `${siblingOrigin}/panel` }],
      ])
    );

    const capture = await captureAgentAriaSnapshot(
      session,
      { readableOrigins: [MAIN_ORIGIN, OOPIF_ORIGIN, siblingOrigin] },
      { rootFrameId: 'oopif-b' }
    );

    expect(capture.text).toContain('- text: oopif-b text');
    expect(capture.readableFrameIds).toStrictEqual(['oopif-b']);
    expect(capture.withheldFrames).toStrictEqual([secretOrigin]);
  });
});

describe('snapshot probe caching', () => {
  it('reuses each readable frame’s isolated world across snapshots on one session', async () => {
    const worlds: string[] = [];
    let nextContextId = 0;
    const session = createFakeSession({
      ...snapshotHandlers(CHILD_TREE),
      'DOM.getFrameOwner': () => ({ backendNodeId: 10 }),
      'Page.createIsolatedWorld': params => {
        worlds.push(String(params?.['frameId']));
        nextContextId += 1;
        return { executionContextId: nextContextId };
      },
    });

    await captureAgentSnapshotView(session, {
      readableOrigins: ['https://app.example.com', 'https://pay.example.com'],
    });
    await captureAgentSnapshotView(session, {
      readableOrigins: ['https://app.example.com', 'https://pay.example.com'],
    });

    expect(worlds).toHaveLength(2);
    expect(new Set(worlds)).toStrictEqual(new Set(['main', 'f1']));
  });
});
