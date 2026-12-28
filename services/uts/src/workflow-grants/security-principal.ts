import {
  STS_WEBHOOK_AGENT_INGEST_RUNTIME_ADMISSION,
  type MintRequest,
  type MintResult,
} from '@kilocode/sts-contracts';
import { readStsToken } from '@kilocode/worker-utils/sts-sender';
import { withTimeout } from '@kilocode/worker-utils';
import {
  BotRuntimeLinkResultSchema,
  UTS_AUTOMATION_RUNTIME_ADMISSION_PATH,
  BotRuntimeSessionIdSchema,
  type WebhookRuntimeAdmissionBinding,
  UTS_BOT_LINK_PATH,
  UTS_BOT_LINK_SCOPE,
  SecurityPrincipalResponseSchema,
  UTS_SECURITY_PRINCIPAL_PATH,
  UTS_SECURITY_PRINCIPAL_SCOPE,
  UTS_WORK_GRANT_LINK_PATH,
  UTS_WORK_GRANT_LINK_SCOPE,
} from '@kilocode/uts-contracts';
import type { UtsConfig } from '../env';
import type { BotRuntime, ValidateBotRuntimeLink } from '../exchange/bot-runtime';
import { readBoundedText } from '../request-body';
import { postWeb, type WebBrokerProof } from '../web-internal';
import type {
  SecurityPrincipalResolver,
  WorkGrantLinkValidator,
  WebWorkGrantRevokeValidator,
} from './work-source';

export type PrincipalMintBinding = { mintTokens(request: MintRequest): Promise<MintResult> };

const WORK_GRANT_VALIDATION_TIMEOUT_MS = 5_000;
const WORK_GRANT_RESPONSE_MAX_BYTES = 64 * 1024;

type WorkGrantValidator =
  | 'security_principal'
  | 'work_grant_link'
  | 'bot_runtime_link'
  | 'automation_runtime_link';

type WorkGrantStage = 'unavailable' | 'token' | 'request' | 'http' | 'response' | 'webhook';

type WorkGrantError = 'timeout' | 'network' | 'threw' | 'invalid_json' | 'invalid_schema';

type WorkGrantFailure = {
  stage: WorkGrantStage;
  reason: string;
  elapsedMs: number;
  status?: number;
  deniedReason?: string;
  error?: WorkGrantError;
};

/** A fixed failure category; an error's own message may quote a response body or input. */
function workGrantErrorCategory(error: unknown): WorkGrantError {
  if (error instanceof SyntaxError) return 'invalid_json';
  if (
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    (error.name === 'TimeoutError' || error.name === 'AbortError')
  ) {
    return 'timeout';
  }
  if (error instanceof Error && error.message === 'webhook runtime admission timed out') {
    return 'timeout';
  }
  if (error instanceof TypeError) return 'network';
  return 'threw';
}

function logWorkGrantValidationFailed(
  validator: WorkGrantValidator,
  failure: WorkGrantFailure
): void {
  console.error(
    JSON.stringify({
      event: 'uts.workflow_grant.validation_failed',
      validator,
      stage: failure.stage,
      reason: failure.reason,
      elapsedMs: failure.elapsedMs,
      ...(failure.status === undefined ? {} : { status: failure.status }),
      ...(failure.deniedReason === undefined ? {} : { deniedReason: failure.deniedReason }),
      ...(failure.error === undefined ? {} : { error: failure.error }),
    })
  );
}

async function requestWorkGrantWeb(
  validator: WorkGrantValidator,
  binding: Partial<PrincipalMintBinding> | undefined,
  config: UtsConfig,
  context: ExecutionContext,
  call: {
    path: string;
    scope: string;
    input: unknown;
    acceptStatus: (status: number) => boolean;
    expectedStatus?: number;
  },
  brokerProof: WebBrokerProof
): Promise<Response | null> {
  const startedAt = Date.now();
  const elapsed = () => Date.now() - startedAt;
  const posted = await postWeb(binding, config, context, {
    scope: call.scope,
    path: call.path,
    body: call.input,
    timeoutMs: WORK_GRANT_VALIDATION_TIMEOUT_MS,
    brokerProof,
  });
  if (posted.status === 'unavailable') {
    logWorkGrantValidationFailed(validator, {
      stage: 'unavailable',
      reason: posted.reason,
      elapsedMs: elapsed(),
    });
    return null;
  }
  if (posted.status === 'token_failed') {
    logWorkGrantValidationFailed(validator, {
      stage: 'token',
      reason: posted.reason,
      elapsedMs: elapsed(),
      ...(posted.deniedReason === undefined ? {} : { deniedReason: posted.deniedReason }),
      ...(posted.reason === 'threw' ? { error: 'threw' } : {}),
    });
    return null;
  }
  if (posted.status === 'request_failed') {
    logWorkGrantValidationFailed(validator, {
      stage: 'request',
      reason: 'failed',
      elapsedMs: elapsed(),
      error: posted.reason,
    });
    return null;
  }
  const response = posted.response;
  if (!call.acceptStatus(response.status) && response.status !== call.expectedStatus) {
    await response.body?.cancel().catch(() => undefined);
    logWorkGrantValidationFailed(validator, {
      stage: 'http',
      reason: 'not_ok',
      status: response.status,
      elapsedMs: elapsed(),
    });
  }
  return response;
}

export function securityPrincipalResolver(
  binding: Partial<PrincipalMintBinding> | undefined,
  config: UtsConfig,
  ctx: ExecutionContext,
  brokerProof: WebBrokerProof
): SecurityPrincipalResolver {
  return async input => {
    const startedAt = Date.now();
    try {
      const response = await requestWorkGrantWeb(
        'security_principal',
        binding,
        config,
        ctx,
        {
          path: UTS_SECURITY_PRINCIPAL_PATH,
          scope: UTS_SECURITY_PRINCIPAL_SCOPE,
          input,
          acceptStatus: status => status >= 200 && status < 300,
          expectedStatus: 404,
        },
        brokerProof
      );
      if (response === null) return { status: 'unavailable' };
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        return { status: response.status === 404 ? 'not_found' : 'unavailable' };
      }
      let body: unknown;
      try {
        const text = await readBoundedText(response.body, WORK_GRANT_RESPONSE_MAX_BYTES);
        if (text === null) throw new SyntaxError('response body too large');
        body = JSON.parse(text);
      } catch (error) {
        logWorkGrantValidationFailed('security_principal', {
          stage: 'response',
          reason: 'invalid',
          elapsedMs: Date.now() - startedAt,
          error: workGrantErrorCategory(error),
        });
        return { status: 'unavailable' };
      }
      const parsed = SecurityPrincipalResponseSchema.safeParse(body);
      if (!parsed.success) {
        logWorkGrantValidationFailed('security_principal', {
          stage: 'response',
          reason: 'invalid',
          elapsedMs: Date.now() - startedAt,
          error: 'invalid_schema',
        });
        return { status: 'unavailable' };
      }
      return { status: 'resolved', subject: parsed.data.subject };
    } catch (error) {
      logWorkGrantValidationFailed('security_principal', {
        stage: 'request',
        reason: 'failed',
        elapsedMs: Date.now() - startedAt,
        error: workGrantErrorCategory(error),
      });
      return { status: 'unavailable' };
    }
  };
}

export function workGrantLinkValidator(
  binding: Partial<PrincipalMintBinding> | undefined,
  config: UtsConfig,
  ctx: ExecutionContext,
  brokerProof: WebBrokerProof
): WorkGrantLinkValidator & WebWorkGrantRevokeValidator {
  return async (input: Parameters<WorkGrantLinkValidator | WebWorkGrantRevokeValidator>[0]) => {
    const startedAt = Date.now();
    try {
      const response = await requestWorkGrantWeb(
        'work_grant_link',
        binding,
        config,
        ctx,
        {
          path: UTS_WORK_GRANT_LINK_PATH,
          scope: UTS_WORK_GRANT_LINK_SCOPE,
          input,
          acceptStatus: status => status === 204,
          expectedStatus: 404,
        },
        brokerProof
      );
      if (response === null) return 'unavailable';
      await response.body?.cancel().catch(() => undefined);
      if (response.status === 204) return 'valid';
      return response.status === 404 ? 'not_found' : 'unavailable';
    } catch (error) {
      logWorkGrantValidationFailed('work_grant_link', {
        stage: 'request',
        reason: 'failed',
        elapsedMs: Date.now() - startedAt,
        error: workGrantErrorCategory(error),
      });
      return 'unavailable';
    }
  };
}

export function botRuntimeLinkValidator(
  binding: Partial<PrincipalMintBinding> | undefined,
  config: UtsConfig,
  ctx: ExecutionContext,
  brokerProof: WebBrokerProof
): ValidateBotRuntimeLink {
  return async input => {
    const startedAt = Date.now();
    try {
      const response = await requestWorkGrantWeb(
        'bot_runtime_link',
        binding,
        config,
        ctx,
        {
          path: UTS_BOT_LINK_PATH,
          scope: UTS_BOT_LINK_SCOPE,
          input,
          acceptStatus: status => status === 200,
        },
        brokerProof
      );
      if (response === null) return 'unavailable';
      if (response.status !== 200) {
        await response.body?.cancel().catch(() => undefined);
        return 'unavailable';
      }
      let body: unknown;
      try {
        const text = await readBoundedText(response.body, WORK_GRANT_RESPONSE_MAX_BYTES);
        if (text === null) throw new SyntaxError('response body too large');
        body = JSON.parse(text);
      } catch (error) {
        logWorkGrantValidationFailed('bot_runtime_link', {
          stage: 'response',
          reason: 'invalid',
          elapsedMs: Date.now() - startedAt,
          error: workGrantErrorCategory(error),
        });
        return 'unavailable';
      }
      const parsed = BotRuntimeLinkResultSchema.safeParse(body);
      if (!parsed.success) {
        logWorkGrantValidationFailed('bot_runtime_link', {
          stage: 'response',
          reason: 'invalid',
          elapsedMs: Date.now() - startedAt,
          error: 'invalid_schema',
        });
        return 'unavailable';
      }
      return parsed.data.valid ? 'valid' : 'invalid';
    } catch (error) {
      logWorkGrantValidationFailed('bot_runtime_link', {
        stage: 'request',
        reason: 'failed',
        elapsedMs: Date.now() - startedAt,
        error: workGrantErrorCategory(error),
      });
      return 'unavailable';
    }
  };
}

export function automationRuntimeLinkValidator(
  binding: Partial<PrincipalMintBinding> | undefined,
  config: UtsConfig,
  ctx: ExecutionContext,
  webhook: WebhookRuntimeAdmissionBinding | undefined,
  brokerProof: WebBrokerProof
): NonNullable<BotRuntime['validateAutomation']> {
  return async (source, cloudAgentSessionId, phase) => {
    const startedAt = Date.now();
    const elapsed = () => Date.now() - startedAt;
    let stage: WorkGrantStage = 'request';
    try {
      if ('requestId' in source) {
        if (!webhook) {
          logWorkGrantValidationFailed('automation_runtime_link', {
            stage: 'webhook',
            reason: 'no_binding',
            elapsedMs: elapsed(),
          });
          return 'unavailable';
        }
        let auth: string | undefined;
        if (binding !== undefined && typeof binding.mintTokens === 'function') {
          stage = 'token';
          const read = await readStsToken(
            binding as PrincipalMintBinding,
            STS_WEBHOOK_AGENT_INGEST_RUNTIME_ADMISSION,
            ctx,
            { brokerProof: typeof brokerProof === 'function' ? brokerProof() : brokerProof }
          );
          if (read.kind !== 'token') {
            logWorkGrantValidationFailed('automation_runtime_link', {
              stage: 'token',
              reason: read.reason,
              elapsedMs: elapsed(),
              ...(read.deniedReason === undefined ? {} : { deniedReason: read.deniedReason }),
              ...(read.errorName === undefined ? {} : { error: 'threw' }),
            });
            return 'unavailable';
          }
          auth = read.token;
        }
        stage = 'webhook';
        const valid = await withTimeout(
          webhook.authorizeDispatch(
            {
              source,
              cloudAgentSessionId: BotRuntimeSessionIdSchema.parse(cloudAgentSessionId),
              phase,
            },
            auth
          ),
          WORK_GRANT_VALIDATION_TIMEOUT_MS,
          'webhook runtime admission timed out'
        );
        return valid ? 'valid' : 'invalid';
      }
      const response = await requestWorkGrantWeb(
        'automation_runtime_link',
        binding,
        config,
        ctx,
        {
          path: UTS_AUTOMATION_RUNTIME_ADMISSION_PATH,
          scope: UTS_WORK_GRANT_LINK_SCOPE,
          input: { source, cloudAgentSessionId, phase },
          acceptStatus: status => status === 204,
          expectedStatus: 403,
        },
        brokerProof
      );
      if (response === null) return 'unavailable';
      await response.body?.cancel().catch(() => undefined);
      if (response.status === 204) return 'valid';
      return response.status === 403 ? 'invalid' : 'unavailable';
    } catch (error) {
      logWorkGrantValidationFailed('automation_runtime_link', {
        stage,
        reason: 'failed',
        elapsedMs: elapsed(),
        error: workGrantErrorCategory(error),
      });
      return 'unavailable';
    }
  };
}
