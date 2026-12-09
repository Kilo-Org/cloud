import { z } from 'zod';
import type { SessionMetadata } from '../persistence/session-metadata.js';

export const TERMINAL_AUTHORIZATION_LIFETIME_MS = 60_000;
const RECHECK_MS = 30_000;
const RETRY_MS = 5_000;
const CHECK_TIMEOUT_MS = 5_000;
const STORAGE_KEY = 'terminal_authorization';
const leaseSchema = z.object({
  identity: z.string(),
  authorizedUntil: z.number().int().nonnegative(),
  checkAt: z.number().int().nonnegative(),
});

type TerminalAuthorizationDeps = {
  storage: Pick<DurableObjectStorage, 'get' | 'put' | 'delete'>;
  getMetadata: () => SessionMetadata | null | Promise<SessionMetadata | null>;
  checkAccess: (metadata: SessionMetadata) => Promise<'allowed' | 'denied' | 'unavailable'>;
  revokeTerminals: () => Promise<void>;
  schedule: () => Promise<void>;
};

/**
 * Three outcomes, not two: `denied` is definitive and revokes, while
 * `unavailable` is a check that could not answer and must not end a terminal.
 */
export type TerminalAuthorizationDecision = 'allowed' | 'denied' | 'unavailable';

function identity(metadata: SessionMetadata): string {
  return JSON.stringify([
    metadata.identity.userId,
    metadata.identity.sessionId,
    metadata.identity.orgId ?? null,
    metadata.auth.kiloSessionId ?? null,
  ]);
}

/** A failed check never extends access. Messages also enforce expiry if an alarm runs late. */
export function createTerminalAuthorization(deps: TerminalAuthorizationDeps) {
  let generation = 0;
  let checking: Promise<TerminalAuthorizationDecision> | undefined;
  let revoking: Promise<void> | undefined;
  let leaseInvalidated = false;

  async function read() {
    if (leaseInvalidated) return null;
    const parsed = leaseSchema.safeParse(await deps.storage.get<unknown>(STORAGE_KEY));
    const metadata = await deps.getMetadata();
    return parsed.success && metadata && parsed.data.identity === identity(metadata)
      ? parsed.data
      : null;
  }

  function revoke(): Promise<void> {
    if (revoking) return revoking;
    generation++;
    leaseInvalidated = true;
    const pending = (async () => {
      try {
        try {
          await deps.revokeTerminals();
        } finally {
          await deps.storage.delete(STORAGE_KEY);
        }
      } finally {
        await deps.schedule();
      }
    })().finally(() => {
      if (revoking === pending) revoking = undefined;
    });
    revoking = pending;
    return pending;
  }

  async function check(): Promise<TerminalAuthorizationDecision> {
    if (revoking) return 'denied';
    const expectedGeneration = generation;
    const metadata = await deps.getMetadata();
    if (!metadata) return 'denied';
    const expectedIdentity = identity(metadata);
    const startedAt = Date.now();
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let result: 'allowed' | 'denied' | 'unavailable';
    try {
      result = await Promise.race([
        deps.checkAccess(metadata),
        new Promise<'unavailable'>(resolve => {
          timeout = setTimeout(() => resolve('unavailable'), CHECK_TIMEOUT_MS);
        }),
      ]);
    } catch {
      result = 'unavailable';
    } finally {
      clearTimeout(timeout);
    }
    const currentMetadata = await deps.getMetadata();
    if (
      generation !== expectedGeneration ||
      !currentMetadata ||
      identity(currentMetadata) !== expectedIdentity
    )
      return 'denied';
    if (result === 'allowed') {
      await deps.storage.put(STORAGE_KEY, {
        identity: expectedIdentity,
        authorizedUntil: startedAt + TERMINAL_AUTHORIZATION_LIFETIME_MS,
        checkAt: startedAt + RECHECK_MS,
      });
      if (generation !== expectedGeneration) {
        await deps.storage.delete(STORAGE_KEY);
        return 'denied';
      }
      leaseInvalidated = false;
      await deps.schedule();
      return generation === expectedGeneration ? 'allowed' : 'denied';
    }
    if (result === 'unavailable') {
      // Only a definitive denial revokes. An unanswered check keeps the PTYs and
      // the sockets, blocks new access, and arms a bounded retry through the
      // existing lease record even when no lease is left.
      const lease = await read();
      if (generation !== expectedGeneration) return 'denied';
      const allowed = lease !== null && lease.authorizedUntil > Date.now();
      await deps.storage.put(STORAGE_KEY, {
        identity: expectedIdentity,
        authorizedUntil: allowed ? lease.authorizedUntil : 0,
        checkAt: allowed
          ? Math.min(lease.authorizedUntil, Date.now() + RETRY_MS)
          : Date.now() + RETRY_MS,
      });
      if (generation !== expectedGeneration) {
        await deps.storage.delete(STORAGE_KEY);
        return 'denied';
      }
      await deps.schedule();
      if (generation !== expectedGeneration) return 'denied';
      // Access continues only while the surviving lease is still unexpired after
      // the write and the alarm arming.
      return allowed && lease.authorizedUntil > Date.now() ? 'allowed' : 'unavailable';
    }
    await revoke();
    return 'denied';
  }

  function recheck(): Promise<TerminalAuthorizationDecision> {
    if (checking) return checking;
    const pending = check().finally(() => {
      if (checking === pending) checking = undefined;
    });
    checking = pending;
    return pending;
  }

  async function ensure(): Promise<TerminalAuthorizationDecision> {
    if (revoking) return 'denied';
    if (checking) return checking;
    const expectedGeneration = generation;
    const lease = await read();
    if (revoking || generation !== expectedGeneration) return 'denied';
    if (checking) return checking;
    if (lease !== null && lease.authorizedUntil > Date.now()) return 'allowed';
    // A pending retry marker blocks new checks until its deadline, so a burst of
    // sequential frames cannot run one access check per frame.
    if (lease !== null && lease.checkAt > Date.now()) return 'unavailable';
    return recheck();
  }

  async function maintain(): Promise<void> {
    const lease = await read();
    if (lease && lease.checkAt <= Date.now()) await recheck();
  }

  async function nextCheckAt(): Promise<number | null> {
    return (await read())?.checkAt ?? null;
  }

  return { ensure, maintain, nextCheckAt, revoke, revision: () => generation };
}
