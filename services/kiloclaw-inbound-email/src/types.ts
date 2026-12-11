import type { BundleBinding } from '@kilocode/secrets-client';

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

export type AppEnv = Env & {
  INBOUND_EMAIL_QUEUE: Queue<InboundEmailQueueMessage>;
  // worker-configuration.d.ts predates the SecretsBroker binding and WORKER_ENV; this is the
  // binding's RPC shape (packages/secrets-client `BundleBinding`).
  STS?: BundleBinding;
  WORKER_ENV?: string;
};
