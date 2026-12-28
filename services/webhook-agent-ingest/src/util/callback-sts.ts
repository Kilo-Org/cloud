import {
  STS_WEBHOOK_AGENT_INGEST_EXECUTION_CALLBACK,
  type StsEnvironment,
} from '@kilocode/sts-contracts';
import {
  createInternalServiceReceiver,
  type InternalRouteContract,
} from '@kilocode/worker-utils/internal-service-receiver';
import { logger } from './logger';

/**
 * The execution callback's STS contract, as `STS_SCOPE_REGISTRY` registers it. Cloud Agent Next's
 * sender (`CALLBACK_ROUTES` in services/cloud-agent-next/src/callbacks/callback-auth.ts) asks STS
 * for exactly this audience and scope. STS mints the token only once its policy grants the scope to
 * `cloud-agent-next`.
 */
export const EXECUTION_CALLBACK_STS = STS_WEBHOOK_AGENT_INGEST_EXECUTION_CALLBACK;

/**
 * The one workload that may send the callback. STS policy grants the scope only to it; the route
 * repeats the check, so a policy change alone never opens the route to another caller.
 */
export const EXECUTION_CALLBACK_WORKLOAD = 'cloud-agent-next';

/** The observation label the legacy path records (`verifyCallbackToken`'s scope), for one series. */
const OBSERVATION_ROUTE = 'webhook-execution-callback';

/**
 * This Worker's origin per STS environment, the base of the metadata URL the verifier's challenges
 * name (the verifier requires one; this Worker serves no callback metadata route). Fixed here,
 * never read from the request. The Worker has a production deployment only.
 */
const RESOURCE_ORIGINS: Readonly<Partial<Record<StsEnvironment, string>>> = {
  production: 'https://hooks.kilosessions.ai',
};

/** The local run's origin: `wrangler dev` on its fixed port, never a deployment. */
const LOCAL_ORIGIN = 'http://localhost:8793';

/** The Worker vars this check reads, only from its own configuration. */
export type CallbackCredentialEnv = {
  /** The one `env` claim STS tokens must carry. */
  STS_ENVIRONMENT?: string;
  /** This deployment's STS issuer; absent, `STS_ISSUERS` of the environment. */
  STS_ISSUER?: string;
};

/** The receiver's contract for the execution callback: one scope, one workload, its legacy header. */
const EXECUTION_CALLBACK_ROUTE: InternalRouteContract = {
  label: OBSERVATION_ROUTE,
  scope: EXECUTION_CALLBACK_STS.scope,
  workloads: [EXECUTION_CALLBACK_WORKLOAD],
  legacyHeader: 'x-callback-token',
};

/**
 * The receiver of the execution callback. The callback never serves its own metadata document, so
 * it has no selector of its own: the route decides acceptance and calls `admitSts` directly.
 */
const callbackReceiver = createInternalServiceReceiver({
  receiver: 'webhook-agent-ingest',
  audience: EXECUTION_CALLBACK_STS.audience,
  resourceOrigins: RESOURCE_ORIGINS,
  localOrigin: LOCAL_ORIGIN,
  routes: [EXECUTION_CALLBACK_ROUTE],
});

export type ExecutionCallbackStsCheck = (input: {
  env: CallbackCredentialEnv;
  /** The whole request: the receiver reads its STS bearer and refuses a second credential. */
  request: Request;
  waitUntil: (promise: Promise<unknown>) => void;
  /** A caller that adds its own check records acceptance after that check passes. */
  onVerified?: (workload: string) => void;
}) => Promise<Response | null>;

/**
 * The STS check of the execution callback. Create it at module scope: the receiver holds one
 * verifier per environment, built on the first STS request, so its key set serves every later
 * request of the isolate. Returns null when the token is valid, else the final refusal: it never
 * falls back to the callback token.
 */
export function createExecutionCallbackStsCheck(): ExecutionCallbackStsCheck {
  return async ({ env, request, waitUntil, onVerified }) =>
    callbackReceiver.admitSts(request, env, EXECUTION_CALLBACK_ROUTE, {
      waitUntil,
      ...(onVerified === undefined ? {} : { onStsVerified: onVerified }),
      // Fixed labels only: the status and the rule. Never the credential or a claim value.
      onRefusal: (response, reason) => {
        logger.warn('Execution callback STS credential refused', {
          status: response.status,
          reason,
        });
        return response;
      },
    });
}

/** The execution callback's STS check for this isolate, on the default scope registry. */
export const executionCallbackStsCheck = createExecutionCallbackStsCheck();
