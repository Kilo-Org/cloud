import type {
  GetWorktreeChangesOutput,
  GetWorktreeFileOutput,
  RefreshWorktreeChangesOutput,
} from '@kilocode/worker-utils/cloud-agent-worktree-changes';
import type { BotGrantBinding } from '../bot-work-grant.js';
import type { WorkspaceAuthoritySeed } from '../cloud-agent-authority.js';
import type { SessionMetadata } from '../persistence/session-metadata.js';
import type { RuntimeProxyGrantResolution } from '../runtime-credential-proxy-rpc.js';
import type { ControlPlaneControlResult } from '../shared/control-plane-protocol.js';
import type { ChatEventPollResult } from '../control-plane/session/chat-event-feed.js';
import type { SessionStub } from './session-stub.js';

/**
 * Session DO reads whose result types are not `Rpc.Serializable` collapse to
 * `never` on the stub. Naming the contract here keeps callers typed; the
 * functions only forward the RPC.
 */
export async function readWorkspaceAuthoritySeed(
  stub: SessionStub
): Promise<WorkspaceAuthoritySeed | null> {
  return await stub.exportWorkspaceAuthoritySeed();
}

export async function readSessionMetadata(stub: SessionStub): Promise<SessionMetadata | null> {
  return await stub.getMetadata();
}

export async function readBotRuntimeCheck(
  stub: SessionStub,
  binding: BotGrantBinding
): Promise<{ live: boolean; metadata: SessionMetadata | null }> {
  return await Promise.resolve(stub.checkBotRuntime(binding));
}

export async function readPendingInteractions(
  stub: SessionStub
): Promise<{ questions: unknown[]; permissions: unknown[] }> {
  return await Promise.resolve(stub.getPendingInteractions());
}

export async function readFactoryQuestions(
  stub: SessionStub,
  grantId: string
): Promise<Array<{ id: string }> | null> {
  return await stub.getFactoryQuestions(grantId);
}

export async function readChatEvents(
  stub: SessionStub,
  ...args: Parameters<SessionStub['pollChatEvents']>
): Promise<ChatEventPollResult> {
  return await Promise.resolve(stub.pollChatEvents(...args));
}

export async function readKiloRequest(
  stub: SessionStub,
  ...args: Parameters<SessionStub['kiloRequest']>
): Promise<ControlPlaneControlResult> {
  return await stub.kiloRequest(...args);
}

export async function readRuntimeCredentialProxyGrant(
  stub: SessionStub,
  ...args: Parameters<SessionStub['resolveRuntimeCredentialProxyGrant']>
): Promise<RuntimeProxyGrantResolution> {
  return await stub.resolveRuntimeCredentialProxyGrant(...args);
}

export async function readPresenceRunnerGrant(
  stub: SessionStub,
  ...args: Parameters<SessionStub['resolvePresenceRunnerGrant']>
): Promise<Awaited<ReturnType<SessionStub['resolvePresenceRunnerGrant']>>> {
  return await stub.resolvePresenceRunnerGrant(...args);
}

export async function readSessionSyncDescendantState(
  stub: SessionStub,
  ...args: Parameters<SessionStub['getSessionSyncDescendantState']>
): Promise<Awaited<ReturnType<SessionStub['getSessionSyncDescendantState']>>> {
  return await stub.getSessionSyncDescendantState(...args);
}

export async function readWorktreeChanges(stub: SessionStub): Promise<GetWorktreeChangesOutput> {
  return await stub.getWorktreeChanges();
}

export async function readWorktreeFile(
  stub: SessionStub,
  input: unknown
): Promise<GetWorktreeFileOutput> {
  return await stub.getWorktreeFile(input);
}

export async function refreshWorktreeChanges(
  stub: SessionStub
): Promise<RefreshWorktreeChangesOutput> {
  return await stub.refreshWorktreeChanges();
}
