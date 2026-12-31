/* eslint-disable import/no-nodejs-modules, max-classes-per-file, max-lines, max-params, no-continue, no-new-func, no-plusplus, typescript/no-implied-eval -- vitest-only behavior check that interprets the Android TerminalView accessibility throttle methods under Node */
/* oxlint-disable unicorn/number-literal-case -- Java-style hex literals are normalized lowercase by the formatter */
import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

const viewSource = stripJavaComments(
  readFileSync(
    new URL('android/src/main/java/com/termux/view/TerminalView.java', import.meta.url),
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
      continue;
    }
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < source.length && source[i] !== '\n') {
        i++;
      }
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) {
        i++;
      }
      i += 2;
      continue;
    }
    result += ch;
    i++;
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
      continue;
    }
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
  throw new Error('Unbalanced braces in Java source');
}

function extractMethod(source: string, name: string): string {
  const pattern = new RegExp(
    `\\b(?:(?:public|private|protected)\\s+)?(?:(?:static|final)\\s+)*[\\w<>\\[\\]]+\\s+${name}\\s*\\(`
  );
  const match = pattern.exec(source);
  if (!match) {
    throw new Error(`Missing Java method: ${name}`);
  }
  const open = source.indexOf('{', match.index);
  const close = findClosingBrace(source, open);
  return source.slice(match.index, close + 1);
}

function extractLongConstant(source: string, name: string): number {
  const pattern = new RegExp(`static\\s+final\\s+long\\s+${name}\\s*=\\s*([\\d_]+)L\\s*;`);
  const match = pattern.exec(source);
  if (!match) {
    throw new Error(`Missing long constant: ${name}`);
  }
  return Number((match[1] ?? '').replaceAll('_', ''));
}

function translateJava(code: string): string {
  let output = code;
  output = output.replaceAll(/\b(?:final\s+)?(?:long|int|boolean|char)\s+(\w+)\s*=/g, 'let $1 =');
  output = output.replaceAll(/\b(?:final\s+)?(?:long|int|boolean|char)\s+(\w+)\s*;/g, 'let $1;');
  output = output.replaceAll(/\s==\s/g, ' === ');
  output = output.replaceAll(/\s!=\s/g, ' !== ');
  return output;
}

function compileMethod(source: string, javaName: string, jsName: string): string {
  const method = extractMethod(source, javaName);
  const header = /^[^(]*\b(\w+)\s*\(([^)]*)\)\s*\{/.exec(method);
  if (!header) {
    throw new Error(`Unsupported Java method header: ${javaName}`);
  }
  const params = (header[2] ?? '')
    .split(',')
    .map(param => param.trim())
    .filter(Boolean)
    .map(param => param.split(/\s+/).pop())
    .join(', ');
  const body = method.slice(method.indexOf('{'));
  return `function ${jsName}(${params}) ${translateJava(body)}`;
}

type RefreshRunnable = { run(): void };

type EmulatorStub = {
  getScreen(): { getActiveTranscriptRows(): number };
  getScrollCounter(): number;
  clearScrollCounter(): void;
};

type ThrottleState = {
  emulator: EmulatorStub | null;
  topRow: number;
  accessibilityEnabled: boolean;
  lastUpdateTime: number;
  pendingRefresh: boolean;
  textSelectionCursorController: null;
};

type ThrottleApi = {
  onScreenUpdated(): void;
  updateAccessibilityContentDescription(): void;
  refreshAccessibilityContentDescription(): void;
  onDetachedFromWindow(): void;
};

type ThrottleHarness = {
  state: ThrottleState;
  api: ThrottleApi;
  runnable: RefreshRunnable;
  throttleMs: number;
  getTextCalls: number;
  setContentDescriptionCalls: string[];
  postDelayedCalls: { runnable: RefreshRunnable; delay: number }[];
  removeCallbacksCalls: RefreshRunnable[];
  invalidateCalls: number;
  pendingTasks(): { runnable: RefreshRunnable; dueAt: number }[];
  updateScreen(): void;
  advance(ms: number): void;
};

function createHarness(options: { accessibilityEnabled?: boolean } = {}): ThrottleHarness {
  const throttleMs = extractLongConstant(
    viewSource,
    'ACCESSIBILITY_CONTENT_DESCRIPTION_THROTTLE_MS'
  );
  const emulator: EmulatorStub = {
    getScreen: () => ({ getActiveTranscriptRows: () => 0 }),
    getScrollCounter: () => 0,
    clearScrollCounter: () => undefined,
  };
  const state: ThrottleState = {
    emulator,
    topRow: 0,
    accessibilityEnabled: options.accessibilityEnabled ?? true,
    lastUpdateTime: -throttleMs,
    pendingRefresh: false,
    textSelectionCursorController: null,
  };
  const clock = { now: 1000 };
  let screenVersion = 0;
  let getTextCalls = 0;
  let invalidateCalls = 0;
  let tasks: { runnable: RefreshRunnable; dueAt: number }[] = [];
  const setContentDescriptionCalls: string[] = [];
  const postDelayedCalls: { runnable: RefreshRunnable; delay: number }[] = [];
  const removeCallbacksCalls: RefreshRunnable[] = [];
  const SystemClock = { uptimeMillis: () => clock.now };

  const getText = (): string => {
    getTextCalls++;
    return `screen-${screenVersion}`;
  };
  const setContentDescription = (value: string): void => {
    setContentDescriptionCalls.push(value);
  };
  const postDelayed = (runnable: RefreshRunnable, delay: number): void => {
    postDelayedCalls.push({ runnable, delay });
    tasks.push({ runnable, dueAt: clock.now + delay });
  };
  const removeCallbacks = (runnable: RefreshRunnable): void => {
    removeCallbacksCalls.push(runnable);
    tasks = tasks.filter(task => task.runnable !== runnable);
  };
  const invalidate = (): void => {
    invalidateCalls++;
  };
  const isSelectingText = (): boolean => false;
  const stopTextSelectionMode = (): void => undefined;
  const awakenScrollBars = (): void => undefined;
  const decrementYTextSelectionCursors = (_count: number): void => undefined;

  const runnable: RefreshRunnable = {
    run: () => {
      api.refreshAccessibilityContentDescription();
    },
  };

  const detachMethod = compileMethod(viewSource, 'onDetachedFromWindow', 'onDetachedFromWindow')
    .replace('super.onDetachedFromWindow();', '')
    .replaceAll(/\bmTextSelectionCursorController\b/g, 'state.textSelectionCursorController');
  const program = [
    compileMethod(viewSource, 'onScreenUpdated', 'onScreenUpdated'),
    compileMethod(
      viewSource,
      'updateAccessibilityContentDescription',
      'updateAccessibilityContentDescription'
    ),
    compileMethod(
      viewSource,
      'refreshAccessibilityContentDescription',
      'refreshAccessibilityContentDescription'
    ),
    detachMethod,
    `return { onScreenUpdated, updateAccessibilityContentDescription, refreshAccessibilityContentDescription, onDetachedFromWindow };`,
  ]
    .join('\n')
    .replaceAll(/\bmEmulator\b/g, 'state.emulator')
    .replaceAll(/\bmTopRow\b/g, 'state.topRow')
    .replaceAll(/\bmAccessibilityEnabled\b/g, 'state.accessibilityEnabled')
    .replaceAll(/\bmLastAccessibilityContentDescriptionUpdateTime\b/g, 'state.lastUpdateTime')
    .replaceAll(/\bmAccessibilityContentDescriptionRefreshPending\b/g, 'state.pendingRefresh')
    .replaceAll(/\bmAccessibilityContentDescriptionRefresh\b/g, 'runnable')
    .replaceAll(/\bACCESSIBILITY_CONTENT_DESCRIPTION_THROTTLE_MS\b/g, 'throttleMs');

  // oxlint-disable-next-line typescript/no-unsafe-call -- Function constructor returns untyped until asserted below
  const factory = new Function(
    'state',
    'clock',
    'runnable',
    'throttleMs',
    'SystemClock',
    'getText',
    'setContentDescription',
    'postDelayed',
    'removeCallbacks',
    'invalidate',
    'isSelectingText',
    'stopTextSelectionMode',
    'awakenScrollBars',
    'decrementYTextSelectionCursors',
    program
  ) as (
    stateArg: ThrottleState,
    clockArg: { now: number },
    runnableArg: RefreshRunnable,
    throttleMsArg: number,
    systemClockArg: { uptimeMillis(): number },
    getTextArg: () => string,
    setContentDescriptionArg: (value: string) => void,
    postDelayedArg: (runnable: RefreshRunnable, delay: number) => void,
    removeCallbacksArg: (runnable: RefreshRunnable) => void,
    invalidateArg: () => void,
    isSelectingTextArg: () => boolean,
    stopTextSelectionModeArg: () => void,
    awakenScrollBarsArg: () => void,
    decrementYTextSelectionCursorsArg: (count: number) => void
  ) => ThrottleApi;

  const api: ThrottleApi = factory(
    state,
    clock,
    runnable,
    throttleMs,
    SystemClock,
    getText,
    setContentDescription,
    postDelayed,
    removeCallbacks,
    invalidate,
    isSelectingText,
    stopTextSelectionMode,
    awakenScrollBars,
    decrementYTextSelectionCursors
  );

  function advance(ms: number): void {
    const target = clock.now + ms;
    for (;;) {
      const dueTask = tasks
        .filter(task => task.dueAt <= target)
        .sort((left, right) => left.dueAt - right.dueAt)[0];
      if (!dueTask) {
        break;
      }
      if (dueTask.dueAt > clock.now) {
        clock.now = dueTask.dueAt;
      }
      tasks = tasks.filter(task => task !== dueTask);
      dueTask.runnable.run();
    }
    clock.now = target;
  }

  return {
    state,
    api,
    runnable,
    throttleMs,
    get getTextCalls() {
      return getTextCalls;
    },
    setContentDescriptionCalls,
    postDelayedCalls,
    removeCallbacksCalls,
    get invalidateCalls() {
      return invalidateCalls;
    },
    pendingTasks: () => tasks.map(task => ({ runnable: task.runnable, dueAt: task.dueAt })),
    updateScreen: () => {
      screenVersion++;
      api.onScreenUpdated();
    },
    advance,
  };
}

describe('Android TerminalView accessibility content-description throttling', () => {
  it('publishes once on a burst within the throttle window and refreshes trailing content', () => {
    const harness = createHarness();
    const { throttleMs } = harness;

    harness.updateScreen();
    expect(harness.getTextCalls).toBe(1);
    expect(harness.setContentDescriptionCalls).toEqual(['screen-1']);
    expect(harness.postDelayedCalls).toHaveLength(0);

    for (let i = 0; i < 10; i++) {
      harness.advance(10);
      harness.updateScreen();
    }

    expect(harness.getTextCalls).toBe(1);
    expect(harness.setContentDescriptionCalls).toEqual(['screen-1']);
    expect(harness.postDelayedCalls).toHaveLength(1);
    expect(harness.postDelayedCalls[0]?.runnable).toBe(harness.runnable);
    expect(harness.postDelayedCalls[0]?.delay).toBe(throttleMs - 10);
    expect(harness.pendingTasks()).toHaveLength(1);

    harness.advance(throttleMs - 10);

    expect(harness.getTextCalls).toBe(2);
    expect(harness.setContentDescriptionCalls).toEqual(['screen-1', 'screen-11']);
    expect(harness.postDelayedCalls).toHaveLength(1);
    expect(harness.pendingTasks()).toHaveLength(0);

    harness.advance(5);
    harness.updateScreen();
    harness.advance(5);
    harness.updateScreen();

    expect(harness.getTextCalls).toBe(2);
    expect(harness.postDelayedCalls).toHaveLength(2);
    expect(harness.postDelayedCalls[1]?.runnable).toBe(harness.runnable);
    expect(harness.postDelayedCalls[1]?.delay).toBe(throttleMs - 95);
    expect(harness.pendingTasks()).toHaveLength(1);
  });

  it('publishes immediately once the throttle window has elapsed', () => {
    const harness = createHarness();

    harness.updateScreen();
    harness.advance(harness.throttleMs);
    harness.updateScreen();

    expect(harness.getTextCalls).toBe(2);
    expect(harness.setContentDescriptionCalls).toEqual(['screen-1', 'screen-2']);
    expect(harness.postDelayedCalls).toHaveLength(0);
  });

  it('does not call getText or setContentDescription when accessibility is disabled', () => {
    const harness = createHarness({ accessibilityEnabled: false });

    for (let i = 0; i < 5; i++) {
      harness.advance(10);
      harness.updateScreen();
    }

    expect(harness.getTextCalls).toBe(0);
    expect(harness.setContentDescriptionCalls).toEqual([]);
    expect(harness.postDelayedCalls).toHaveLength(0);
    expect(harness.invalidateCalls).toBe(5);
  });

  it('returns without side effects when the emulator is null', () => {
    const harness = createHarness();
    harness.state.emulator = null;

    harness.updateScreen();
    harness.advance(500);

    expect(harness.getTextCalls).toBe(0);
    expect(harness.setContentDescriptionCalls).toEqual([]);
    expect(harness.postDelayedCalls).toHaveLength(0);
    expect(harness.invalidateCalls).toBe(0);
  });

  it('flushes the pending refresh and clears pending state on detach', () => {
    const harness = createHarness();

    harness.updateScreen();
    harness.advance(10);
    harness.updateScreen();
    expect(harness.pendingTasks()).toHaveLength(1);

    harness.api.onDetachedFromWindow();

    expect(harness.removeCallbacksCalls).toContain(harness.runnable);
    expect(harness.pendingTasks()).toHaveLength(0);
    expect(harness.state.pendingRefresh).toBe(false);
    expect(harness.getTextCalls).toBe(2);
    expect(harness.setContentDescriptionCalls).toEqual(['screen-1', 'screen-2']);

    harness.advance(500);
    expect(harness.getTextCalls).toBe(2);
    expect(harness.setContentDescriptionCalls).toEqual(['screen-1', 'screen-2']);
    expect(harness.pendingTasks()).toHaveLength(0);
  });
});
