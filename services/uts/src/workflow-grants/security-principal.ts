import type { MintRequest, MintResult } from '@kilocode/sts-contracts';
import {
  SecurityPrincipalResponseSchema,
  UTS_SECURITY_PRINCIPAL_PATH,
  UTS_SECURITY_PRINCIPAL_SCOPE,
  resourceOriginOf,
} from '@kilocode/uts-contracts';
import { readStsToken } from '@kilocode/worker-utils/sts-sender';
import type { UtsConfig } from '../env';
import type { SecurityPrincipalResolver } from './work-source';

export type PrincipalMintBinding = { mintTokens(request: MintRequest): Promise<MintResult> };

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
    const origin = resourceOriginOf(config.environment, 'kilo-api');
    if (origin === null || !canMint(binding)) return { status: 'unavailable' };
    const token = await readStsToken(
      binding,
      { audience: 'web', scope: UTS_SECURITY_PRINCIPAL_SCOPE },
      ctx
    );
    if (token.kind !== 'token') return { status: 'unavailable' };
    try {
      const response = await fetch(new URL(UTS_SECURITY_PRINCIPAL_PATH, origin), {
        method: 'POST',
        body: JSON.stringify(input),
        headers: { authorization: `Bearer ${token.token}`, 'content-type': 'application/json' },
        redirect: 'error',
        signal: AbortSignal.timeout(5_000),
      });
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
