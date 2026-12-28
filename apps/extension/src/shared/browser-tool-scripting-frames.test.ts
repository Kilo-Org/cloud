/* eslint-disable max-lines, require-await, typescript/require-await -- one suite pins every splice branch; the fake frame reader is async by contract and answers at once */
import { describe, expect, it, vi } from 'vitest';
import { readIsolatedFrames } from './browser-agent-isolated-probe';
import type { IsolatedAgentProbe } from './browser-agent-isolated-probe';
import {
  MAX_SCRIPTING_FRAME_CONCURRENCY,
  MAX_SCRIPTING_FRAME_READS,
  SCRIPTING_FRAME_READS_DEADLINE_MS,
  spliceScriptingFrames,
} from './browser-tool-scripting-frames';
import type {
  ScriptingFrameScope,
  ScriptingSplice,
  ScriptingSnapshotPart,
} from './browser-tool-scripting-frames';
import {
  MAX_BROWSER_TOOL_SNAPSHOT_LINES,
  renderBrowserAriaSnapshotLine,
} from './browser-tool-snapshot';
import type { BrowserAriaSnapshotLine } from './browser-tool-snapshot';

const lineOf = (
  role: string,
  name = '',
  options: { readonly attributes?: string; readonly depth?: number; readonly ref?: string } = {}
): BrowserAriaSnapshotLine => ({
  depth: options.depth ?? 0,
  name,
  role,
  ...(options.attributes === undefined ? {} : { attributes: options.attributes }),
  ...(options.ref === undefined ? {} : { ref: options.ref }),
});

const textOf = (name: string, depth = 0): BrowserAriaSnapshotLine => ({
  depth,
  name,
  role: '',
  textLeaf: true,
});

const renderedLines = (lines: readonly BrowserAriaSnapshotLine[]): readonly string[] =>
  lines.map(line => renderBrowserAriaSnapshotLine(line));

const renderedSplice = (splice: ScriptingSplice) => ({
  ...splice,
  lines: renderedLines(splice.lines),
});

const renderResult = async (promise: Promise<ScriptingSplice>) => renderedSplice(await promise);

interface ProbedFrame {
  readonly origin: string;
  readonly owners: readonly (number | null)[];
  readonly parent?: number;
}

/** The `frame` probe's answer per frame id: its origin, its parent and the frame each owner element hosts. */
const probeOf =
  (frames: Record<number, ProbedFrame>): IsolatedAgentProbe =>
  async () =>
    Object.entries(frames).map(([id, frame]) => ({
      frameId: Number(id),
      result: JSON.stringify({
        origin: frame.origin,
        owners: frame.owners,
        parentFrameId: frame.parent ?? null,
        url: `${frame.origin}/`,
      }),
    }));

const MAIN: ScriptingSnapshotPart = {
  frames: [
    { depth: 1, line: 2, owner: 0, ref: 'e1' },
    { depth: 1, line: 3, owner: 1, ref: 'e2' },
  ],
  lines: [
    lineOf('heading', 'Shop', { attributes: '[level=1]' }),
    lineOf('main'),
    lineOf('iframe', '', { depth: 1, ref: 'e1' }),
    lineOf('iframe', '', { depth: 1, ref: 'e2' }),
  ],
  refs: [
    { ref: 'e1', selector: 'main > iframe:nth-of-type(1)' },
    { ref: 'e2', selector: 'main > iframe:nth-of-type(2)' },
  ],
};

const PROBE = probeOf({
  0: { origin: 'https://shop.example.com', owners: [4, 5] },
  4: { origin: 'https://pay.example.com', owners: [], parent: 0 },
  5: { origin: 'https://ads.example.com', owners: [], parent: 0 },
});

const PAY_FRAME: ScriptingSnapshotPart = {
  frames: [],
  lines: [lineOf('textbox', 'Card', { ref: 'e3' }), textOf('PAY-MARKER')],
  origin: 'https://pay.example.com',
  refs: [{ ref: 'e3', selector: 'body > input' }],
};

const scopeOf = (
  probe: IsolatedAgentProbe,
  readFrame: ScriptingFrameScope['readFrame'],
  readableOrigins: readonly string[]
): ScriptingFrameScope => ({
  frameTree: () => readIsolatedFrames(probe),
  readFrame,
  readableOrigins,
  rootFrameId: 0,
});

/** A page with `count` granted frames, one line each. */
const manyFrames = (count: number) => {
  const ids = Array.from({ length: count }, (_slot, index) => 10 + index);

  return {
    main: {
      frames: ids.map((_id, index) => ({
        depth: 0,
        line: index,
        owner: index,
        ref: `e${index + 1}`,
      })),
      lines: ids.map((_id, index) => lineOf('iframe', '', { ref: `e${index + 1}` })),
      refs: [],
    },
    probe: probeOf({
      0: { origin: 'https://shop.example.com', owners: ids },
      ...Object.fromEntries(
        ids.map(id => [id, { origin: 'https://pay.example.com', owners: [], parent: 0 }])
      ),
    }),
  };
};

const heldPart = () => {
  // eslint-disable-next-line init-declarations -- the promise executor assigns the resolver synchronously
  let settle: (part: ScriptingSnapshotPart | undefined) => void;
  // eslint-disable-next-line promise/avoid-new -- the test holds a frame read open to observe prefetching
  const promise = new Promise<ScriptingSnapshotPart | undefined>(resolve => {
    settle = resolve;
  });

  return {
    promise,
    resolve: (part: ScriptingSnapshotPart | undefined) => {
      settle(part);
    },
  };
};

const heldFrameReads = (
  parts: ReadonlyMap<number, ScriptingSnapshotPart>,
  heldFrameIds: readonly number[]
) => {
  const held = new Map<number, ReturnType<typeof heldPart>>();
  const readFrame = vi.fn((frameId: number) => {
    if (heldFrameIds.includes(frameId)) {
      const deferred = heldPart();

      held.set(frameId, deferred);

      return deferred.promise;
    }

    return Promise.resolve(parts.get(frameId));
  });

  return { held, readFrame };
};

const flushMicrotasks = (): Promise<void> =>
  // eslint-disable-next-line promise/avoid-new -- macrotask flush lets started reads run or open their gate
  new Promise<void>(resolve => {
    setTimeout(resolve, 0);
  });

describe('scripting snapshot frame splice', () => {
  it('splices a readable frame under its line and withholds every other one', async () => {
    const readFrame = vi.fn(async (_frameId: number) => PAY_FRAME);

    await expect(
      renderResult(
        spliceScriptingFrames(
          MAIN,
          undefined,
          scopeOf(PROBE, readFrame, ['https://shop.example.com', 'https://pay.example.com'])
        )
      )
    ).resolves.toStrictEqual({
      lines: [
        '- heading "Shop"[level=1]',
        '- main',
        '  - iframe',
        '    - textbox "Card" [ref=e3]',
        '    - text: PAY-MARKER',
        '  - iframe [ref=e2] [origin withheld: https://ads.example.com]',
      ],
      // A click on a spliced frame's line would only reach the owner element; the withheld one keeps its ref for a read request.
      readableFrameIds: [0, 4],
      readableFrameRefs: ['e1'],
      refs: [{ frameId: 4, ref: 'e3', selector: 'body > input' }],
      truncated: false,
    });
    // The withheld frame's document is never read.
    expect(readFrame.mock.calls.map(([frameId]) => frameId)).toStrictEqual([4]);
  });

  it('returns no ref for a readable frame line inside a spliced frame', async () => {
    const shopFrame: ScriptingSnapshotPart = {
      frames: [{ depth: 0, line: 1, owner: 0, ref: 'e4' }],
      lines: [lineOf('textbox', 'Coupon', { ref: 'e3' }), lineOf('iframe', '', { ref: 'e4' })],
      origin: 'https://shop.example.com',
      refs: [
        { ref: 'e3', selector: 'body > input' },
        { ref: 'e4', selector: 'body > iframe' },
      ],
    };
    const payFrame: ScriptingSnapshotPart = {
      frames: [],
      lines: [lineOf('textbox', 'Card', { ref: 'e5' })],
      origin: 'https://pay.example.com',
      refs: [{ ref: 'e5', selector: 'body > input' }],
    };
    const parts = new Map([
      [4, shopFrame],
      [6, payFrame],
    ]);
    const readFrame = vi.fn(async (frameId: number) => parts.get(frameId));
    const spliced = await spliceScriptingFrames(
      {
        frames: [{ depth: 0, line: 0, owner: 0, ref: 'e1' }],
        lines: [lineOf('iframe', '', { ref: 'e1' })],
        refs: [{ ref: 'e1', selector: 'body > iframe' }],
      },
      undefined,
      scopeOf(
        probeOf({
          0: { origin: 'https://shop.example.com', owners: [4] },
          4: { origin: 'https://shop.example.com', owners: [6], parent: 0 },
          6: { origin: 'https://pay.example.com', owners: [], parent: 4 },
        }),
        readFrame,
        ['https://shop.example.com', 'https://pay.example.com']
      )
    );

    expect(spliced.readableFrameRefs).toStrictEqual(['e1', 'e4']);
    expect(spliced.refs).toStrictEqual([
      { frameId: 4, ref: 'e3', selector: 'body > input' },
      { frameId: 6, ref: 'e5', selector: 'body > input' },
    ]);
  });

  it('withholds a frame the probe cannot map, and reads nothing without grants', async () => {
    const readFrame = vi.fn(async () => PAY_FRAME);

    await expect(
      renderResult(
        spliceScriptingFrames(
          MAIN,
          undefined,
          scopeOf(
            probeOf({ 0: { origin: 'https://shop.example.com', owners: [null] } }),
            readFrame,
            ['https://shop.example.com']
          )
        )
      )
    ).resolves.toStrictEqual({
      lines: [
        '- heading "Shop"[level=1]',
        '- main',
        '  - iframe [ref=e1] [origin withheld: unknown]',
        '  - iframe [ref=e2] [origin withheld: unknown]',
      ],
      readableFrameIds: [0],
      readableFrameRefs: [],
      refs: [],
      truncated: false,
    });
    expect(readFrame).not.toHaveBeenCalled();
  });

  it('reads a granted frame only as deep as the snapshot depth still allows', async () => {
    const readFrame = vi.fn(async (_frameId: number, _maxDepth: number | undefined) => PAY_FRAME);
    const scope = scopeOf(PROBE, readFrame, ['https://pay.example.com']);

    await spliceScriptingFrames(MAIN, 3, scope);
    const tooDeep = await spliceScriptingFrames(MAIN, 1, scope);

    // The frame's document starts two levels down: depth 3 leaves it one level, depth 1 none.
    expect(readFrame.mock.calls.map(([frameId, maxDepth]) => [frameId, maxDepth])).toStrictEqual([
      [4, 1],
    ]);
    // A depth-capped readable frame keeps a bare line: its ref belongs to the withheld document, not the owner element.
    expect(renderedSplice(tooDeep)).toStrictEqual({
      lines: [
        '- heading "Shop"[level=1]',
        '- main',
        '  - iframe',
        '  - iframe [ref=e2] [origin withheld: https://ads.example.com]',
      ],
      readableFrameIds: [0],
      readableFrameRefs: ['e1'],
      refs: [],
      truncated: false,
    });
  });

  it('withholds a granted frame whose read fails, leaking no content', async () => {
    await expect(
      renderResult(
        spliceScriptingFrames(
          MAIN,
          undefined,
          scopeOf(PROBE, vi.fn<ScriptingFrameScope['readFrame']>(), ['https://pay.example.com'])
        )
      )
    ).resolves.toStrictEqual({
      lines: [
        '- heading "Shop"[level=1]',
        '- main',
        '  - iframe [ref=e1] [origin withheld: https://pay.example.com]',
        '  - iframe [ref=e2] [origin withheld: https://ads.example.com]',
      ],
      readableFrameIds: [0],
      readableFrameRefs: [],
      refs: [],
      truncated: false,
    });
  });

  it('reads at most the frame cap and withholds the rest', async () => {
    const { main, probe } = manyFrames(MAX_SCRIPTING_FRAME_READS + 2);
    const readFrame = vi.fn(async () => PAY_FRAME);

    const { lines } = await spliceScriptingFrames(
      main,
      undefined,
      scopeOf(probe, readFrame, ['https://pay.example.com'])
    );

    expect(readFrame).toHaveBeenCalledTimes(MAX_SCRIPTING_FRAME_READS);
    expect(renderedLines(lines.slice(-2))).toStrictEqual([
      `- iframe [ref=e${MAX_SCRIPTING_FRAME_READS + 1}] [origin withheld: https://pay.example.com]`,
      `- iframe [ref=e${MAX_SCRIPTING_FRAME_READS + 2}] [origin withheld: https://pay.example.com]`,
    ]);
  });

  it('shares one deadline across every frame read', async () => {
    vi.useFakeTimers({ now: 0, toFake: ['Date'] });

    const { main, probe } = manyFrames(3);
    const readFrame = vi.fn(
      async (_frameId: number, _depth: number | undefined, _timeout: number) => {
        vi.setSystemTime(Date.now() + SCRIPTING_FRAME_READS_DEADLINE_MS / 2 + 1);

        return PAY_FRAME;
      }
    );

    const { lines } = await spliceScriptingFrames(
      main,
      undefined,
      scopeOf(probe, readFrame, ['https://pay.example.com'])
    );
    vi.useRealTimers();
    expect(readFrame.mock.calls.map(call => call[2])).toStrictEqual([
      SCRIPTING_FRAME_READS_DEADLINE_MS,
      SCRIPTING_FRAME_READS_DEADLINE_MS / 2 - 1,
    ]);
    expect(renderedLines(lines.slice(-1))).toStrictEqual([
      '- iframe [ref=e3] [origin withheld: https://pay.example.com]',
    ]);
  });

  it('keeps truncation reported by the root or an accepted child snapshot', async () => {
    const rootOnly = await spliceScriptingFrames(
      { ...MAIN, frames: [], truncated: true },
      undefined,
      scopeOf(PROBE, vi.fn<ScriptingFrameScope['readFrame']>(), ['https://shop.example.com'])
    );

    expect(rootOnly.truncated).toBe(true);

    const readFrame = vi.fn(async () => ({ ...PAY_FRAME, truncated: true }));
    const childOnly = await spliceScriptingFrames(
      MAIN,
      undefined,
      scopeOf(PROBE, readFrame, ['https://shop.example.com', 'https://pay.example.com'])
    );

    expect(childOnly.truncated).toBe(true);
    expect(childOnly.lines.length).toBeLessThan(MAX_BROWSER_TOOL_SNAPSHOT_LINES);
  });

  it('caps the spliced snapshot at the debugger path’s line limit', async () => {
    const { main, probe } = manyFrames(MAX_SCRIPTING_FRAME_CONCURRENCY + 1);
    const huge: ScriptingSnapshotPart = {
      frames: [],
      lines: Array.from({ length: MAX_BROWSER_TOOL_SNAPSHOT_LINES + 10 }, () => textOf('x')),
      origin: 'https://pay.example.com',
      refs: [],
    };
    const readFrame = vi.fn(async (_frameId: number) => huge);

    const { lines, truncated } = await spliceScriptingFrames(
      main,
      undefined,
      scopeOf(probe, readFrame, ['https://pay.example.com'])
    );

    expect(lines).toHaveLength(MAX_BROWSER_TOOL_SNAPSHOT_LINES);
    expect(truncated).toBe(true);
    // The first concurrent batch spends the line budget, so the queued frame is not read.
    expect(readFrame.mock.calls.map(([frameId]) => frameId)).toStrictEqual(
      Array.from({ length: MAX_SCRIPTING_FRAME_CONCURRENCY }, (_slot, index) => 10 + index)
    );
  });

  it('reads sibling frames concurrently and assembles them in document order', async () => {
    const { main, probe } = manyFrames(MAX_SCRIPTING_FRAME_CONCURRENCY + 2);
    const releases: (() => void)[] = [];
    let active = 0;
    let peak = 0;
    const readFrame = vi.fn(
      (frameId: number) =>
        // eslint-disable-next-line promise/avoid-new -- the test controls each frame read's completion
        new Promise<ScriptingSnapshotPart>(resolve => {
          active += 1;
          peak = Math.max(peak, active);
          releases.push(() => {
            active -= 1;
            resolve({
              frames: [],
              lines: [lineOf('button', `Frame ${String(frameId)}`, { ref: 'e1' })],
              origin: 'https://pay.example.com',
              refs: [{ ref: 'e1', selector: `#frame-${String(frameId)}` }],
            });
          });
        })
    );
    let allocated = 100;
    const splicing = spliceScriptingFrames(main, undefined, {
      ...scopeOf(probe, readFrame, ['https://pay.example.com']),
      allocateRef: () => {
        allocated += 1;

        return `e${String(allocated)}`;
      },
    });
    const flush = (): Promise<void> =>
      // eslint-disable-next-line promise/avoid-new -- macrotask flush lets every started read settle or open its gate
      new Promise<void>(resolve => {
        setTimeout(resolve, 0);
      });

    const releaseWave = async (): Promise<void> => {
      const current = releases.splice(0);

      for (const release of current.toReversed()) {
        release();
      }

      await flush();
    };

    await flush();
    expect(peak).toBe(4);
    expect(readFrame).toHaveBeenCalledTimes(MAX_SCRIPTING_FRAME_CONCURRENCY);

    for (let wave = 0; wave < 6; wave += 1) {
      // eslint-disable-next-line no-await-in-loop -- release each concurrent wave out of order and let the next batch start
      await releaseWave();
    }

    const result = await splicing;
    const ids = Array.from({ length: MAX_SCRIPTING_FRAME_CONCURRENCY + 2 }, (_slot, index) =>
      String(10 + index)
    );

    expect(renderedLines(result.lines)).toStrictEqual(
      ids.flatMap((id, index) => [
        '- iframe',
        `  - button "Frame ${id}" [ref=e${String(101 + index)}]`,
      ])
    );
    expect(result.readableFrameRefs).toStrictEqual(
      ids.map((_id, index) => `e${String(index + 1)}`)
    );
    expect(result.refs).toStrictEqual(
      ids.map((id, index) => ({
        frameId: Number(id),
        ref: `e${String(101 + index)}`,
        selector: `#frame-${id}`,
      }))
    );
  });

  it('withholds a child frame whose executed origin differs from the probed one', async () => {
    const readFrame = vi.fn(async () => ({
      ...PAY_FRAME,
      origin: 'https://shop.example.com',
    }));

    await expect(
      renderResult(
        spliceScriptingFrames(
          MAIN,
          undefined,
          scopeOf(PROBE, readFrame, ['https://shop.example.com', 'https://pay.example.com'])
        )
      )
    ).resolves.toStrictEqual({
      lines: [
        '- heading "Shop"[level=1]',
        '- main',
        '  - iframe [ref=e1] [origin withheld: https://pay.example.com]',
        '  - iframe [ref=e2] [origin withheld: https://ads.example.com]',
      ],
      readableFrameIds: [0],
      readableFrameRefs: [],
      refs: [],
      truncated: false,
    });
  });

  it.each([
    ['missing', { frames: [], lines: PAY_FRAME.lines, refs: PAY_FRAME.refs }],
    ['empty', { ...PAY_FRAME, origin: '' }],
    ['ungranted', { ...PAY_FRAME, origin: 'https://evil.example.com' }],
  ])('withholds a child frame whose executed origin is %s', async (_name, inner) => {
    await expect(
      renderResult(
        spliceScriptingFrames(
          MAIN,
          undefined,
          scopeOf(
            PROBE,
            vi.fn(async () => inner),
            ['https://shop.example.com', 'https://pay.example.com']
          )
        )
      )
    ).resolves.toStrictEqual({
      lines: [
        '- heading "Shop"[level=1]',
        '- main',
        '  - iframe [ref=e1] [origin withheld: https://pay.example.com]',
        '  - iframe [ref=e2] [origin withheld: https://ads.example.com]',
      ],
      readableFrameIds: [0],
      readableFrameRefs: [],
      refs: [],
      truncated: false,
    });
  });

  it('splices the child frames of the frame a targeted snapshot starts in', async () => {
    const readFrame = vi.fn(async () => PAY_FRAME);
    const inPay: ScriptingSnapshotPart = {
      frames: [{ depth: 0, line: 1, owner: 0, ref: 'e9' }],
      lines: [lineOf('button', 'Pay', { ref: 'e8' }), lineOf('iframe', '', { ref: 'e9' })],
      refs: [],
    };

    await expect(
      renderResult(
        spliceScriptingFrames(inPay, undefined, {
          ...scopeOf(
            probeOf({
              0: { origin: 'https://shop.example.com', owners: [4] },
              4: { origin: 'https://pay.example.com', owners: [6], parent: 0 },
              6: { origin: 'https://pay.example.com', owners: [], parent: 4 },
            }),
            readFrame,
            ['https://pay.example.com']
          ),
          rootFrameId: 4,
        })
      )
    ).resolves.toStrictEqual({
      lines: [
        '- button "Pay" [ref=e8]',
        '- iframe',
        '  - textbox "Card" [ref=e3]',
        '  - text: PAY-MARKER',
      ],
      readableFrameIds: [4, 6],
      readableFrameRefs: ['e9'],
      refs: [{ frameId: 6, ref: 'e3', selector: 'body > input' }],
      truncated: false,
    });
  });

  it('renumbers only structural refs, leaving ref-like page text untouched', async () => {
    const page: ScriptingSnapshotPart = {
      frames: [],
      lines: [
        lineOf('button', 'see [ref=e1] in label', { ref: 'e1' }),
        textOf('[ref=e1] literal'),
        lineOf('link', '[ref=e2]', { ref: 'e2' }),
        lineOf('paragraph', '[ref=e1] literal'),
        lineOf('button', 'say "hi" [ref=e2]', { ref: 'e2' }),
      ],
      origin: 'https://pay.example.com',
      refs: [
        { ref: 'e1', selector: '#one' },
        { ref: 'e2', selector: '#two' },
      ],
    };
    let allocated = 100;

    const spliced = await spliceScriptingFrames(
      {
        frames: [{ depth: 0, line: 0, owner: 0, ref: 'e1' }],
        lines: [lineOf('iframe', '', { ref: 'e1' })],
        refs: [{ ref: 'e1', selector: 'body > iframe' }],
      },
      undefined,
      {
        ...scopeOf(
          PROBE,
          vi.fn(async () => page),
          ['https://pay.example.com']
        ),
        allocateRef: () => {
          allocated += 1;

          return `e${String(allocated)}`;
        },
      }
    );

    expect(renderedLines(spliced.lines)).toStrictEqual([
      '- iframe',
      '  - button "see [ref=e1] in label" [ref=e101]',
      '  - text: [ref=e1] literal',
      '  - link "[ref=e2]" [ref=e102]',
      '  - paragraph "[ref=e1] literal"',
      '  - button "say hi [ref=e2]" [ref=e102]',
    ]);
    expect(spliced.refs).toStrictEqual([
      { frameId: 4, ref: 'e101', selector: '#one' },
      { frameId: 4, ref: 'e102', selector: '#two' },
    ]);
  });

  it('renumbers a structural ref whose accessible name ends in a backslash', async () => {
    const page: ScriptingSnapshotPart = {
      frames: [],
      lines: [
        lineOf('button', 'path\\', { ref: 'e1' }),
        lineOf('button', String.raw`path\\`, { ref: 'e2' }),
      ],
      origin: 'https://pay.example.com',
      refs: [
        { ref: 'e1', selector: '#one' },
        { ref: 'e2', selector: '#two' },
      ],
    };
    let allocated = 100;

    const spliced = await spliceScriptingFrames(
      {
        frames: [{ depth: 0, line: 0, owner: 0, ref: 'e1' }],
        lines: [lineOf('iframe', '', { ref: 'e1' })],
        refs: [{ ref: 'e1', selector: 'body > iframe' }],
      },
      undefined,
      {
        ...scopeOf(
          PROBE,
          vi.fn(async () => page),
          ['https://pay.example.com']
        ),
        allocateRef: () => {
          allocated += 1;

          return `e${String(allocated)}`;
        },
      }
    );

    expect(renderedLines(spliced.lines)).toStrictEqual([
      '- iframe',
      String.raw`  - button "path\" [ref=e101]`,
      String.raw`  - button "path\\" [ref=e102]`,
    ]);
    expect(spliced.refs).toStrictEqual([
      { frameId: 4, ref: 'e101', selector: '#one' },
      { frameId: 4, ref: 'e102', selector: '#two' },
    ]);
  });

  it('reads an earlier frame’s descendants before later siblings at the frame cap', async () => {
    const childIds = Array.from(
      { length: MAX_SCRIPTING_FRAME_READS + 2 },
      (_slot, index) => 100 + index
    );
    const root = {
      frames: [4, 5, 6, 7].map((_id, index) => ({
        depth: 0,
        line: index,
        owner: index,
        ref: `e${String(index + 1)}`,
      })),
      lines: [4, 5, 6, 7].map((_id, index) =>
        lineOf('iframe', '', { ref: `e${String(index + 1)}` })
      ),
      refs: [],
    };
    const parentPart: ScriptingSnapshotPart = {
      frames: childIds.map((_id, index) => ({
        depth: 0,
        line: index,
        owner: index,
        ref: `e${String(index + 1)}`,
      })),
      lines: childIds.map((_id, index) => lineOf('iframe', '', { ref: `e${String(index + 1)}` })),
      origin: 'https://pay.example.com',
      refs: [],
    };
    const parts = new Map<number, ScriptingSnapshotPart>([
      [4, parentPart],
      ...childIds.map(
        id =>
          [
            id,
            {
              frames: [],
              lines: [lineOf('button', `Frame ${String(id)}`)],
              origin: 'https://pay.example.com',
              refs: [],
            },
          ] as const
      ),
    ]);
    const readFrame = vi.fn(async (frameId: number) => parts.get(frameId));

    await spliceScriptingFrames(
      root,
      undefined,
      scopeOf(
        probeOf({
          0: { origin: 'https://shop.example.com', owners: [4, 5, 6, 7] },
          4: { origin: 'https://pay.example.com', owners: childIds, parent: 0 },
          5: { origin: 'https://pay.example.com', owners: [], parent: 0 },
          6: { origin: 'https://pay.example.com', owners: [], parent: 0 },
          7: { origin: 'https://pay.example.com', owners: [], parent: 0 },
          ...Object.fromEntries(
            childIds.map(id => [id, { origin: 'https://pay.example.com', owners: [], parent: 4 }])
          ),
        }),
        readFrame,
        ['https://pay.example.com']
      )
    );

    expect(readFrame.mock.calls.map(([frameId]) => frameId)).toStrictEqual([
      4,
      ...childIds.slice(0, MAX_SCRIPTING_FRAME_READS - 1),
    ]);
  });

  it('withholds a prefetched frame without awaiting it once the line budget is spent', async () => {
    const huge: ScriptingSnapshotPart = {
      frames: [],
      lines: Array.from({ length: MAX_BROWSER_TOOL_SNAPSHOT_LINES }, (_slot, index) =>
        textOf(`line ${String(index)}`)
      ),
      origin: 'https://pay.example.com',
      refs: [],
    };
    const releaseLate: ((part: ScriptingSnapshotPart) => void)[] = [];
    const pendingReads: Promise<ScriptingSnapshotPart | undefined>[] = [
      Promise.resolve(huge),
      // eslint-disable-next-line promise/avoid-new -- the test holds the prefetched read open until the snapshot settles
      new Promise<ScriptingSnapshotPart>(resolve => {
        releaseLate.push(resolve);
      }),
    ];
    const readFrame = vi.fn(async (_frameId: number) => pendingReads.shift());
    const splicing = spliceScriptingFrames(
      {
        frames: [
          { depth: 0, line: 0, owner: 0, ref: 'e1' },
          { depth: 0, line: 1, owner: 1, ref: 'e2' },
        ],
        lines: [lineOf('iframe', '', { ref: 'e1' }), lineOf('iframe', '', { ref: 'e2' })],
        refs: [],
      },
      undefined,
      scopeOf(
        probeOf({
          0: { origin: 'https://shop.example.com', owners: [4, 5] },
          4: { origin: 'https://pay.example.com', owners: [], parent: 0 },
          5: { origin: 'https://pay.example.com', owners: [], parent: 0 },
        }),
        readFrame,
        ['https://pay.example.com']
      )
    );
    // eslint-disable-next-line init-declarations -- the timer is cleared after the race settles
    let timer: ReturnType<typeof setTimeout> | undefined;
    // eslint-disable-next-line promise/avoid-new -- the test bounds a snapshot that may wrongly await a held read
    const timeout = new Promise<'timeout'>(resolve => {
      timer = setTimeout(() => {
        resolve('timeout');
      }, 1000);
    });
    const raced = await Promise.race([
      (async () => {
        await splicing;

        return 'done' as const;
      })(),
      timeout,
    ]);
    clearTimeout(timer);
    releaseLate.forEach(release => {
      release(PAY_FRAME);
    });

    expect(raced).toBe('done');
    expect(readFrame.mock.calls.map(([frameId]) => frameId)).toStrictEqual([4, 5]);
  });

  it('withholds a non-prefetched frame once the line budget is spent without reading it', async () => {
    const readFrame = vi.fn(async () => PAY_FRAME);
    const root = {
      frames: [{ depth: 0, line: MAX_BROWSER_TOOL_SNAPSHOT_LINES - 1, owner: 0, ref: 'e1' }],
      lines: [
        ...Array.from({ length: MAX_BROWSER_TOOL_SNAPSHOT_LINES - 1 }, (_slot, index) =>
          textOf(`line ${String(index)}`)
        ),
        lineOf('iframe', '', { ref: 'e1' }),
      ],
      refs: [{ ref: 'e1', selector: 'body > iframe' }],
    };

    const result = await spliceScriptingFrames(
      root,
      undefined,
      scopeOf(
        probeOf({
          0: { origin: 'https://shop.example.com', owners: [4] },
          4: { origin: 'https://pay.example.com', owners: [], parent: 0 },
        }),
        readFrame,
        ['https://pay.example.com']
      )
    );

    expect(readFrame).not.toHaveBeenCalled();
    expect(renderedLines(result.lines.slice(-1))).toStrictEqual([
      '- iframe [ref=e1] [origin withheld: https://pay.example.com]',
    ]);
  });

  it('prefetches sibling frames with readable children while their reads are held', async () => {
    const root: ScriptingSnapshotPart = {
      frames: [4, 5, 6].map((_id, index) => ({
        depth: 0,
        line: index,
        owner: index,
        ref: `e${String(index + 1)}`,
      })),
      lines: [4, 5, 6].map((_id, index) => lineOf('iframe', '', { ref: `e${String(index + 1)}` })),
      refs: [],
    };
    const siblingPart = (id: number): ScriptingSnapshotPart => ({
      frames: [{ depth: 0, line: 1, owner: 0, ref: 'e4' }],
      lines: [
        lineOf('button', `Sibling ${String(id)}`, { ref: 'e3' }),
        lineOf('iframe', '', { ref: 'e4' }),
      ],
      origin: 'https://pay.example.com',
      refs: [],
    });
    const parts = new Map<number, ScriptingSnapshotPart>([
      [4, siblingPart(4)],
      [5, siblingPart(5)],
      [6, siblingPart(6)],
      [
        7,
        {
          frames: [],
          lines: [lineOf('button', 'Child 7')],
          origin: 'https://pay.example.com',
          refs: [],
        },
      ],
      [
        8,
        {
          frames: [],
          lines: [lineOf('button', 'Child 8')],
          origin: 'https://pay.example.com',
          refs: [],
        },
      ],
      [
        9,
        {
          frames: [],
          lines: [lineOf('button', 'Child 9')],
          origin: 'https://pay.example.com',
          refs: [],
        },
      ],
    ]);
    const { held, readFrame } = heldFrameReads(parts, [4, 5, 6]);
    const splicing = spliceScriptingFrames(
      root,
      undefined,
      scopeOf(
        probeOf({
          0: { origin: 'https://shop.example.com', owners: [4, 5, 6] },
          4: { origin: 'https://pay.example.com', owners: [7], parent: 0 },
          5: { origin: 'https://pay.example.com', owners: [8], parent: 0 },
          6: { origin: 'https://pay.example.com', owners: [9], parent: 0 },
          7: { origin: 'https://pay.example.com', owners: [], parent: 4 },
          8: { origin: 'https://pay.example.com', owners: [], parent: 5 },
          9: { origin: 'https://pay.example.com', owners: [], parent: 6 },
        }),
        readFrame,
        ['https://pay.example.com']
      )
    );

    await flushMicrotasks();
    expect(readFrame.mock.calls.map(([frameId]) => frameId)).toStrictEqual([4, 5, 6]);

    for (const frameId of [6, 5, 4]) {
      held.get(frameId)?.resolve(parts.get(frameId));
    }

    await splicing;
  });

  it('assembles concurrent sibling subtrees in document order when reads finish out of order', async () => {
    const root: ScriptingSnapshotPart = {
      frames: [4, 5, 6].map((_id, index) => ({
        depth: 0,
        line: index,
        owner: index,
        ref: `e${String(index + 1)}`,
      })),
      lines: [4, 5, 6].map((_id, index) => lineOf('iframe', '', { ref: `e${String(index + 1)}` })),
      refs: [],
    };
    const siblingPart = (id: number): ScriptingSnapshotPart => ({
      frames: [{ depth: 0, line: 1, owner: 0, ref: 'e4' }],
      lines: [
        lineOf('button', `Sibling ${String(id)}`, { ref: 'e3' }),
        lineOf('iframe', '', { ref: 'e4' }),
      ],
      origin: 'https://pay.example.com',
      refs: [{ ref: 'e3', selector: `#sibling-${String(id)}` }],
    });
    const childPart = (id: number): ScriptingSnapshotPart => ({
      frames: [],
      lines: [lineOf('button', `Child ${String(id)}`, { ref: 'e1' })],
      origin: 'https://pay.example.com',
      refs: [{ ref: 'e1', selector: `#child-${String(id)}` }],
    });
    const parts = new Map<number, ScriptingSnapshotPart>([
      [4, siblingPart(4)],
      [5, siblingPart(5)],
      [6, siblingPart(6)],
      [7, childPart(7)],
      [8, childPart(8)],
      [9, childPart(9)],
    ]);
    const { held, readFrame } = heldFrameReads(parts, [4, 5, 6, 7, 8, 9]);
    let allocated = 100;
    const splicing = spliceScriptingFrames(root, undefined, {
      ...scopeOf(
        probeOf({
          0: { origin: 'https://shop.example.com', owners: [4, 5, 6] },
          4: { origin: 'https://pay.example.com', owners: [7], parent: 0 },
          5: { origin: 'https://pay.example.com', owners: [8], parent: 0 },
          6: { origin: 'https://pay.example.com', owners: [9], parent: 0 },
          7: { origin: 'https://pay.example.com', owners: [], parent: 4 },
          8: { origin: 'https://pay.example.com', owners: [], parent: 5 },
          9: { origin: 'https://pay.example.com', owners: [], parent: 6 },
        }),
        readFrame,
        ['https://pay.example.com']
      ),
      allocateRef: () => {
        allocated += 1;

        return `e${String(allocated)}`;
      },
    });

    await flushMicrotasks();
    expect(readFrame.mock.calls.map(([frameId]) => frameId)).toStrictEqual([4, 5, 6]);

    for (const frameId of [6, 5, 4]) {
      held.get(frameId)?.resolve(parts.get(frameId));
    }

    await flushMicrotasks();
    expect([...held.keys()].toSorted((left, right) => left - right)).toStrictEqual([4, 5, 6, 7]);

    for (const frameId of [7, 8, 9]) {
      // eslint-disable-next-line no-await-in-loop -- each child read starts after its sibling subtree renders
      await flushMicrotasks();
      expect([...held.keys()].toSorted((left, right) => left - right)).toStrictEqual([
        4,
        5,
        6,
        ...Array.from({ length: frameId - 6 }, (_slot, index) => 7 + index),
      ]);
      held.get(frameId)?.resolve(parts.get(frameId));
    }

    const result = await splicing;

    expect(renderedLines(result.lines)).toStrictEqual([
      '- iframe',
      '  - button "Sibling 4" [ref=e101]',
      '  - iframe',
      '    - button "Child 7" [ref=e103]',
      '- iframe',
      '  - button "Sibling 5" [ref=e104]',
      '  - iframe',
      '    - button "Child 8" [ref=e106]',
      '- iframe',
      '  - button "Sibling 6" [ref=e107]',
      '  - iframe',
      '    - button "Child 9" [ref=e109]',
    ]);
    expect(result.readableFrameIds).toStrictEqual([0, 4, 7, 5, 8, 6, 9]);
    expect(result.refs).toStrictEqual([
      { frameId: 4, ref: 'e101', selector: '#sibling-4' },
      { frameId: 7, ref: 'e103', selector: '#child-7' },
      { frameId: 5, ref: 'e104', selector: '#sibling-5' },
      { frameId: 8, ref: 'e106', selector: '#child-8' },
      { frameId: 6, ref: 'e107', selector: '#sibling-6' },
      { frameId: 9, ref: 'e109', selector: '#child-9' },
    ]);
  });

  it('withholds the sibling past the frame cap when an earlier subtree leaves one read spare', async () => {
    const childIds = Array.from(
      { length: MAX_SCRIPTING_FRAME_READS - 2 },
      (_slot, index) => 100 + index
    );
    const root: ScriptingSnapshotPart = {
      frames: [4, 5, 6].map((_id, index) => ({
        depth: 0,
        line: index,
        owner: index,
        ref: `e${String(index + 1)}`,
      })),
      lines: [4, 5, 6].map((_id, index) => lineOf('iframe', '', { ref: `e${String(index + 1)}` })),
      refs: [],
    };
    const parentPart: ScriptingSnapshotPart = {
      frames: childIds.map((_id, index) => ({
        depth: 0,
        line: index,
        owner: index,
        ref: `e${String(index + 1)}`,
      })),
      lines: childIds.map((_id, index) => lineOf('iframe', '', { ref: `e${String(index + 1)}` })),
      origin: 'https://pay.example.com',
      refs: [],
    };
    const parts = new Map<number, ScriptingSnapshotPart>([
      [4, parentPart],
      [
        5,
        {
          frames: [],
          lines: [lineOf('button', 'Sibling 5')],
          origin: 'https://pay.example.com',
          refs: [],
        },
      ],
      [
        6,
        {
          frames: [],
          lines: [lineOf('button', 'Sibling 6')],
          origin: 'https://pay.example.com',
          refs: [],
        },
      ],
      ...childIds.map(
        id =>
          [
            id,
            {
              frames: [],
              lines: [lineOf('button', `Frame ${String(id)}`)],
              origin: 'https://pay.example.com',
              refs: [],
            },
          ] as const
      ),
    ]);
    const { held, readFrame } = heldFrameReads(parts, [4, 5]);
    const splicing = spliceScriptingFrames(
      root,
      undefined,
      scopeOf(
        probeOf({
          0: { origin: 'https://shop.example.com', owners: [4, 5, 6] },
          4: { origin: 'https://pay.example.com', owners: childIds, parent: 0 },
          5: { origin: 'https://pay.example.com', owners: [], parent: 0 },
          6: { origin: 'https://pay.example.com', owners: [], parent: 0 },
          ...Object.fromEntries(
            childIds.map(id => [id, { origin: 'https://pay.example.com', owners: [], parent: 4 }])
          ),
        }),
        readFrame,
        ['https://pay.example.com']
      )
    );

    await flushMicrotasks();
    expect(readFrame.mock.calls.map(([frameId]) => frameId)).toStrictEqual([4, 5]);

    for (const frameId of [4, 5]) {
      held.get(frameId)?.resolve(parts.get(frameId));
    }

    const result = await splicing;
    const ids = readFrame.mock.calls.map(([frameId]) => frameId);

    expect(ids).toHaveLength(MAX_SCRIPTING_FRAME_READS);
    expect(ids).not.toContain(6);
    expect(renderedLines(result.lines.slice(-1))).toStrictEqual([
      '- iframe [ref=e3] [origin withheld: https://pay.example.com]',
    ]);
  });
});
