type ExportOutcome = 'created_equal' | 'exists_equal' | 'exists_differs' | 'failed';

type WorkerExportReceipt = { receipt: 'step1-export-receipt'; service: string } & (
  | { outcome: 'exported'; batchId: string; rows: Record<string, ExportOutcome> }
  | { outcome: 'outside_window'; batchId: string }
  | { outcome: 'unarmed' | 'wrong_schedule' | 'invalid_manifest' | 'work_failed' }
);

type FetchImpl = (url: string, init: RequestInit) => Promise<Response>;

export const EXPORT_CRONS: readonly string[];
export const RECEIPT_MARKER: 'step1-export-receipt';
export const TOKEN_BINDING: 'MIGRATION_EXPORT_TOKEN';
export const MANIFEST_BINDING: 'MIGRATION_EXPORT_MANIFEST';
export const EXPORT_BINDINGS: readonly string[];
export const ROWS_PER_TICK: number;
export const MAX_WINDOW_MS: number;

export function exportCron(service: string): string;

export function isWorkerExportSchedule(controller: { cron: string }): boolean;

export function runWorkerExporter(
  controller: { cron: string; scheduledTime: number },
  env: object,
  service: string,
  fetchImpl?: FetchImpl
): Promise<WorkerExportReceipt>;
