import type { SessionEventQueries } from '../control-plane/session/event-queries.js';
import {
  materializePreparationEvent,
  type PreparationOutputBuffer,
} from '../session/preparation-history.js';
import type { StoredEvent } from '../websocket/types.js';

export function applyControlPlanePreparingEvent(params: {
  sessionId: string;
  data: unknown;
  eventQueries: SessionEventQueries;
  broadcast: (event: StoredEvent) => void;
  outputBuffer?: PreparationOutputBuffer;
}): boolean {
  const record = isRecord(params.data) ? params.data : {};
  const timestamp =
    typeof record.timestamp === 'number' && Number.isFinite(record.timestamp)
      ? record.timestamp
      : Date.now();
  const stored: StoredEvent = {
    id: 0,
    execution_id: '',
    session_id: params.sessionId,
    stream_event_type: 'preparing',
    payload: JSON.stringify(params.data),
    timestamp,
  };
  if (!materializePreparationEvent(params.eventQueries, stored, params.data, params.outputBuffer))
    return false;
  params.broadcast(stored);
  return true;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
