type SessionIdInputKey = 'cloudAgentSessionId' | 'sessionId';

const KILO_API_WRITE_SESSION_KEYS: Partial<Record<string, SessionIdInputKey>> = {
  initiateFromKilocodeSessionV2: 'cloudAgentSessionId',
  sendMessageV2: 'cloudAgentSessionId',
  answerQuestion: 'sessionId',
  answerPermission: 'sessionId',
  interruptSession: 'sessionId',
  rejectQuestion: 'sessionId',
  cancelQueuedMessage: 'sessionId',
  refreshWorktreeChanges: 'cloudAgentSessionId',
  removeWorkspaceSnapshot: 'sessionId',
  deleteWorkspaceArtifact: 'cloudAgentSessionId',
  createTerminal: 'cloudAgentSessionId',
  resizeTerminal: 'cloudAgentSessionId',
  closeTerminal: 'cloudAgentSessionId',
};

export function kiloApiWriteSessionKey(path: string): SessionIdInputKey | undefined {
  return Object.hasOwn(KILO_API_WRITE_SESSION_KEYS, path)
    ? KILO_API_WRITE_SESSION_KEYS[path]
    : undefined;
}
