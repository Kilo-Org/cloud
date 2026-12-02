import type { BundleBinding } from '@kilocode/secrets-client';
import type { MintBinding } from '@kilocode/service-token-client';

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
  STS?: BundleBinding & MintBinding;
  KILOCLAW_SENDER_AUTH?: string;
  WORKER_ENV?: string;
};
