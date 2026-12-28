import { MAX_AUTHORIZATION_LENGTH } from '@kilocode/verify';
import { extractBearerToken } from '@kilocode/worker-utils/extract-bearer-token';
import { canonicalOrganizationIdSchema } from '@kilocode/app-shared/organizations';
import { kiloApiBearerFamily } from '@kilocode/web-shared/lib/user/kilo-api-bearer-family';
import { decodeJwt } from 'jose';

// This unverified hint selects a policy; the verifier proves the token satisfies it.
export async function utsSignedOrganizationId(
  authorization: string | null
): Promise<string | undefined> {
  if (!authorization || authorization.length > MAX_AUTHORIZATION_LENGTH) return undefined;
  const token = extractBearerToken(authorization);
  if (token === null || kiloApiBearerFamily(token) !== 'uts') return undefined;
  try {
    return canonicalOrganizationIdSchema.safeParse(decodeJwt(token).org).data;
  } catch {
    return undefined;
  }
}
