import type { BrokerProofEnv } from '@kilocode/secrets-client';
import type { StsBinding } from '@kilocode/worker-utils/sts-sender';

export type InboundEmailQueueMessage = {
  instanceId: string;
  recipientAlias: string;
  messageId: string;
  from: string;
  to: string;
  subject: string;
  text: string;
  receivedAt: string;
};

export type AppEnv = Env &
  BrokerProofEnv & {
    INBOUND_EMAIL_QUEUE: Queue<InboundEmailQueueMessage>;
    // worker-configuration.d.ts predates the SecretsBroker binding and WORKER_ENV; this is the
    // binding's RPC shape: the bundle reader and the token minter of the same entrypoint.
    STS?: StsBinding;
    WORKER_ENV?: string;
    KILOCLAW_PLATFORM_AUTH?: string;
  };
