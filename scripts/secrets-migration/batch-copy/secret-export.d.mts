export const SECRET_EXPORT_PATH: '/__step1-secret-export';
export const RUN: Readonly<{
  batchId: string;
  bearerSha256: string;
  windowStart: number;
  windowEnd: number;
}>;

export function exportSecrets(
  request: Request,
  env: object,
  folder: string,
  options?: {
    run?: { batchId: string; bearerSha256: string; windowStart: number; windowEnd: number };
    fetchImpl?: (url: string, init: RequestInit) => Promise<Response>;
    sleep?: (ms: number) => Promise<void>;
    now?: () => number;
  }
): Promise<Response | undefined>;
