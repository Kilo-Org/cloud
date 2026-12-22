// Script (non-module) declaration file so these narrower binding shapes take precedence over the
// broader global types in `@cloudflare/workers-types`.
declare type Hyperdrive = {
  connectionString: string;
};

declare type Message<T> = {
  body: T;
  attempts: number;
  ack(): void;
  retry(): void;
};

declare type MessageBatch<T> = {
  queue?: string;
  messages: Array<Message<T>>;
};

declare type MessageSendRequest<T> = {
  body: T;
  contentType: 'json' | 'text' | 'bytes' | 'v8';
};

declare type Queue<T> = {
  sendBatch(messages: Array<MessageSendRequest<T>>): Promise<void>;
};

/** Every method takes the `git-token-service:rpc.tokens.read` STS token as its trailing `auth`. */
declare type GitTokenService = {
  getToken(
    installationId: string,
    appType?: 'standard' | 'lite',
    expectedIntegrationId?: string,
    allowAuthenticationRecovery?: boolean,
    auth?: string
  ): Promise<string>;
};

/** The dismissal path also mints tokens restricted to one repository ID. */
declare type DismissTokenService = GitTokenService & {
  getRepositoryToken(
    installationId: string,
    appType: 'standard' | 'lite',
    expectedIntegrationId: string,
    repositoryId: number,
    auth?: string
  ): Promise<string>;
};

declare type SecretBinding = {
  get(): Promise<string>;
};

declare type ScheduledController = {
  scheduledTime: number;
  cron: string;
  noRetry(): void;
};

declare type ExecutionContext = {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException(): void;
};

/** The workerd built-in; only the `sts` secrets source loads it (src/secrets.ts). */
declare module 'cloudflare:workers' {
  export function waitUntil(promise: Promise<unknown>): void;
}
