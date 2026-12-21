import { MAX_AUTHORIZATION_LENGTH } from '@kilocode/verify';
import { extractBearerToken } from '@kilocode/worker-utils/extract-bearer-token';
import { kiloApiBearerFamily } from '@kilocode/web-shared/lib/user/kilo-api-bearer-family';
import { decodeJwt } from 'jose';
import * as z from 'zod';

const organizationIdSchema = z
  .string()
  .transform(value => value.toLowerCase())
  .pipe(z.uuid());

// This unverified hint selects a policy; the verifier proves the token satisfies it.
export async function utsSignedOrganizationId(
  authorization: string | null
): Promise<string | undefined> {
  if (!authorization || authorization.length > MAX_AUTHORIZATION_LENGTH) return undefined;
  const token = extractBearerToken(authorization);
  if (token === null || kiloApiBearerFamily(token) !== 'uts') return undefined;
  try {
    return organizationIdSchema.safeParse(decodeJwt(token).org).data;
  } catch {
    return undefined;
  }
}
