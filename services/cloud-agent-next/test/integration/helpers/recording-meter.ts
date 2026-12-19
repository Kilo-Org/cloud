import type {
  ContainerUsageRpcMethods,
  HeartbeatAck,
  RecordAck,
  RecordStartInput,
  RecordStartResult,
} from '@kilocode/container-usage';

export type RecordingMeter = ContainerUsageRpcMethods & {
  recordStartInputs: RecordStartInput[];
};

function recordAck(input: { instanceId: string; startEpochMs: number }): RecordAck {
  return { intervalId: `${input.instanceId}:${input.startEpochMs}`, durable: 'pg', dedup: false };
}

export function createRecordingMeter(): RecordingMeter {
  const meter: RecordingMeter = {
    recordStartInputs: [],
    async recordStart(input) {
      meter.recordStartInputs.push(input);
      const result: RecordStartResult = { success: true, ack: recordAck(input) };
      return result;
    },
    async recordHeartbeat(input) {
      const ack: HeartbeatAck = { ...recordAck(input), budget: { verdict: 'continue' } };
      return ack;
    },
    async recordStop(input) {
      const ack: RecordAck = recordAck(input);
      return ack;
    },
  };
  return meter;
}
