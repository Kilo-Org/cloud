import {
  resourceOriginOf,
  UTS_SIGN_IN_RESOLVE_PATH,
  UTS_SIGN_IN_RESOLVE_SCOPE,
  UtsSignInResolveResponseSchema,
  type UtsSignInResolveRequest,
  type UtsSignInResolveResponse,
} from '@kilocode/uts-contracts';
import { readStsToken } from '@kilocode/worker-utils/sts-sender';
import type { Env, UtsConfig } from '../env';
import type { PrincipalMintBinding } from '../workflow-grants/security-principal';

export type SignInResolver = (input: UtsSignInResolveRequest) => Promise<UtsSignInResolveResponse>;

function canMint(binding: Env['STS']): binding is NonNullable<Env['STS']> & PrincipalMintBinding {
  return typeof binding?.mintTokens === 'function';
}

export function signInResolver(
  binding: Env['STS'],
  config: UtsConfig,
  context: ExecutionContext
): SignInResolver {
  const origin = resourceOriginOf(config.environment, 'kilo-api');
  return async input => {
    if (origin === null || !canMint(binding)) return { outcome: 'retry' };
    try {
      const token = await readStsToken(
        binding,
        { audience: 'web', scope: UTS_SIGN_IN_RESOLVE_SCOPE },
        context
      );
      if (token.kind !== 'token') return { outcome: 'retry' };
      const response = await fetch(new URL(UTS_SIGN_IN_RESOLVE_PATH, origin), {
        method: 'POST',
        body: JSON.stringify(input),
        headers: { authorization: `Bearer ${token.token}`, 'content-type': 'application/json' },
        redirect: 'manual',
        signal: AbortSignal.timeout(8_000),
      });
      if (!response.ok) return { outcome: 'retry' };
      return UtsSignInResolveResponseSchema.parse(await response.json());
    } catch {
      return { outcome: 'retry' };
    }
  };
}
