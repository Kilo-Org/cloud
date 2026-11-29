type WorkerExportResult =
  | { outcome: 'copied'; names: string[] }
  | {
      outcome:
        | 'wrong_schedule'
        | 'unarmed'
        | 'invalid_activation'
        | 'outside_window'
        | 'scope_mismatch'
        | 'invalid_adapter'
        | 'already_claimed'
        | 'claim_unconfirmed'
        | 'inactive'
        | 'read_failed'
        | 'missing_source'
        | 'conflict'
        | 'write_unconfirmed'
        | 'work_failed';
    };

export const WORKER_EXPORT_CRON: '13-58/5 * * * *';

export function isWorkerExportSchedule(controller: { cron: string }): boolean;

export function runWorkerExporter(
  controller: { cron: string; scheduledTime: number },
  env: object,
  service: string
): Promise<WorkerExportResult>;
