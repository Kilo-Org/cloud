import type { Socket } from 'node:net';
import { sourceAddress } from './grants.js';

/**
 * Default per-source cap for a listener: the preferred share, but never more
 * than half the global ceiling (at least one), so a lowered global limit
 * cannot leave a single source able to take the whole listener.
 */
export function defaultPerSourceLimit(maxConnections: number, preferred: number): number {
  return Math.min(preferred, Math.max(1, Math.floor(maxConnections / 2)));
}

/**
 * Bounds live TCP connections per source address on a shared listener.
 * `admit` runs on socket acceptance, before any protocol parsing, so stalled
 * sockets from one source cannot exhaust the listener for other sources.
 * Counts are released on socket close and removed at zero.
 */
export function createSourceConnectionLimiter(maxPerSource: number) {
  const limit = Math.max(1, Math.floor(maxPerSource));
  const counts = new Map<string, number>();
  return {
    admit(socket: Socket): boolean {
      const remote = socket.remoteAddress;
      if (!remote) {
        socket.destroy();
        return false;
      }
      const source = sourceAddress(remote) ?? remote;
      const active = counts.get(source) ?? 0;
      if (active >= limit) {
        socket.destroy();
        return false;
      }
      counts.set(source, active + 1);
      socket.once('close', () => {
        const remaining = (counts.get(source) ?? 1) - 1;
        if (remaining <= 0) counts.delete(source);
        else counts.set(source, remaining);
      });
      return true;
    },
  };
}
