import { type SessionManager } from '@kilocode/cloud-agent-sdk';

/* eslint-disable require-await -- the fixture's no-op methods settle without work */

/**
 * The manager members the agent chat fixture answers with a no-op. They live
 * here so the fixture keeps one screen's state and stays inside the file's line
 * limit; each member still type-checks against the product interface, and the
 * fixture's own `SessionManager` return type catches a member this list omits.
 */
export const agentChatFixtureNoOps = {
  switchSession: async () => undefined,
  hydrateChildSession: async () => undefined,
  loadOlderChildMessages: async () => undefined,
  noteSpawnedSession: () => undefined,
  loadOlderMessages: async () => undefined,
  trimRetainedHistory: () => undefined,
  updateFetchedAssociatedPr: () => undefined,
  updateFetchedSessionBranch: () => undefined,
  setRemoteModelOverride: () => undefined,
  setCloudAgentModelOverride: () => undefined,
  retryRemoteModels: () => undefined,
  retryRemoteCommands: () => undefined,
  retryBackgroundActivity: () => undefined,
  refreshBackgroundActivity: () => undefined,
  exitRemoteSession: async () => undefined,
  interrupt: async () => undefined,
  clearTranscript: () => undefined,
  clearFailedMessage: () => undefined,
  markMessageSuperseded: () => undefined,
  unmarkMessageSuperseded: () => undefined,
  createAndStart: async () => undefined,
  clearError: () => undefined,
  destroy: () => undefined,
} satisfies Partial<SessionManager>;
