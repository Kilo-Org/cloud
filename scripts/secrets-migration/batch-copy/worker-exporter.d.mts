type ExportOutcome = 'created_equal' | 'exists_equal' | 'exists_differs' | 'failed';

type WorkerExportReceipt = { receipt: 'step1-export-receipt'; service: string } & (
  | { outcome: 'exported'; batchId: string; rows: Record<string, ExportOutcome> }
  | { outcome: 'unarmed' | 'outside_window'; batchId?: string }
  | { outcome: 'wrong_schedule' | 'invalid_pins' | 'work_failed' }
);

type FetchImpl = (url: string, init: RequestInit) => Promise<Response>;

export const EXPORT_CRONS: readonly string[];
export const RECEIPT_MARKER: 'step1-export-receipt';
export const TOKEN_BINDING: 'MIGRATION_EXPORT_TOKEN';
export const STORE_EXPORTER: 'step1-secrets-store-export';
export const PIN_NAMES: readonly string[];

export function exportCron(service: string): string;

export function isWorkerExportSchedule(controller: { cron: string }): boolean;

export function runWorkerExporter(
  controller: { cron: string; scheduledTime: number },
  env: object,
  service: string,
  fetchImpl?: FetchImpl
): Promise<WorkerExportReceipt>;

export function runStoreExporter(
  controller: { cron: string; scheduledTime: number },
  env: object,
  fetchImpl?: FetchImpl
): Promise<WorkerExportReceipt>;
