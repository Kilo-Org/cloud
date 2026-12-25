import { type StoredRemoteMcpServer } from './remote-mcp-store';

/**
 * `remote-mcp.ts` holds the discovery and the answers; these are the records that
 * say which of them a change to the stored list has made stale.
 */

/** The discovery running for one server, and the config and generation it is for. */
export type DiscoveryAttempt = { readonly generation: number; readonly config: string };

/** The config each server's answer and attempt were made for, keyed by id. */
export const observedConfigs = new Map<string, string>();

/**
 * The monotonic revision of each server, bumped whenever its config moves on or
 * a new discovery attempt supersedes earlier ones, so deps from earlier
 * attempts stay fenced.
 */
const revisions = new Map<string, number>();

/** How long a failed or empty discovery is reused before the server is asked again. */
export const DISCOVERY_COOLDOWN_MS = 30_000;

/** The most cooldowns kept, so the map stays bounded however many servers are seen. */
export const MAX_COOLDOWN_ENTRIES = 64;

/** When each server's failed or empty discovery may be asked again, on the monotonic clock. */
const cooldowns = new Map<string, number>();

function sweepExpiredCooldowns(now: number): void {
  for (const [id, expiresAt] of cooldowns) {
    if (expiresAt <= now) {
      cooldowns.delete(id);
    }
  }
}

/** Whether a server's failed or empty discovery is still within its cooldown. */
export function isCoolingDown(id: string, now = performance.now()): boolean {
  const expiresAt = cooldowns.get(id);
  if (expiresAt === undefined) {
    return false;
  }
  if (expiresAt <= now) {
    cooldowns.delete(id);
    return false;
  }
  return true;
}

/**
 * Arms a server's cooldown from now, sweeping expired entries first and
 * evicting the oldest ones when the map is full.
 */
export function armCooldown(id: string, now = performance.now()): void {
  sweepExpiredCooldowns(now);
  cooldowns.delete(id);
  while (cooldowns.size >= MAX_COOLDOWN_ENTRIES) {
    const oldest = cooldowns.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    cooldowns.delete(oldest);
  }
  cooldowns.set(id, now + DISCOVERY_COOLDOWN_MS);
}

/** Drops one server's cooldown, as a retry, a config change or a removal does. */
export function clearCooldown(id: string): void {
  cooldowns.delete(id);
}

/** What one server is at now, so deps made for an earlier revision stay fenced. */
export function revisionOf(id: string): number {
  return revisions.get(id) ?? 0;
}

function bumpRevision(id: string): void {
  revisions.set(id, revisionOf(id) + 1);
}

/** The discoveries running now, which is what `connecting` means for a server. */
export const attempts = new Map<string, DiscoveryAttempt>();

/**
 * Records a server's running discovery as the current attempt, moving its
 * revision on: deps made for an earlier attempt — even one for the same config
 * whose calls outlive it — can then neither publish nor arm a cooldown over
 * what this attempt answers.
 */
export function beginAttempt(id: string, attempt: DiscoveryAttempt): void {
  bumpRevision(id);
  attempts.set(id, attempt);
}

/**
 * What one server's answer is valid for: its endpoint, its auth type and whether
 * it is on. The stored id is the map key and a token is never part of it.
 */
export function configOf(server: StoredRemoteMcpServer): string {
  return `${server.url}\u001F${server.auth.type}\u001F${server.enabled ? '1' : '0'}`;
}

/**
 * Reconciles the recorded configs against the stored list, per server.
 *
 * Only the config a server's answer was made for moving on makes that answer
 * stale, so the returned ids are the only ones the caller may drop, and every
 * other server keeps its tools, its views and its running discovery. A server
 * that moved on loses its attempt too, and one that is gone loses its rows here
 * and is returned so its answer goes with them.
 */
export function reconcile(servers: readonly StoredRemoteMcpServer[]): readonly string[] {
  const stored = new Set<string>();
  const stale: string[] = [];
  for (const server of servers) {
    stored.add(server.id);
    const config = configOf(server);
    if (observedConfigs.get(server.id) !== config) {
      attempts.delete(server.id);
      clearCooldown(server.id);
      observedConfigs.set(server.id, config);
      bumpRevision(server.id);
      stale.push(server.id);
    }
  }
  for (const id of observedConfigs.keys()) {
    if (!stored.has(id)) {
      attempts.delete(id);
      clearCooldown(id);
      observedConfigs.delete(id);
      bumpRevision(id);
      stale.push(id);
    }
  }
  return stale;
}

/** Drops every recorded config, attempt, revision and cooldown, as a sign-out or a changed account does. */
export function forgetCache(): void {
  observedConfigs.clear();
  attempts.clear();
  revisions.clear();
  cooldowns.clear();
}
