declare type Hyperdrive = {
  connectionString: string;
};

declare type QueueRetryOptions = {
  delaySeconds?: number;
};

declare type Message<T> = {
  body: T;
  attempts: number;
  ack(): void;
  retry(options?: QueueRetryOptions): void;
};

declare type MessageBatch<T> = {
  queue: string;
  messages: Array<Message<T>>;
};

declare type MessageSendRequest<T> = {
  body: T;
  contentType: 'json' | 'text' | 'bytes' | 'v8';
};

declare type Queue<T> = {
  sendBatch(messages: Array<MessageSendRequest<T>>): Promise<void>;
};

declare type GitTokenForRepoResult =
  | {
      success: true;
      token: string;
      installationId: string;
      accountLogin: string;
      appType: 'standard' | 'lite';
    }
  | {
      success: false;
      reason:
        | 'database_not_configured'
        | 'invalid_repo_format'
        | 'no_installation_found'
        | 'invalid_org_id';
    };

declare type GitTokenService = {
  getTokenForRepo(params: {
    githubRepo: string;
    userId: string;
    orgId?: string;
    expectedIntegrationId?: string;
  }): Promise<GitTokenForRepoResult>;
  getTokenForRepositoryId(params: {
    repositoryId: number;
    userId: string;
    orgId?: string;
    expectedIntegrationId: string;
  }): Promise<GitTokenForRepoResult>;
  getToken(
    installationId: string,
    appType?: 'standard' | 'lite',
    expectedIntegrationId?: string
  ): Promise<string>;
  getRepositoryToken(
    installationId: string,
    appType: 'standard' | 'lite',
    expectedIntegrationId: string,
    repositoryId: number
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

declare type CloudflareEnv = {
  HYPERDRIVE: Hyperdrive;
  CF_VERSION_METADATA: { id: string; tag: string; timestamp: string } | undefined;
  OWNER_QUEUE: Queue<import('./src/types').AutoAnalysisOwnerMessage>;
  CALLBACK_QUEUE: Queue<import('./src/callbacks').SecurityAnalysisCallbackMessage>;
  MANUAL_ANALYSIS_QUEUE: Queue<import('./src/manual-analysis').ManualAnalysisStartCommand>;
  REMEDIATION_ATTEMPT_QUEUE: Queue<import('./src/remediation').RemediationAttemptQueueMessage>;
  REMEDIATION_COMMAND_QUEUE: Queue<import('./src/remediation').ApplyAutoRemediationCommand>;
  REMEDIATION_CALLBACK_QUEUE: Queue<import('./src/remediation').SecurityRemediationCallbackMessage>;
  CLOUD_AGENT_NEXT: { fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> };
  GIT_TOKEN_SERVICE: GitTokenService;
  NEXTAUTH_SECRET: SecretBinding;
  INTERNAL_API_SECRET: SecretBinding;
  CALLBACK_TOKEN_SECRET: SecretBinding;
  // `STS` (entrypoint `SecretsBroker`) is typed where it is used, not here: src/secrets.ts reads
  // its bundle, `@kilocode/worker-utils/web-internal-credential` mints over it.
  /** `legacy` (absent: `legacy`) or `sts`: `@kilocode/worker-utils/web-internal-credential`. */
  WEB_INTERNAL_AUTH?: string;
  SECURITY_ANALYSIS_RESULT_READ_AUTH?: string;
  KILOCODE_BACKEND_BASE_URL: string;
  SESSION_INGEST_WORKER_URL: string;
  ENVIRONMENT: string;
  STS_ENVIRONMENT?: string;
  STS_RESOURCE_ORIGIN?: string;
  SECURITY_ANALYSIS_CALLBACK_ROUTING_MODE: 'worker' | 'web';
  SECURITY_ANALYSIS_CALLBACK_WEB_BASE_URL: string;
  SECURITY_ANALYSIS_CALLBACK_WORKER_BASE_URL: string;
  SECURITY_ANALYSIS_CALLBACK_WORKER_INGRESS_ENABLED: string | undefined;
  MANUAL_ANALYSIS_COMMAND_ROUTING_ENABLED: string | undefined;
  SHARED_RESOURCE_TOKENS_ENABLED: string | boolean | undefined;
  NEXT_PUBLIC_POSTHOG_KEY: string | undefined;
};

declare type GitTokenLookupFailureReason = Extract<
  GitTokenForRepoResult,
  { success: false }
>['reason'];
