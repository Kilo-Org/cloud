import { STS_USAGE_RECORD } from '@kilocode/sts-contracts';
import { readStsToken } from '@kilocode/worker-utils/sts-sender';
import { logSafely } from './diagnostics';
import { usageIngestBrokerProof, type StsEnv } from './sts';

/**
 * The queue writer's one credential: an `STS_USAGE_RECORD` service token minted over the `STS`
 * binding, never a shared secret. Without a token the write is not sent and the delivery retries.
 */
export type WriterAuthEnv = StsEnv;

/** The credential of one write, or why there is none. */
export type WriterCredential =
  | { serviceToken: string }
  | { unavailable: 'writer_token_unavailable' };

/**
 * One per queue batch: resolves each write's credential. A warm token read adds no I/O; a read
 * with no token held waits for one binding attempt. Why no token was had is logged once per batch;
 * each delivery's `usage_ingest_processing` line carries the refusal reason.
 */
export function createWriterCredentials(
  env: WriterAuthEnv,
  ctx: ExecutionContext | undefined
): () => Promise<WriterCredential> {
  let logged = false;
  const logOnce = (fields: object) => {
    if (logged) return;
    logged = true;
    logSafely('warn', () => ({ event: 'usage_ingest_writer_credential_unavailable', ...fields }));
  };
  return async () => {
    const read = await readStsToken(env.STS, STS_USAGE_RECORD, ctx, {
      brokerProof: usageIngestBrokerProof(env),
    });
    if (read.kind === 'token') return { serviceToken: read.token };
    logOnce(
      read.reason === 'token_denied'
        ? {
            reason: 'denied',
            ...(read.deniedReason === undefined ? {} : { denied_reason: read.deniedReason }),
          }
        : read.reason === 'sts_binding_missing'
          ? { reason: 'sts_binding_missing' }
          : {
              reason: 'unavailable',
              ...(read.retryAfterSeconds === undefined
                ? {}
                : { retry_after_seconds: read.retryAfterSeconds }),
            }
    );
    return { unavailable: 'writer_token_unavailable' };
  };
}
