import { readSessionDeleteAttemptKey } from '@kilocode/worker-utils/session-delete-attempt';

export type SessionDeleteStage =
  | 'access_checks'
  | 'session_sync_tombstone'
  | 'delete_transaction'
  | 'retirement_lookup'
  | 'durable_object_cleanup'
  | 'erase_worklist';

export type RecordSessionDeleteStage = (stage: SessionDeleteStage) => void;

export async function observeSessionDelete(headers: Headers): Promise<RecordSessionDeleteStage> {
  const deleteAttemptKey = await readSessionDeleteAttemptKey(headers);
  let stageSequence = 0;
  return stage => {
    if (deleteAttemptKey === undefined) return;
    console.log(
      JSON.stringify({
        event: 'session_ingest_delete_stage_entered',
        deleteAttemptKey,
        stage,
        stageSequence: ++stageSequence,
      })
    );
  };
}
