import { approvalKeyOf } from './approval-key';
import type * as CloudAgentSession from './cloud-agent-session';
import type * as PendingPermission from './pending-permission';
import {
  getWaitingAsk,
  recordWaitingAsk,
  type WaitingAsk,
  waitingAskIdentity,
} from './waiting-ask';

/**
 * The bind that keeps an aggregate Approve aimed at the request its surface
 * names.
 *
 * The glanceable snapshot is privacy-minimal and the tray rows carry no request
 * id, so an aggregate surface names a session; the pending request it belongs
 * to is read from the control plane and kept beside the ask. The answer path
 * compares that record against the live request and answers only on a match,
 * the same way the session card's approval key does.
 *
 * One read per ask, not one per tray heartbeat: the publisher selects an ask on
 * every derive, and a select whose identity (session, status, status time) is
 * the recorded one keeps the binding it already has. A failed or empty read
 * leaves the ask unbound, which hides Approve; the next select of that ask
 * after `ASK_BIND_RETRY_MS` retries, so a transient control-plane failure
 * repairs itself without a timer of its own.
 */

/** Wait before a failed bind may be read again, keyed by the ask identity. */
export const ASK_BIND_RETRY_MS = 30_000;

type AskBindingInput = {
  kiloSessionId: string;
  organizationId: string | null;
  cloudAgentSessionId?: string | null;
};

type PermissionBinding = {
  permissionId: string;
  cloudAgentSessionId: string;
};

type ReadPermissionId = (input: AskBindingInput) => Promise<PermissionBinding | null>;

/**
 * The pending permission id for one session, as the control plane projects it,
 * together with the cloud-agent session id it was read for. A null answer means
 * nothing is pending: the ask is no longer answerable and is treated like a
 * failed read, because neither can bind.
 *
 * Both modules are required lazily: the trpc client and the native connection
 * lifecycle belong to the app and the headless action process, not to the pure
 * suites that wire this publisher.
 */
async function readPermissionId(input: AskBindingInput): Promise<PermissionBinding | null> {
  let session = testModules.session;
  // eslint-disable-next-line typescript-eslint/no-require-imports, typescript-eslint/no-var-requires, unicorn/prefer-module -- lazy native load
  session ??= require('./cloud-agent-session') as typeof CloudAgentSession;
  let pending = testModules.pending;
  // eslint-disable-next-line typescript-eslint/no-require-imports, typescript-eslint/no-var-requires, unicorn/prefer-module -- lazy native load
  pending ??= require('./pending-permission') as typeof PendingPermission;
  const knownCloudAgentSessionId = input.cloudAgentSessionId;
  const cloudAgentSessionId =
    knownCloudAgentSessionId !== undefined &&
    knownCloudAgentSessionId !== null &&
    knownCloudAgentSessionId.trim().length > 0
      ? knownCloudAgentSessionId
      : await session.resolveCloudAgentSessionId(input.kiloSessionId);
  const permissionId = await pending.resolveLeadingPendingPermissionId({
    cloudAgentSessionId,
    organizationId: input.organizationId,
  });
  return permissionId === null ? null : { permissionId, cloudAgentSessionId };
}

// Every bind still reading, keyed by the ask it names. The settled promise is
// awaited by a headless republish, which must not end while a read it started
// could still record the binding its card draws.
const inFlight = new Map<string, Promise<void>>();

// The failed bind's window, keyed by the ask it failed for. The mounted
// publisher and the post-answer refresh publisher (built with
// `skipWaitingAskSessionId`) can select different asks between heartbeats, so
// one shared slot would let an ask's failure, or another ask's success,
// shorten this ask's window.
const failedBinds = new Map<string, number>();
// Bounded so a long stream of distinct asks cannot hold windows forever.
const ASK_BIND_MAX_FAILED = 16;

function noteFailedBind(identity: string, at: number): void {
  for (const [key, failedAt] of failedBinds) {
    if (at - failedAt >= ASK_BIND_RETRY_MS) {
      failedBinds.delete(key);
    }
  }
  // Insertion order is failure order: an expired entry is dropped above, and a
  // repeated failure re-enters at the tail, so eviction takes the oldest window.
  failedBinds.delete(identity);
  while (failedBinds.size >= ASK_BIND_MAX_FAILED) {
    const oldest = failedBinds.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    failedBinds.delete(oldest);
  }
  failedBinds.set(identity, at);
}

function isCoolingDown(identity: string, now: number): boolean {
  const failedAt = failedBinds.get(identity);
  if (failedAt === undefined) {
    return false;
  }
  if (now - failedAt >= ASK_BIND_RETRY_MS) {
    failedBinds.delete(identity);
    return false;
  }
  return true;
}

const boundListeners = new Set<() => void>();

type AskBindingModules = {
  session?: Pick<typeof CloudAgentSession, 'resolveCloudAgentSessionId'>;
  pending?: Pick<typeof PendingPermission, 'resolveLeadingPendingPermissionId'>;
};

let readForTests: ReadPermissionId | null = null;
let testModules: AskBindingModules = {};
let clock: () => number = () => Date.now();

/**
 * Tell the surfaces a binding landed. They read the recorded ask at draw time,
 * so the frame they already hold has to be written again for Approve to appear.
 */
function notifyBound(): void {
  for (const listener of boundListeners) {
    try {
      listener();
    } catch {
      // A surface that cannot redraw keeps the frame it has; the next emit
      // corrects it and the binding itself is already recorded.
    }
  }
}

/** Run one surface redraw after a binding lands. Returns the unsubscribe. */
export function subscribeAskBound(listener: () => void): () => void {
  boundListeners.add(listener);
  return () => {
    boundListeners.delete(listener);
  };
}

async function bind(ask: WaitingAsk, identity: string): Promise<void> {
  let binding: PermissionBinding | null = null;
  try {
    binding = await (readForTests ?? readPermissionId)({
      kiloSessionId: ask.kiloSessionId,
      organizationId: ask.organizationId,
      cloudAgentSessionId: ask.cloudAgentSessionId,
    });
  } catch {
    binding = null;
  }
  if (binding === null) {
    // Unbound, not cleared: the ask still waits, and the next select after the
    // cooldown reads again.
    noteFailedBind(identity, clock());
    return;
  }
  const current = getWaitingAsk();
  if (current === null || waitingAskIdentity(current) !== identity) {
    // The ask moved on while the read ran: its binding is the older surface's.
    return;
  }
  const boundApprovalKey = await approvalKeyOf(current.kiloSessionId, binding.permissionId).catch(
    () => null
  );
  if (boundApprovalKey === null) {
    noteFailedBind(identity, clock());
    return;
  }
  const latest = getWaitingAsk();
  if (latest === null || waitingAskIdentity(latest) !== identity) {
    // The ask moved on while the key was derived: do not bind the older ask.
    return;
  }
  recordWaitingAsk({
    ...latest,
    boundPermissionId: binding.permissionId,
    boundApprovalKey,
    boundCloudAgentSessionId: binding.cloudAgentSessionId,
  });
  failedBinds.delete(identity);
  notifyBound();
}

function kickBind(ask: WaitingAsk): void {
  const identity = waitingAskIdentity(ask);
  if (inFlight.has(identity)) {
    return;
  }
  if (isCoolingDown(identity, clock())) {
    return;
  }
  const settled = (async () => {
    try {
      await bind(ask, identity);
    } finally {
      inFlight.delete(identity);
    }
  })();
  inFlight.set(identity, settled);
}

/**
 * The publisher's `onWaitingAskChange`: record the selected ask and keep its
 * binding. A select of the ask already recorded re-records it with the binding
 * it has; a different ask is recorded unbound and reads its request once.
 */
export function recordSelectedAsk(ask: WaitingAsk | null): void {
  if (ask === null) {
    recordWaitingAsk(null);
    return;
  }
  const current = getWaitingAsk();
  const approvable = ask.status === 'permission' && ask.isCloudAgent;
  if (current !== null && waitingAskIdentity(current) === waitingAskIdentity(ask)) {
    // A heartbeat re-selects the same ask with only `recordedAt` moved. The
    // store keeps the in-memory record for an unchanged ask and, once the disk
    // mirror is confirmed in sync, skips the SecureStore write; a failed mirror
    // stays unknown and is retried here on the next heartbeat. Always calling
    // it also marks the record as in-process and adopts its live scope context.
    recordWaitingAsk({
      ...ask,
      boundPermissionId: current.boundPermissionId,
      boundApprovalKey: current.boundApprovalKey,
      boundCloudAgentSessionId: current.boundCloudAgentSessionId,
    });
    // Carrying a binding forward is the whole point of the identity; carrying
    // an absent one forward would leave the ask unbound forever, so the select
    // retries the read, and the cooldown keeps that to one read per window.
    if (approvable && (current.boundPermissionId === null || !current.boundApprovalKey)) {
      kickBind(ask);
    }
    return;
  }
  // A different ask identity cannot inherit the previous binding's ids: they
  // name a request and session the surface no longer shows.
  recordWaitingAsk({
    ...ask,
    boundPermissionId: null,
    boundApprovalKey: null,
    boundCloudAgentSessionId: null,
  });
  if (approvable) {
    kickBind(ask);
  }
}

/**
 * Resolve once the bind for the ask currently recorded, if one is still
 * reading, has settled. A headless republish awaits this before it returns: its
 * process ends with the action, and the card it leaves behind must already offer
 * Approve for the ask it recorded.
 */
export async function whenAskBindingSettled(): Promise<void> {
  for (;;) {
    const ask = getWaitingAsk();
    const pending = ask === null ? undefined : inFlight.get(waitingAskIdentity(ask));
    if (pending === undefined) {
      return;
    }
    // eslint-disable-next-line no-await-in-loop -- re-read the record: the select can change while the read runs
    await pending;
  }
}

// ── Test-only helpers ──────────────────────────────────────────────────────

/** How many draw listeners are currently subscribed. */
export function _askBoundListenerCountForTests(): number {
  return boundListeners.size;
}

/** Settle every bind still reading, whatever the record names by now. */
export async function _whenAskBindsSettledForTests(): Promise<void> {
  while (inFlight.size > 0) {
    // eslint-disable-next-line no-await-in-loop -- a superseded bind still has to settle
    await Promise.all(inFlight.values());
  }
}

export function _setAskBindingForTests(deps: {
  read?: ReadPermissionId | null;
  session?: AskBindingModules['session'];
  pending?: AskBindingModules['pending'];
  now?: () => number;
}): void {
  readForTests = deps.read ?? null;
  testModules = { session: deps.session, pending: deps.pending };
  clock = deps.now ?? (() => Date.now());
}

export function _resetAskBindingForTests(): void {
  inFlight.clear();
  failedBinds.clear();
  boundListeners.clear();
  readForTests = null;
  testModules = {};
  clock = () => Date.now();
}
