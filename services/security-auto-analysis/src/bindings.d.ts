import type { BundleBinding } from '@kilocode/secrets-client';
import type { MintBinding } from '@kilocode/service-token-client';
import type { GitTokenReadService } from '@kilocode/worker-utils/github-authorization';
import type {} from '../worker-configuration.d.ts';
import type { SecurityAnalysisCallbackMessage } from './callbacks';
import type { ManualAnalysisStartCommand } from './manual-analysis';
import type { QueueTraceCarrier } from './trace';
import type {
  ApplyAutoRemediationCommand,
  RemediationAttemptQueueMessage,
  SecurityRemediationCallbackMessage,
} from './remediation';
import type { AutoAnalysisOwnerMessage } from './types';

type SecretBinding = {
  get(): Promise<string>;
};

// `wrangler types` emits plain `Queue`, `Fetcher`, and `Service` bindings. Layer the message
// payloads, RPC method signatures, and secret readers on top, keeping every override assignable
// to the generated `CloudflareEnv` baseline.
declare global {
  interface CloudflareEnv {
    OWNER_QUEUE: Queue<AutoAnalysisOwnerMessage>;
    CALLBACK_QUEUE: Queue<SecurityAnalysisCallbackMessage>;
    MANUAL_ANALYSIS_QUEUE: Queue<ManualAnalysisStartCommand & QueueTraceCarrier>;
    REMEDIATION_ATTEMPT_QUEUE: Queue<RemediationAttemptQueueMessage>;
    REMEDIATION_COMMAND_QUEUE: Queue<ApplyAutoRemediationCommand>;
    REMEDIATION_CALLBACK_QUEUE: Queue<SecurityRemediationCallbackMessage>;
    CLOUD_AGENT_NEXT: Fetcher & {
      fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
    };
    GIT_TOKEN_SERVICE: Service & GitTokenReadService;
    STS?: Service & BundleBinding & MintBinding;
    STS_BROKER_CALLER_HMAC_KEY?: string;
    NEXTAUTH_SECRET?: SecretBinding;
    INTERNAL_API_SECRET?: SecretBinding;
    CALLBACK_TOKEN_SECRET?: SecretBinding;
  }
}

export {};
