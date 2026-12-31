/* eslint-disable eslint-plugin-import/no-nodejs-modules, eslint-plugin-unicorn/prefer-module -- this test reads the Kotlin module and its JS bridge from disk, the only place their argument contract is observable under vitest */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

const MODULE_SOURCE = readFileSync(
  join(
    __dirname,
    '../../modules/active-agents-live-update/android/src/main/java/com/kilocode/activeagentsliveupdate/ActiveAgentsLiveUpdateModule.kt'
  ),
  'utf8'
);

const BRIDGE_SOURCE = readFileSync(join(__dirname, 'live-update.ts'), 'utf8');

const KOTLIN_DIR = join(
  __dirname,
  '../../modules/active-agents-live-update/android/src/main/java/com/kilocode/activeagentsliveupdate'
);

/** The one home of the durable write queue the module and the receivers share. */
const DURABLE_WRITES_SOURCE = readFileSync(join(KOTLIN_DIR, 'DurableWrites.kt'), 'utf8');

const SESSION_BRIDGE_SOURCE = readFileSync(join(__dirname, 'session-notification.ts'), 'utf8');

/**
 * Expo's `Function` builder declares one overload per arity and stops at eight
 * (expo-modules-core `ObjectDefinitionBuilder`: `reified P0` … `reified P7`). A
 * native `Function` registered with a ninth argument does not resolve any
 * overload, so the Kotlin module fails to compile and `app:assembleDebug` dies
 * — a failure only the native android job sees. The declared arity and the
 * argument list the JS bridge hands across must therefore stay within that
 * limit and agree with each other.
 */
const EXPO_FUNCTION_MAX_ARGS = 8;

/** Commas at nesting depth zero, so `Map<String, Any>` counts as one argument. */
function countTopLevelArgs(list: string): number {
  const trimmed = list.trim();
  if (trimmed === '') {
    return 0;
  }
  let depth = 0;
  let args = 1;
  for (const char of trimmed) {
    if (char === '<' || char === '(' || char === '[' || char === '{') {
      depth += 1;
    } else if (char === '>' || char === ')' || char === ']' || char === '}') {
      depth -= 1;
    } else if (char === ',' && depth === 0) {
      args += 1;
    }
  }
  return args;
}

/** The arity the Kotlin `Function("<name>") { … }` lambda declares. */
function declaredArity(name: string): number {
  const marker = `Function("${name}") {`;
  const start = MODULE_SOURCE.indexOf(marker);
  expect(start, `${marker} is missing from the native module`).toBeGreaterThan(-1);
  const body = MODULE_SOURCE.slice(start + marker.length);
  const arrow = body.indexOf('->');
  const close = body.indexOf('\n    }');
  expect(close).toBeGreaterThan(-1);
  if (arrow === -1 || arrow > close) {
    return 0;
  }
  return countTopLevelArgs(body.slice(0, arrow));
}

/** Field names and nullability from the TypeScript `LiveUpdateCard` type. */
function parseTsLiveUpdateCard(source: string): Map<string, boolean> {
  const typeBody = /export type LiveUpdateCard = \{([\s\S]*?)\n\};/.exec(source)?.[1];
  expect(typeBody, 'LiveUpdateCard type is missing from live-update.ts').toBeDefined();
  const fields = new Map<string, boolean>();
  if (typeBody === undefined) {
    return fields;
  }
  for (const line of typeBody.split('\n')) {
    const field = /^\s*(\w+)\s*:\s*(.+);\s*$/.exec(line);
    const name = field?.[1];
    const type = field?.[2];
    if (name !== undefined && type !== undefined) {
      fields.set(name, /\|\s*null\b/.test(type));
    }
  }
  return fields;
}

/** Field names and nullability from the Kotlin `LiveUpdateCard : Record` fields. */
function parseKotlinLiveUpdateCard(source: string): Map<string, boolean> {
  const classBody = /class LiveUpdateCard : Record \{([\s\S]*?)\n\}/.exec(source)?.[1];
  expect(classBody, 'LiveUpdateCard class is missing from the native module').toBeDefined();
  const fields = new Map<string, boolean>();
  if (classBody === undefined) {
    return fields;
  }
  for (const match of classBody.matchAll(/@Field\s+val\s+(\w+)\s*:\s*[A-Za-z0-9_]+(\?)?/g)) {
    const name = match[1];
    if (name !== undefined) {
      fields.set(name, match[2] === '?');
    }
  }
  return fields;
}

/** The argument count the JS wrapper passes to `nativeModule?.<name>(…)` or `nativeModule.<name>(…)`. */
function bridgedArity(name: string, source = BRIDGE_SOURCE): number {
  const markers = [`nativeModule?.${name}(`, `nativeModule.${name}(`, `nativeModule()?.${name}(`];
  const found = markers.find(marker => source.includes(marker)) ?? `nativeModule?.${name}(`;
  const start = source.indexOf(found);

  expect(start, `${found} is missing from the bridge`).toBeGreaterThan(-1);
  const args = source.slice(start + found.length);
  let depth = 1;
  let end = -1;
  for (let index = 0; index < args.length; index += 1) {
    const char = args[index];
    if (char === '(') {
      depth += 1;
    } else if (char === ')') {
      depth -= 1;
      if (depth === 0) {
        end = index;
        break;
      }
    }
  }
  expect(end).toBeGreaterThan(-1);
  return countTopLevelArgs(args.slice(0, end));
}

/**
 * One registration in the module's `definition()`, from its builder call to the
 * next one. `AsyncFunction("x") {` still contains the `Function("x") {` marker
 * `declaredArity` looks for; this helper reads whichever builder is used so a
 * test can assert the queue attached to a single entry point.
 */
function registration(name: string): string {
  const builder = new RegExp(`(?:Async)?Function\\("${name}"\\)\\s*\\{`);
  const start = MODULE_SOURCE.search(builder);
  expect(start, `${name} is not registered on the native module`).toBeGreaterThan(-1);
  const marker = builder.exec(MODULE_SOURCE.slice(start));
  const after = marker === null ? MODULE_SOURCE.length : start + marker[0].length;
  const next = /(?:Async)?Function\("/.exec(MODULE_SOURCE.slice(after));
  return MODULE_SOURCE.slice(start, next === null ? MODULE_SOURCE.length : after + next.index);
}

describe('ActiveAgentsLiveUpdate native bridge arity', () => {
  it('keeps every native Function within Expo’s eight-argument builder limit', () => {
    for (const name of [
      'isPromotionCapable',
      'isDeviceLocked',
      'start',
      'update',
      'end',
      'setWidgetSnapshot',
      'setWidgetSnapshotWithRedraw',
      'getWidgetSnapshot',
      'postSession',
      'dismissSession',
      'pruneSessions',
      'getSessionCards',
    ]) {
      expect(declaredArity(name), `${name} declares too many arguments`).toBeLessThanOrEqual(
        EXPO_FUNCTION_MAX_ARGS
      );
    }
  });

  it('passes exactly the arguments the native Function declares', () => {
    expect(bridgedArity('start')).toBe(declaredArity('start'));
    expect(bridgedArity('update')).toBe(declaredArity('update'));
    expect(bridgedArity('setWidgetSnapshot')).toBe(declaredArity('setWidgetSnapshot'));
    expect(bridgedArity('setWidgetSnapshotWithRedraw')).toBe(
      declaredArity('setWidgetSnapshotWithRedraw')
    );
    expect(declaredArity('setWidgetSnapshotWithRedraw')).toBe(3);
  });

  it('keeps the TypeScript and Kotlin LiveUpdateCard schema in parity', () => {
    const tsFields = parseTsLiveUpdateCard(BRIDGE_SOURCE);
    const kotlinFields = parseKotlinLiveUpdateCard(MODULE_SOURCE);
    expect(tsFields.size).toBeGreaterThan(0);
    expect([...kotlinFields.entries()]).toEqual([...tsFields.entries()]);
  });

  it('exposes the device-lock read synchronously with no arguments', () => {
    expect(declaredArity('isDeviceLocked')).toBe(0);
    expect(bridgedArity('isDeviceLocked')).toBe(0);
    const block = registration('isDeviceLocked');
    expect(block).toContain('Function("isDeviceLocked") {');
    expect(block).toContain('ApprovalGate.isDeviceLocked(context)');
    expect(block).not.toContain('.runOnQueue(');
  });

  /**
   * The session card crosses the bridge as JSON text: the record converter
   * rejects a null inside an object argument, and a card carries nullable
   * fields. Both sides must agree on the argument count and on the text form.
   */
  it('passes the session card as JSON text with matching arity', () => {
    expect(declaredArity('postSession')).toBe(2);
    expect(declaredArity('dismissSession')).toBe(1);
    expect(declaredArity('pruneSessions')).toBe(1);
    expect(declaredArity('getSessionCards')).toBe(0);
    for (const name of ['postSession', 'dismissSession', 'pruneSessions', 'getSessionCards']) {
      expect(SESSION_BRIDGE_SOURCE, `${name} must be called from the session bridge`).toContain(
        `nativeModule?.${name}(`
      );
    }

    expect(SESSION_BRIDGE_SOURCE).toContain('JSON.stringify(card)');
    expect(SESSION_BRIDGE_SOURCE).toContain('JSON.stringify(keep)');
    expect(MODULE_SOURCE).toContain(
      'SessionNotifications.post(context, sessionCardFromJson(cardJson)'
    );
    expect(MODULE_SOURCE).toContain('SessionNotifications.prune(context, keepJson)');
  });

  it('runs every session write on the module queue and keeps the read synchronous', () => {
    for (const name of ['postSession', 'dismissSession', 'pruneSessions']) {
      const block = registration(name);
      expect(block, `${name} must be an AsyncFunction`).toContain(`AsyncFunction("${name}") {`);
      expect(block, `${name} must run on the module queue`).toContain('.runOnQueue(moduleQueue)');
    }
    const read = registration('getSessionCards');
    expect(read, 'getSessionCards must stay a synchronous Function').toContain(
      'Function("getSessionCards") {'
    );
    expect(read, 'getSessionCards must not be queued').not.toContain('.runOnQueue(');
  });
});

/**
 * The durable write path — a prefs fsync plus one or more binder round-trips —
 * must not run on the JavaScript thread, and the JS bridge declares these
 * entry points `void`, so a rejection would reach nobody. Every write runs on
 * one single-thread executor, shared by every module instance in the process
 * so no instance's queued write can land after a replacement's newer write.
 */
describe('ActiveAgentsLiveUpdate durable write queue', () => {
  it('owns one single-thread executor, not a pool or the UI thread', () => {
    // Queues.DEFAULT is a pool and Queues.MAIN would put the fsync on the UI
    // thread, so neither satisfies the finding.
    expect((DURABLE_WRITES_SOURCE.match(/newSingleThreadExecutor/g) ?? []).length).toBe(1);
    expect(DURABLE_WRITES_SOURCE).toContain('Thread(it, "active-agents-live-update")');
    expect(DURABLE_WRITES_SOURCE).toContain('asCoroutineDispatcher()');
    expect(MODULE_SOURCE, 'the module must not declare an executor of its own').not.toContain(
      'newSingleThreadExecutor'
    );
  });

  it('runs every durable write on that queue', () => {
    for (const name of ['start', 'update', 'end']) {
      const block = registration(name);
      expect(block, `${name} must be an AsyncFunction`).toMatch(
        new RegExp(`^AsyncFunction\\("${name}"\\)`)
      );
      expect(block, `${name} must run on the module queue`).toContain('.runOnQueue(moduleQueue)');
      expect(block, `${name} must not stay on the default or main queue`).not.toContain('Queues.');
      expect(block, `${name} must log a failure instead of throwing`).toContain(
        'DurableWrites.durable'
      );
    }
    expect(MODULE_SOURCE, 'the module queue must be the shared queue').toContain(
      'CoroutineScope(DurableWrites.dispatcher)'
    );

    // `setWidgetSnapshot` keeps the durable commit on the queue but records the
    // snapshot on the JS thread first, so a read in the same turn as the write
    // sees the value the JS side just issued instead of the pre-write storage.
    const write = registration('setWidgetSnapshot');
    expect(write, 'setWidgetSnapshot must stay a synchronous Function').toMatch(
      /^Function\("setWidgetSnapshot"\)/
    );
    expect(write, 'setWidgetSnapshot must hand its durable body to the coalescer').toContain(
      'WidgetSnapshotWriteQueue.submit(context, snapshot, expiresAt.toLong())'
    );
    expect(write, 'setWidgetSnapshot must not schedule one task per call').not.toContain(
      'DurableWrites.queue.execute'
    );
    expect(write, 'the JS thread must not run the prefs commit itself').not.toContain('.commit()');
    expect(write, 'setWidgetSnapshot must not stay on the default or main queue').not.toContain(
      'Queues.'
    );
  });

  it('coalesces burst widget snapshots through one process-wide drain task', () => {
    const coalescer = MODULE_SOURCE.slice(
      MODULE_SOURCE.indexOf('internal object WidgetSnapshotWriteQueue')
    );
    expect(coalescer, 'the coalescer must be a process-wide top-level object').toContain(
      'internal object WidgetSnapshotWriteQueue'
    );
    expect(coalescer).toContain('@Synchronized');
    expect(coalescer).toContain(
      'pending = PendingSnapshot(context, snapshot, expiresAt, redrawTimes)'
    );
    expect(coalescer).toContain('if (scheduled) {');
    expect(coalescer).toContain('scheduled = true');
    expect(coalescer.match(/DurableWrites\.queue\.execute/g) ?? []).toHaveLength(1);
    expect(coalescer).toMatch(/while \(true\) \{\s*val next = takePending\(\) \?: return/);
    expect(coalescer).toMatch(/if \(item == null\) \{\s*scheduled = false/);
    expect(coalescer).toContain('DurableWrites.durable {');
  });

  it('hands the redraw boundaries through the same latest-state coalescer', () => {
    const write = registration('setWidgetSnapshotWithRedraw');
    expect(write, 'setWidgetSnapshotWithRedraw must stay a synchronous Function').toMatch(
      /^Function\("setWidgetSnapshotWithRedraw"\)/
    );
    expect(write).toContain('widgetSnapshot = snapshot');
    expect(write).toContain(
      'WidgetSnapshotWriteQueue.submit(context, snapshot, expiresAt.toLong(), redrawTimes)'
    );
    expect(write).not.toContain('.commit()');
    expect(MODULE_SOURCE).toContain(
      'WidgetSnapshotWriteQueue.submit(context, snapshot, expiresAt.toLong(), redrawTimes)'
    );
  });

  it('answers a read with the write the JS side last issued', () => {
    const write = registration('setWidgetSnapshot');
    expect(write, 'setWidgetSnapshot must record the snapshot it carries').toMatch(
      /widgetSnapshot\s*=\s*snapshot/
    );

    const read = registration('getWidgetSnapshot');
    expect(read, 'getWidgetSnapshot must stay a synchronous Function').toMatch(
      /^Function\("getWidgetSnapshot"\)/
    );
    const recorded = read.indexOf('widgetSnapshot');
    const fallback = read.indexOf('ActiveAgentsDeadlineReceiver.getWidgetSnapshot(');
    expect(recorded, 'getWidgetSnapshot must consult the recorded snapshot').toBeGreaterThan(-1);
    expect(fallback, 'getWidgetSnapshot must fall back to persisted storage').toBeGreaterThan(-1);
    expect(
      recorded,
      'the recorded snapshot must be returned before the persisted read'
    ).toBeLessThan(fallback);
  });

  it('keeps the synchronous read path on the JS thread', () => {
    // A Promise form would change the JS bridge and its consumers
    // (`live-update.ts`, `register.ts`, `android-sink.ts`), which this item
    // does not own.
    for (const name of [
      'isPromotionCapable',
      'isDndAccessGranted',
      'getWidgetSnapshot',
      'getPostedChannel',
    ]) {
      const block = registration(name);
      expect(block, `${name} must stay a synchronous Function`).toMatch(
        new RegExp(`^Function\\("${name}"\\)`)
      );
      expect(block, `${name} must not be queued`).not.toContain('.runOnQueue(');
    }
  });

  it('keeps the queue process-wide so a replacement caller cannot race it', () => {
    // Destroying a module cannot drain its queue, so a per-instance executor
    // would let a replaced caller's already-queued write land after the newer
    // one. One shared queue keeps every durable write — the module's and a
    // receiver's — in submission order, and nothing may stop it: the work a
    // replacement queued would otherwise never run.
    expect(DURABLE_WRITES_SOURCE, 'the queue must be one shared executor').toMatch(
      /val queue: ExecutorService =/
    );
    expect(DURABLE_WRITES_SOURCE, 'the queue must live in one process-wide object').toContain(
      'internal object DurableWrites'
    );
    expect(DURABLE_WRITES_SOURCE, 'no lifecycle hook may stop the shared queue').not.toContain(
      '.shutdown()'
    );
    expect(MODULE_SOURCE, 'no lifecycle hook may stop the shared queue').not.toContain(
      '.shutdown()'
    );
  });
});
