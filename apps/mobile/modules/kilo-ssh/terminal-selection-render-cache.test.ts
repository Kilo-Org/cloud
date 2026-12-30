/* eslint-disable import/no-nodejs-modules, max-classes-per-file, max-lines, max-params, no-plusplus, no-new-func, typescript/no-implied-eval -- vitest-only behavior check that interprets the Android TextSelectionCursorController render-cache methods under Node */
import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

const controllerSource = stripJavaComments(
  readFileSync(
    new URL(
      'android/src/main/java/com/termux/view/textselection/TextSelectionCursorController.java',
      import.meta.url
    ),
    'utf8'
  )
);

function stripJavaComments(source: string): string {
  let result = '';
  for (let i = 0; i < source.length;) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === '"' || ch === "'") {
      const quote = ch;
      result += ch;
      i++;
      while (i < source.length) {
        const current = source[i];
        result += current;
        i++;
        if (current === '\\' && i < source.length) {
          result += source[i];
          i++;
        } else if (current === quote) {
          break;
        }
      }
    } else if (ch === '/' && next === '/') {
      i += 2;
      while (i < source.length && source[i] !== '\n') {
        i++;
      }
    } else if (ch === '/' && next === '*') {
      i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) {
        i++;
      }
      i += 2;
    } else {
      result += ch;
      i++;
    }
  }
  return result;
}

function findClosingBrace(source: string, openIndex: number): number {
  let depth = 0;
  for (let i = openIndex; i < source.length;) {
    const ch = source[i];
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i++;
      while (i < source.length) {
        const current = source[i];
        i++;
        if (current === '\\' && i < source.length) {
          i++;
        } else if (current === quote) {
          break;
        }
      }
    } else {
      if (ch === '{') {
        depth++;
      }
      if (ch === '}') {
        depth--;
        if (depth === 0) {
          return i;
        }
      }
      i++;
    }
  }
  throw new Error('Unbalanced braces in Java source');
}

function extractMethod(source: string, name: string): string {
  const pattern = new RegExp(
    `\\b(?:public|private|protected)\\s+(?:(?:static|final)\\s+)*[\\w<>\\[\\]]+\\s+${name}\\s*\\(`
  );
  const match = pattern.exec(source);
  if (!match) {
    throw new Error(`Missing Java method: ${name}`);
  }
  const open = source.indexOf('{', match.index);
  const close = findClosingBrace(source, open);
  return source.slice(match.index, close + 1);
}

function translateJava(code: string): string {
  let output = code;
  output = output.replaceAll(/\b(?:final\s+)?(?:long|int|float|boolean)\s+(\w+)\s*=/g, 'let $1 =');
  output = output.replaceAll(/\b(\d+)\.f\b/g, '$1');
  output = output.replaceAll(/\b(\d[\d_]*)L\b/g, (_match, digits: string) =>
    digits.replaceAll('_', '')
  );
  output = output.replaceAll('.length()', '.length');
  return output;
}

function translateInstanceMethod(source: string, name: string): string {
  const method = extractMethod(source, name);
  const header = /^[^(]*\b(\w+)\s*\(([^)]*)\)\s*\{/.exec(method);
  if (!header) {
    throw new Error(`Unsupported Java method header: ${name}`);
  }
  const rawParams = header[2] ?? '';
  const params = rawParams
    .split(',')
    .map(param => param.trim())
    .filter(Boolean)
    .map(param => param.split(/\s+/).pop())
    .join(', ');
  const body = method.slice(method.indexOf('{'));
  return `function ${header[1]}(${params}) ${translateJava(body)}`;
}

const STATE_FIELDS = [
  'mSelX1',
  'mSelX2',
  'mSelY1',
  'mSelY2',
  'mIsSelectingText',
  'mShowStartTime',
  'mActionMode',
  'mRenderGeometryValid',
  'mRenderedSelX1',
  'mRenderedSelX2',
  'mRenderedSelY1',
  'mRenderedSelY2',
  'mRenderedTopRow',
  'mRenderedFontWidth',
  'mRenderedFontLineSpacing',
  'mRenderedViewWidth',
  'mRenderedViewHeight',
  'mRenderedWindowX',
  'mRenderedWindowY',
  'mRenderWindowLocation',
] as const;

function translateControllerMethods(source: string): string {
  let program = [
    translateInstanceMethod(source, 'render'),
    translateInstanceMethod(source, 'show'),
    translateInstanceMethod(source, 'hide'),
    translateInstanceMethod(source, 'isActive'),
  ].join('\n');
  for (const field of STATE_FIELDS) {
    program = program.replaceAll(new RegExp(`\\b${field}\\b`, 'g'), `state.${field}`);
  }
  program = program.replaceAll(/\bmStartHandle\b/g, 'state.startHandle');
  program = program.replaceAll(/\bmEndHandle\b/g, 'state.endHandle');
  program = program.replaceAll(/\bSystem\.currentTimeMillis\(\)/g, 'clock.now');
  return program;
}

type WorkCounters = {
  startPositions: number;
  endPositions: number;
  invalidations: number;
  finishes: number;
  handleHides: number;
  windowLocationRefs: unknown[];
};

type FakeHandle = {
  showing: boolean;
  dragging: boolean;
  positionAtCursor(cx: number, cy: number, forceOrientationCheck: boolean): void;
  isShowing(): boolean;
  isDragging(): boolean;
  hide(): void;
};

type FakeActionMode = {
  invalidate(): void;
  finish(): void;
};

type GeometryMetrics = {
  topRow: number;
  fontWidth: number;
  fontLineSpacing: number;
  width: number;
  height: number;
};

type FakeTerminalView = {
  mRenderer: {
    getFontWidth(): number;
    getFontLineSpacing(): number;
  };
  getLocationInWindow(coords: number[]): void;
  getTopRow(): number;
  getWidth(): number;
  getHeight(): number;
};

type ControllerState = {
  mSelX1: number;
  mSelX2: number;
  mSelY1: number;
  mSelY2: number;
  mIsSelectingText: boolean;
  mShowStartTime: number;
  mActionMode: FakeActionMode | null;
  mRenderGeometryValid: boolean;
  mRenderedSelX1: number;
  mRenderedSelX2: number;
  mRenderedSelY1: number;
  mRenderedSelY2: number;
  mRenderedTopRow: number;
  mRenderedFontWidth: number;
  mRenderedFontLineSpacing: number;
  mRenderedViewWidth: number;
  mRenderedViewHeight: number;
  mRenderedWindowX: number;
  mRenderedWindowY: number;
  mRenderWindowLocation: number[];
  startHandle: FakeHandle;
  endHandle: FakeHandle;
};

type SelectionPoint = { col: number; row: number };

type ControllerMethods = {
  render(): void;
  show(event: unknown): void;
  hide(): boolean;
  isActive(): boolean;
};

type RenderCacheHarness = {
  state: ControllerState;
  terminalView: FakeTerminalView;
  counters: WorkCounters;
  metrics: GeometryMetrics;
  windowLocation: { x: number; y: number };
  clock: { now: number };
  selection: SelectionPoint;
  methods: ControllerMethods;
  makeActionMode(): FakeActionMode;
};

function createHandle(label: 'start' | 'end', counters: WorkCounters): FakeHandle {
  const handle: FakeHandle = {
    showing: true,
    dragging: false,
    positionAtCursor: () => {
      if (label === 'start') {
        counters.startPositions++;
      } else {
        counters.endPositions++;
      }
      handle.showing = true;
    },
    isShowing: () => handle.showing,
    isDragging: () => handle.dragging,
    hide: () => {
      counters.handleHides++;
      handle.showing = false;
    },
  };
  return handle;
}

function createHarness(): RenderCacheHarness {
  const counters: WorkCounters = {
    startPositions: 0,
    endPositions: 0,
    invalidations: 0,
    finishes: 0,
    handleHides: 0,
    windowLocationRefs: [],
  };
  const metrics: GeometryMetrics = {
    topRow: 0,
    fontWidth: 8.5,
    fontLineSpacing: 17,
    width: 400,
    height: 800,
  };
  const windowLocation = { x: 12, y: 34 };
  const clock = { now: 1_000_000 };
  const selection: SelectionPoint = { col: 3, row: 2 };
  const makeActionMode = (): FakeActionMode => ({
    invalidate: () => {
      counters.invalidations++;
    },
    finish: () => {
      counters.finishes++;
    },
  });
  const state: ControllerState = {
    mSelX1: -1,
    mSelX2: -1,
    mSelY1: -1,
    mSelY2: -1,
    mIsSelectingText: false,
    mShowStartTime: 0,
    mActionMode: null,
    mRenderGeometryValid: false,
    mRenderedSelX1: -1,
    mRenderedSelX2: -1,
    mRenderedSelY1: -1,
    mRenderedSelY2: -1,
    mRenderedTopRow: 0,
    mRenderedFontWidth: 0,
    mRenderedFontLineSpacing: 0,
    mRenderedViewWidth: 0,
    mRenderedViewHeight: 0,
    mRenderedWindowX: 0,
    mRenderedWindowY: 0,
    mRenderWindowLocation: [0, 0],
    startHandle: createHandle('start', counters),
    endHandle: createHandle('end', counters),
  };
  const terminalView: FakeTerminalView = {
    mRenderer: {
      getFontWidth: () => metrics.fontWidth,
      getFontLineSpacing: () => metrics.fontLineSpacing,
    },
    getLocationInWindow: coords => {
      counters.windowLocationRefs.push(coords);
      coords[0] = windowLocation.x;
      coords[1] = windowLocation.y;
    },
    getTopRow: () => metrics.topRow,
    getWidth: () => metrics.width,
    getHeight: () => metrics.height,
  };
  const setInitialTextSelectionPosition = (): void => {
    state.mSelX1 = selection.col;
    state.mSelX2 = selection.col;
    state.mSelY1 = selection.row;
    state.mSelY2 = selection.row;
  };
  const setActionModeCallBacks = (): void => {
    state.mActionMode = makeActionMode();
  };
  const program = translateControllerMethods(controllerSource);
  const source = [`'use strict';`, program, `return { render, show, hide, isActive };`].join('\n');
  const factory = new Function(
    'state',
    'terminalView',
    'clock',
    'setInitialTextSelectionPosition',
    'setActionModeCallBacks',
    source
  ) as (
    stateArg: ControllerState,
    terminalViewArg: FakeTerminalView,
    clockArg: { now: number },
    setInitialArg: () => void,
    setActionModeArg: () => void
  ) => ControllerMethods;
  const methods = factory(
    state,
    terminalView,
    clock,
    setInitialTextSelectionPosition,
    setActionModeCallBacks
  );
  return {
    state,
    terminalView,
    counters,
    metrics,
    windowLocation,
    clock,
    selection,
    methods,
    makeActionMode,
  };
}

function snapshot(counters: WorkCounters): {
  startPositions: number;
  endPositions: number;
  invalidations: number;
} {
  return {
    startPositions: counters.startPositions,
    endPositions: counters.endPositions,
    invalidations: counters.invalidations,
  };
}

describe('Android TextSelectionCursorController render geometry cache', () => {
  it('skips handle repositioning and ActionMode invalidation on repeated redraws', () => {
    const harness = createHarness();
    harness.selection.col = 3;
    harness.selection.row = 2;
    harness.methods.show({});
    const afterShow = snapshot(harness.counters);
    expect(afterShow.startPositions).toBe(1);
    expect(afterShow.endPositions).toBe(1);
    expect(afterShow.invalidations).toBe(0);

    harness.methods.render();
    const afterFirstRender = snapshot(harness.counters);
    expect(afterFirstRender).toEqual({
      startPositions: 2,
      endPositions: 2,
      invalidations: 1,
    });

    for (let i = 0; i < 6; i++) {
      harness.methods.render();
    }
    expect(snapshot(harness.counters)).toEqual(afterFirstRender);
    expect(harness.counters.windowLocationRefs).toHaveLength(7);
    expect(new Set(harness.counters.windowLocationRefs).size).toBe(1);
    expect(harness.state.mRenderWindowLocation).toHaveLength(2);
  });

  it('repositions both handles and invalidates once for every geometry change', () => {
    const harness = createHarness();
    harness.methods.show({});
    harness.methods.render();

    const mutations: [string, () => void][] = [
      [
        'start column',
        () => {
          harness.state.mSelX1++;
        },
      ],
      [
        'end column',
        () => {
          harness.state.mSelX2++;
        },
      ],
      [
        'start row',
        () => {
          harness.state.mSelY1++;
        },
      ],
      [
        'end row',
        () => {
          harness.state.mSelY2++;
        },
      ],
      [
        'scroll topRow',
        () => {
          harness.metrics.topRow--;
        },
      ],
      [
        'font width',
        () => {
          harness.metrics.fontWidth += 0.5;
        },
      ],
      [
        'font line spacing',
        () => {
          harness.metrics.fontLineSpacing += 1;
        },
      ],
      [
        'view width',
        () => {
          harness.metrics.width += 1;
        },
      ],
      [
        'view height',
        () => {
          harness.metrics.height += 1;
        },
      ],
      [
        'window X',
        () => {
          harness.windowLocation.x += 1;
        },
      ],
      [
        'window Y',
        () => {
          harness.windowLocation.y += 1;
        },
      ],
    ];

    for (const [label, mutate] of mutations) {
      const before = snapshot(harness.counters);
      mutate();
      harness.methods.render();
      expect(snapshot(harness.counters), label).toEqual({
        startPositions: before.startPositions + 1,
        endPositions: before.endPositions + 1,
        invalidations: before.invalidations + 1,
      });
      harness.methods.render();
      expect(snapshot(harness.counters), `${label} repeat`).toEqual({
        startPositions: before.startPositions + 1,
        endPositions: before.endPositions + 1,
        invalidations: before.invalidations + 1,
      });
    }
  });

  it('repositions handles when either handle is not showing even if geometry matches', () => {
    const harness = createHarness();
    harness.methods.show({});
    harness.methods.render();
    const baseline = snapshot(harness.counters);

    harness.state.startHandle.showing = false;
    harness.methods.render();
    expect(snapshot(harness.counters)).toEqual({
      startPositions: baseline.startPositions + 1,
      endPositions: baseline.endPositions + 1,
      invalidations: baseline.invalidations + 1,
    });
    harness.methods.render();
    const recovered = snapshot(harness.counters);
    expect(recovered.startPositions).toBe(baseline.startPositions + 1);

    harness.state.endHandle.showing = false;
    harness.methods.render();
    expect(snapshot(harness.counters)).toEqual({
      startPositions: recovered.startPositions + 1,
      endPositions: recovered.endPositions + 1,
      invalidations: recovered.invalidations + 1,
    });
  });

  it('bypasses cache while either handle is dragging and revalidates after drag ends', () => {
    const harness = createHarness();
    harness.methods.show({});
    harness.methods.render();

    for (const handle of [harness.state.startHandle, harness.state.endHandle]) {
      handle.dragging = true;
      for (let i = 1; i <= 3; i++) {
        const before = snapshot(harness.counters);
        harness.methods.render();
        expect(snapshot(harness.counters)).toEqual({
          startPositions: before.startPositions + 1,
          endPositions: before.endPositions + 1,
          invalidations: before.invalidations + 1,
        });
      }

      handle.dragging = false;
      const afterRelease = snapshot(harness.counters);
      harness.methods.render();
      expect(snapshot(harness.counters)).toEqual({
        startPositions: afterRelease.startPositions + 1,
        endPositions: afterRelease.endPositions + 1,
        invalidations: afterRelease.invalidations + 1,
      });

      const afterRevalidation = snapshot(harness.counters);
      harness.methods.render();
      expect(snapshot(harness.counters)).toEqual(afterRevalidation);
    }
  });

  it('is a no-op when inactive and tolerates a null ActionMode', () => {
    const harness = createHarness();
    harness.methods.render();
    expect(snapshot(harness.counters)).toEqual({
      startPositions: 0,
      endPositions: 0,
      invalidations: 0,
    });

    harness.methods.show({});
    harness.state.mActionMode = null;
    harness.methods.render();
    expect(snapshot(harness.counters)).toEqual({
      startPositions: 2,
      endPositions: 2,
      invalidations: 0,
    });
    harness.methods.render();
    expect(snapshot(harness.counters)).toEqual({
      startPositions: 2,
      endPositions: 2,
      invalidations: 0,
    });
  });

  it('resets cached geometry on show and hide', () => {
    const harness = createHarness();
    harness.selection.col = 4;
    harness.selection.row = 1;
    harness.methods.show({});
    harness.methods.render();
    harness.methods.render();
    const beforeReshow = snapshot(harness.counters);
    expect(beforeReshow).toEqual({
      startPositions: 2,
      endPositions: 2,
      invalidations: 1,
    });

    harness.methods.show({});
    expect(snapshot(harness.counters)).toEqual({
      startPositions: 3,
      endPositions: 3,
      invalidations: 1,
    });
    harness.methods.render();
    expect(snapshot(harness.counters)).toEqual({
      startPositions: 4,
      endPositions: 4,
      invalidations: 2,
    });
    harness.methods.render();
    expect(snapshot(harness.counters)).toEqual({
      startPositions: 4,
      endPositions: 4,
      invalidations: 2,
    });

    harness.clock.now += 1_000;
    expect(harness.methods.hide()).toBe(true);
    harness.state.mIsSelectingText = true;
    harness.state.mSelX1 = 4;
    harness.state.mSelX2 = 4;
    harness.state.mSelY1 = 1;
    harness.state.mSelY2 = 1;
    harness.state.startHandle.showing = true;
    harness.state.endHandle.showing = true;
    harness.state.mActionMode = harness.makeActionMode();
    harness.methods.render();
    expect(snapshot(harness.counters)).toEqual({
      startPositions: 5,
      endPositions: 5,
      invalidations: 3,
    });
  });
});
