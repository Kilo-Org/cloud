import type { MintRequest, MintResult } from '@kilocode/sts-contracts';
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
  resourceOriginOf,
} from '@kilocode/uts-contracts';
import { readStsToken } from '@kilocode/worker-utils/sts-sender';
import type { UtsConfig } from '../env';
import type { BotRuntime, ValidateBotRuntimeLink } from '../exchange/bot-runtime';
import type {
  SecurityPrincipalResolver,
  WorkGrantLinkValidator,
  WorkGrantRootRevokeValidator,
} from './work-source';

export type PrincipalMintBinding = { mintTokens(request: MintRequest): Promise<MintResult> };

async function requestWorkGrantWeb(
  binding: Partial<PrincipalMintBinding> | undefined,
  config: UtsConfig,
  context: ExecutionContext,
  path: string,
  scope: string,
  input: unknown
) {
  const origin = resourceOriginOf(config.environment, 'kilo-api');
  if (origin === null || !canMint(binding)) return null;
  const token = await readStsToken(binding, { audience: 'web', scope }, context);
  if (token.kind !== 'token') return null;
  return fetch(new URL(path, origin), {
    method: 'POST',
    body: JSON.stringify(input),
    headers: { authorization: `Bearer ${token.token}`, 'content-type': 'application/json' },
    redirect: 'error',
    signal: AbortSignal.timeout(5_000),
  });
}
function canMint(
  binding: Partial<PrincipalMintBinding> | undefined
): binding is PrincipalMintBinding {
  return typeof binding?.mintTokens === 'function';
}

export function securityPrincipalResolver(
  binding: Partial<PrincipalMintBinding> | undefined,
  config: UtsConfig,
  ctx: ExecutionContext
): SecurityPrincipalResolver {
  return async input => {
    try {
      const response = await requestWorkGrantWeb(
        binding,
        config,
        ctx,
        UTS_SECURITY_PRINCIPAL_PATH,
        UTS_SECURITY_PRINCIPAL_SCOPE,
        input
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
  ctx: ExecutionContext
): WorkGrantLinkValidator & WorkGrantRootRevokeValidator {
  return async (input: Parameters<WorkGrantLinkValidator | WorkGrantRootRevokeValidator>[0]) => {
    try {
      const response = await requestWorkGrantWeb(
        binding,
        config,
        ctx,
        UTS_WORK_GRANT_LINK_PATH,
        UTS_WORK_GRANT_LINK_SCOPE,
        input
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
  ctx: ExecutionContext
): ValidateBotRuntimeLink {
  return async input => {
    try {
      const response = await requestWorkGrantWeb(
        binding,
        config,
        ctx,
        UTS_BOT_LINK_PATH,
        UTS_BOT_LINK_SCOPE,
        input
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
  webhook: WebhookRuntimeAdmissionBinding | undefined
): NonNullable<BotRuntime['validateAutomation']> {
  return async (source, cloudAgentSessionId, phase) => {
    try {
      if ('requestId' in source) {
        if (!webhook) return 'unavailable';
        const valid = await webhook.authorizeDispatch({
          source,
          cloudAgentSessionId: BotRuntimeSessionIdSchema.parse(cloudAgentSessionId),
          phase,
        });
        return valid ? 'valid' : 'invalid';
      }
      const response = await requestWorkGrantWeb(
        binding,
        config,
        ctx,
        UTS_AUTOMATION_RUNTIME_ADMISSION_PATH,
        UTS_WORK_GRANT_LINK_SCOPE,
        { source, cloudAgentSessionId, phase }
      );
      await response?.body?.cancel();
      if (response?.status === 204) return 'valid';
      return response?.status === 403 ? 'invalid' : 'unavailable';
    } catch {
      return 'unavailable';
    }
  };
}
