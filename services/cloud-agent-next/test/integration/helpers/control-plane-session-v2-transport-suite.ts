import { reset } from 'cloudflare:test';
import { afterEach } from 'vitest';

export function registerSessionTransportCleanup(): void {
  afterEach(async () => {
    await reset();
  });
}

export { evictAllDurableObjects, runInDurableObject } from 'cloudflare:test';
export { eq } from 'drizzle-orm';
export { drizzle } from 'drizzle-orm/durable-sqlite';
export { events } from '../../../src/control-plane/session/sqlite-schema.js';
export type { SessionEnvironmentReference } from '../../../src/environment-build/reference.js';
export { worktreeChangesContext } from '../../../src/sandbox-session/worktree-changes.js';
export {
  CONTROL_PLANE_TIMERS,
  resolveControlPlaneTimers,
} from '../../../src/shared/control-plane-timers.js';
export type { ControlPlaneDeliverResult } from '../../../src/shared/control-plane-protocol.js';
export { FakeSandboxPeer } from './fake-sandbox-peer.js';
export {
  alarmAt,
  bounded,
  expectStatusCheck,
  held,
  installPeer,
  prompt,
  RECOVERY_KEY,
  recover,
  recoveryAt,
  rows,
  sessions,
  setup,
  storedRecovery,
} from './control-plane-transport-test-helpers.js';
