// autoTurnClose is the exact sanitized producer fixture from the client's
// ingest-queue.test.ts at f9d0e159319af8495c4032228aea9b5cb3ae2fd1.
// manualTurnClose also exercises the producer's optional model variant.

export const autoTurnClose = {
  type: 'session_close',
  data: {
    reason: 'completed',
    turnId: 'msg_start',
    requestedModel: { providerID: 'kilo', modelID: 'kilo-auto/free' },
    isAuto: true,
    continuationIds: ['msg_compaction', 'msg_subtask'],
  },
} as const;

export const manualTurnClose = {
  type: 'session_close',
  data: {
    reason: 'interrupted',
    turnId: 'msg_turn_manual_0001',
    requestedModel: { providerID: 'anthropic', modelID: 'claude-sonnet-4.5', variant: 'high' },
    isAuto: false,
  },
} as const;

export const legacyClose = {
  type: 'session_close',
  data: { reason: 'completed' },
} as const;
