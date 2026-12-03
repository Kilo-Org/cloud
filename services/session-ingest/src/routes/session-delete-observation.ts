import { SESSION_DELETE_ATTEMPT_ID_HEADER } from '@kilocode/session-ingest-contracts';
import { z } from 'zod';

const deleteAttemptIdSchema = z.uuidv4();

export type SessionDeleteStage =
  | 'access_checks'
  | 'delete_transaction'
  | 'retirement_lookup'
  | 'durable_object_cleanup'
  | 'erase_worklist';

export type RecordSessionDeleteStage = (stage: SessionDeleteStage) => void;

export function observeSessionDelete(headers: Headers): RecordSessionDeleteStage {
  const attempt = deleteAttemptIdSchema.safeParse(headers.get(SESSION_DELETE_ATTEMPT_ID_HEADER));
  let stageSequence = 0;
  return stage => {
    if (!attempt.success) return;
    console.log(
      JSON.stringify({
        event: 'session_ingest_delete_stage_entered',
        deleteAttemptId: attempt.data,
        stage,
        stageSequence: ++stageSequence,
      })
    );
  };
}
