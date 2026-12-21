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
import { postWeb, type WebBrokerProof } from '../web-internal';
import type {
  SecurityPrincipalResolver,
  WorkGrantLinkValidator,
  WebWorkGrantRevokeValidator,
} from './work-source';

export type PrincipalMintBinding = { mintTokens(request: MintRequest): Promise<MintResult> };

const WORK_GRANT_VALIDATION_TIMEOUT_MS = 5_000;

async function requestWorkGrantWeb(
  binding: Partial<PrincipalMintBinding> | undefined,
  config: UtsConfig,
  context: ExecutionContext,
  path: string,
  scope: string,
  input: unknown,
  brokerProof: WebBrokerProof
): Promise<Response | null> {
  const posted = await postWeb(binding, config, context, {
    scope,
    path,
    body: input,
    timeoutMs: WORK_GRANT_VALIDATION_TIMEOUT_MS,
    brokerProof,
  });
  return posted.status === 'sent' ? posted.response : null;
}

export function securityPrincipalResolver(
  binding: Partial<PrincipalMintBinding> | undefined,
  config: UtsConfig,
  ctx: ExecutionContext,
  brokerProof: WebBrokerProof
): SecurityPrincipalResolver {
  return async input => {
    try {
      const response = await requestWorkGrantWeb(
        binding,
        config,
        ctx,
        UTS_SECURITY_PRINCIPAL_PATH,
        UTS_SECURITY_PRINCIPAL_SCOPE,
        input,
        brokerProof
      );
      if (response === null) return { status: 'unavailable' };
      if (!response.ok) {
        await response.body?.cancel();
        return { status: response.status === 404 ? 'not_found' : 'unavailable' };
      }
      const parsed = SecurityPrincipalResponseSchema.safeParse(await response.json());
      return parsed.success
        ? { status: 'resolved', subject: parsed.data.subject }
        : { status: 'unavailable' };
    } catch {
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
    try {
      const response = await requestWorkGrantWeb(
        binding,
        config,
        ctx,
        UTS_WORK_GRANT_LINK_PATH,
        UTS_WORK_GRANT_LINK_SCOPE,
        input,
        brokerProof
      );
      if (response === null) return 'unavailable';
      await response.body?.cancel();
      if (response.status === 204) return 'valid';
      return response.status === 404 ? 'not_found' : 'unavailable';
    } catch {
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
    try {
      const response = await requestWorkGrantWeb(
        binding,
        config,
        ctx,
        UTS_BOT_LINK_PATH,
        UTS_BOT_LINK_SCOPE,
        input,
        brokerProof
      );
      if (response === null) return 'unavailable';
      if (response.status !== 200) {
        await response.body?.cancel();
        return 'unavailable';
      }
      const parsed = BotRuntimeLinkResultSchema.safeParse(await response.json());
      if (!parsed.success) return 'unavailable';
      return parsed.data.valid ? 'valid' : 'invalid';
    } catch {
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
    try {
      if ('requestId' in source) {
        if (!webhook) return 'unavailable';
        let auth: string | undefined;
        if (binding !== undefined && typeof binding.mintTokens === 'function') {
          const read = await readStsToken(
            binding as PrincipalMintBinding,
            STS_WEBHOOK_AGENT_INGEST_RUNTIME_ADMISSION,
            ctx,
            { brokerProof: typeof brokerProof === 'function' ? brokerProof() : brokerProof }
          );
          if (read.kind !== 'token') return 'unavailable';
          auth = read.token;
        }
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
        binding,
        config,
        ctx,
        UTS_AUTOMATION_RUNTIME_ADMISSION_PATH,
        UTS_WORK_GRANT_LINK_SCOPE,
        { source, cloudAgentSessionId, phase },
        brokerProof
      );
      await response?.body?.cancel();
      if (response?.status === 204) return 'valid';
      return response?.status === 403 ? 'invalid' : 'unavailable';
    } catch {
      return 'unavailable';
    }
  };
}
