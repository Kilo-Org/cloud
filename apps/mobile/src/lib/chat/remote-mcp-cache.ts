import { type StoredRemoteMcpServer } from './remote-mcp-store';

/**
 * `remote-mcp.ts` holds the discovery and the answers; these are the records that
 * say which of them a change to the stored list has made stale.
 */

/** The discovery running for one server, and the config, generation and revision it is for. */
export type DiscoveryAttempt = {
  readonly generation: number;
  readonly config: string;
  readonly revision: number;
};

/** The config each server's answer and attempt were made for, keyed by id. */
export const observedConfigs = new Map<string, string>();

/** The discoveries running now, which is what `connecting` means for a server. */
export const attempts = new Map<string, DiscoveryAttempt>();

/**
 * A revision per server id, bumped whenever that id's stored config changes or
 * the id is removed. A config that returns to an earlier value — a disable then
 * re-enable, or a delete then re-add — still gets a new revision, so work
 * started under the earlier value can tell it was superseded.
 */
const revisions = new Map<string, number>();
let nextRevision = 0;

function bumpRevision(id: string): void {
  nextRevision += 1;
  revisions.set(id, nextRevision);
}

/** The revision this server id is currently on. */
export function revisionOf(id: string): number {
  return revisions.get(id) ?? 0;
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
      observedConfigs.set(server.id, config);
      bumpRevision(server.id);
      stale.push(server.id);
    }
  }
  for (const id of observedConfigs.keys()) {
    if (!stored.has(id)) {
      attempts.delete(id);
      observedConfigs.delete(id);
      bumpRevision(id);
      stale.push(id);
    }
  }
  return stale;
}

/** Builds a discovery attempt token for a server in the given generation. */
export function attemptFor(server: StoredRemoteMcpServer, generation: number): DiscoveryAttempt {
  return { generation, config: configOf(server), revision: revisionOf(server.id) };
}

/** Whether work started for this server and attempt may still reach it. */
export function isActiveAttempt(
  server: StoredRemoteMcpServer,
  attempt: DiscoveryAttempt,
  live: { readonly generation: number; readonly servers: readonly StoredRemoteMcpServer[] }
): boolean {
  return (
    attempt.generation === live.generation &&
    attempt.revision === revisionOf(server.id) &&
    configOf(server) === attempt.config &&
    observedConfigs.get(server.id) === attempt.config &&
    live.servers.some(
      entry => entry.id === server.id && entry.enabled && configOf(entry) === attempt.config
    )
  );
}

/** Drops every recorded config and attempt, as a sign-out or a changed account does. */
export function forgetCache(): void {
  observedConfigs.clear();
  attempts.clear();
  for (const id of revisions.keys()) {
    bumpRevision(id);
  }
}
