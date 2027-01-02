/* eslint-disable eslint-plugin-import/no-nodejs-modules, eslint-plugin-unicorn/prefer-module -- this test reads the Kotlin receiver from disk, which is the only place its wake-lock order is observable */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

const RECEIVER_SOURCE = readFileSync(
  join(
    __dirname,
    '../../modules/active-agents-live-update/android/src/main/java/com/kilocode/activeagentsliveupdate/ActiveAgentsApproveReceiver.kt'
  ),
  'utf8'
);

function methodBody(source: string, signature: string): string {
  const signatureIndex = source.indexOf(signature);
  expect(signatureIndex).toBeGreaterThan(-1);
  const bodyMarker = source.indexOf(') {', signatureIndex);
  expect(bodyMarker).toBeGreaterThan(-1);
  const openBrace = bodyMarker + 2;
  let depth = 0;
  for (let index = openBrace; index < source.length; index += 1) {
    if (source[index] === '{') {
      depth += 1;
    } else if (source[index] === '}') {
      depth -= 1;
      if (depth === 0) {
        return source.slice(openBrace + 1, index);
      }
    }
  }
  throw new Error(`Unterminated method body for ${signature}`);
}

const DISPATCH_BODY = methodBody(RECEIVER_SOURCE, 'internal fun dispatch(');
const ON_RECEIVE_BODY = methodBody(RECEIVER_SOURCE, 'override fun onReceive(');

/**
 * The receiver runs only on Android, which no harness reaches under vitest, so
 * the source is the only place its contract is observable. `HeadlessJsTaskService`
 * exposes no public release for the lock `acquireWakeLockNow` takes — the task
 * service releases it in `onDestroy` — so a lock taken before a refused
 * `startService` (API 26+ background service limits) is never released. The
 * order in the dispatch body is therefore the contract.
 */
describe('ActiveAgentsApproveReceiver', () => {
  it('takes the wake lock only after the service start is accepted', () => {
    const start = DISPATCH_BODY.indexOf('startApproveService()');
    const wakeLock = DISPATCH_BODY.indexOf('acquireWakeLock()');
    expect(start).toBeGreaterThan(-1);
    expect(wakeLock).toBeGreaterThan(start);
  });

  it('cannot let a refused start escape with the lock still held', () => {
    // The start must sit in a try whose catch gives up before the lock is taken:
    // a throw otherwise escapes `onReceive` and leaves the static lock held.
    const tryIndex = DISPATCH_BODY.indexOf('try {');
    const start = DISPATCH_BODY.indexOf('startApproveService()');
    const catchIndex = DISPATCH_BODY.indexOf('catch (');
    const wakeLock = DISPATCH_BODY.indexOf('acquireWakeLock()');
    expect(tryIndex).toBeGreaterThan(-1);
    expect(start).toBeGreaterThan(tryIndex);
    expect(catchIndex).toBeGreaterThan(start);
    expect(wakeLock).toBeGreaterThan(catchIndex);
    expect(DISPATCH_BODY.slice(catchIndex, wakeLock)).toMatch(/\breturn\b/);
  });

  it('refuses headless approval while the device is locked', () => {
    const lockCheck = DISPATCH_BODY.indexOf('isDeviceLocked()');
    const start = DISPATCH_BODY.indexOf('startApproveService()');
    expect(lockCheck).toBeGreaterThan(-1);
    expect(start).toBeGreaterThan(-1);
    expect(lockCheck).toBeLessThan(start);
  });

  it('wires the Android lock check, service start, and wake lock into dispatch', () => {
    expect(ON_RECEIVE_BODY).toContain('dispatch(');
    expect(ON_RECEIVE_BODY).toContain('ApprovalGate.isDeviceLocked(context)');
    expect(ON_RECEIVE_BODY).toContain(
      'context.startService(Intent(context, ActiveAgentsApproveTaskService::class.java))'
    );
    expect(ON_RECEIVE_BODY).toContain('HeadlessJsTaskService.acquireWakeLockNow(context)');
  });
});
