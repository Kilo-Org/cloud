import {
  UTS_SIGNUP_JA4_MAX_BODY_BYTES,
  UTS_SIGNUP_JA4_SCOPE,
  UtsSignupJa4RequestSchema,
} from '@kilocode/uts-contracts';
import type { UtsConfig } from '../../env';
import { failureResponse, temporarilyUnavailable } from '../../oauth/errors';
import { readBoundedText } from '../../request-body';
import { jsonResponse } from '../../responses';
import type { ServiceTokenVerifier } from '../../subjects/service-tokens';
import { SignupJa4SaturatedError, signupJa4Hash } from './ja4';

export async function handleSignupJa4Registration(
  request: Request,
  config: Pick<UtsConfig, 'endpoints' | 'environment'>,
  verify: ServiceTokenVerifier,
  register: ((txHash: Uint8Array, ja4: string) => Promise<void>) | null
): Promise<Response> {
  if (request.method !== 'POST') {
    return jsonResponse({ error: 'method_not_allowed' }, 405, { Allow: 'POST' });
  }
  const check = await verify(request.headers.get('Authorization'), UTS_SIGNUP_JA4_SCOPE);
  if (check.status === 'unavailable') return temporarilyUnavailable(check.retryAfterSeconds);
  if (check.status === 'missing' || check.status === 'invalid') {
    return jsonResponse({ error: 'invalid_token' }, 401, { 'WWW-Authenticate': 'Bearer' });
  }
  if (check.status !== 'verified' || check.workload !== 'web') {
    return jsonResponse({ error: 'access_denied' }, 403);
  }
  if (register === null) return temporarilyUnavailable();

  let body: unknown;
  try {
    const text = await readBoundedText(request.body, UTS_SIGNUP_JA4_MAX_BODY_BYTES, request.signal);
    if (text === null) return jsonResponse({ error: 'payload_too_large' }, 413);
    body = JSON.parse(text);
  } catch {
    return jsonResponse({ error: 'invalid_request' }, 400);
  }
  const parsed = UtsSignupJa4RequestSchema.safeParse(body);
  if (!parsed.success) return jsonResponse({ error: 'invalid_request' }, 400);

  const { state, code_challenge, ja4 } = parsed.data;
  try {
    const hash = signupJa4Hash(config, state, code_challenge);
    if (hash === null) return temporarilyUnavailable();
    await register(await hash, ja4);
  } catch (error) {
    if (error instanceof SignupJa4SaturatedError) return temporarilyUnavailable();
    return failureResponse(error, 'signup_ja4_register');
  }
  return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });
}
