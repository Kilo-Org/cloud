import type { BrokerProofEnv } from '@kilocode/secrets-client';
import type { StsBinding } from '@kilocode/worker-utils/sts-sender';
import type { GmailPushIdempotency } from './idempotency';

export interface GmailPushQueueMessage {
  userId: string;
  pubSubBody: string;
  messageId: string; // Pub/Sub message ID (idempotency key)
  attempt?: number; // retry attempt (0 = first delivery)
  trace_context?: { traceparent: string; tracestate?: string }; // validated W3C trace context
}

// Extend `wrangler types` with typed queue messages and runtime bindings.
export type AppEnv = Env &
  BrokerProofEnv & {
    GMAIL_PUSH_QUEUE: Queue<GmailPushQueueMessage>;
    IDEMPOTENCY: DurableObjectNamespace<GmailPushIdempotency>;
    // `wrangler types` has not run for the SecretsBroker binding yet; this is its RPC shape: the
    // bundle reader and the token minter of the same `SecretsBroker` entrypoint.
    STS?: StsBinding;
    WORKER_ENV?: string;
  };

export type HonoContext = {
  Bindings: AppEnv;
};
