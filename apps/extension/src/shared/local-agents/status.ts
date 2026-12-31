/* eslint-disable typescript-eslint/consistent-type-definitions -- AGENTS.md prefers type over interface */
import { z } from 'zod';
import { connectionStateSchema } from './connection-state';
import type { LocalAgentStorageArea } from './storage';

/*
 * What the side panel shows about the transport. `storage.session` is correct
 * here: a status written by a dead service worker must not survive a browser
 * restart and claim a connection that no longer exists.
 */

export const LOCAL_AGENT_STATUS_STORAGE_KEY = 'session:kiloLocalAgentStatus';

const endpointStatusSchema = z.discriminatedUnion('transport', [
  z.object({
    endpointId: z.string().min(1),
    state: connectionStateSchema,
    transport: z.literal('native'),
  }),
  z.object({
    /** `host:port` of the hub's socket, the one thing a user can tell two paired CLIs apart by. */
    address: z.string().min(1),
    endpointId: z.string().min(1),
    hubId: z.uuid(),
    /** The last time the hub was reachable; absent when this worker has no record of it. */
    lastConnectedAt: z.number().optional(),
    state: connectionStateSchema,
    transport: z.literal('loopback'),
  }),
]);

export const localAgentStatusSchema = z
  .object({
    endpoints: z.array(endpointStatusSchema).default([]),
  })
  .strip();

export type LocalAgentEndpointStatus = z.infer<typeof endpointStatusSchema>;

/** How long a paired CLI that dropped reads as reconnecting before the section calls it unreachable. */
export const LOOPBACK_RECONNECT_GRACE_MS = 60_000;

export type LoopbackReachability = 'connected' | 'reconnecting' | 'unreachable';

/** A hub seen within the grace period is still coming back; one never seen, or seen long ago, is not. */
export const loopbackReachabilityOf = (
  state: LocalAgentEndpointStatus['state'],
  lastConnectedAt: number | undefined,
  now: number
): LoopbackReachability => {
  if (state.kind === 'connected') {
    return 'connected';
  }

  return lastConnectedAt !== undefined && now - lastConnectedAt < LOOPBACK_RECONNECT_GRACE_MS
    ? 'reconnecting'
    : 'unreachable';
};

export const loadLocalAgentStatus = async (
  storage: LocalAgentStorageArea
): Promise<LocalAgentEndpointStatus[]> => {
  const parsed = localAgentStatusSchema.safeParse(
    await storage.getItem(LOCAL_AGENT_STATUS_STORAGE_KEY)
  );

  return parsed.success ? parsed.data.endpoints : [];
};

export const saveLocalAgentStatus = async (
  storage: LocalAgentStorageArea,
  endpoints: LocalAgentEndpointStatus[]
): Promise<void> => {
  await storage.setItem(
    LOCAL_AGENT_STATUS_STORAGE_KEY,
    localAgentStatusSchema.parse({ endpoints })
  );
};
