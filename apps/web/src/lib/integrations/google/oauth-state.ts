import 'server-only';

import { z } from 'zod';
import { canonicalOrganizationIdSchema } from '@kilocode/app-shared/organizations';
import { createOwnerSchema } from '@/lib/owner';
import { createOAuthState, verifyOAuthState } from '@/lib/integrations/oauth-state';
import {
  STRICT_OAUTH_RETURN_PATH_OPTIONS,
  validateReturnPath,
} from '@/lib/integrations/validate-return-path';
import { GoogleCapabilitySchema } from './capabilities';

const GOOGLE_OAUTH_STATE_PREFIX = 'google:';

/**
 * Single source of truth for whether a `returnTo` value is safe to bake
 * into the signed OAuth state and later pass through `new URL(...)` in the
 * callback. The connect route and the Zod state schema both call this so
 * validation cannot drift between them.
 */
export function isSafeGoogleOAuthReturnTo(value: string): boolean {
  return validateReturnPath(value, STRICT_OAUTH_RETURN_PATH_OPTIONS) !== null;
}

const GoogleOAuthStatePayloadSchema = z.object({
  owner: createOwnerSchema({
    userId: z.string().min(1),
    orgId: canonicalOrganizationIdSchema,
  }),
  instanceId: z.string().uuid(),
  capabilities: z.array(GoogleCapabilitySchema).min(1),
  returnTo: z
    .string()
    .refine(isSafeGoogleOAuthReturnTo, 'returnTo failed safety validation')
    .optional(),
});

export type GoogleOAuthStatePayload = z.infer<typeof GoogleOAuthStatePayloadSchema>;

export type VerifiedGoogleOAuthState = GoogleOAuthStatePayload & {
  userId: string;
};

export async function createGoogleOAuthState(
  payload: GoogleOAuthStatePayload,
  userId: string
): Promise<string> {
  const encodedPayload = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return await createOAuthState(
    `${GOOGLE_OAUTH_STATE_PREFIX}${encodedPayload}`,
    userId,
    undefined,
    {
      provider: 'google',
    }
  );
}

export async function verifyGoogleOAuthState(
  state: string | null
): Promise<VerifiedGoogleOAuthState | null> {
  const verified = await verifyOAuthState(state);
  if (!verified) return null;

  if (!verified.owner.startsWith(GOOGLE_OAUTH_STATE_PREFIX) || verified.provider !== 'google') {
    return null;
  }

  const encodedPayload = verified.owner.slice(GOOGLE_OAUTH_STATE_PREFIX.length);
  if (!encodedPayload) return null;

  try {
    const decodedJson = Buffer.from(encodedPayload, 'base64url').toString('utf8');
    const parsed = GoogleOAuthStatePayloadSchema.safeParse(JSON.parse(decodedJson));
    if (!parsed.success) return null;

    return {
      ...parsed.data,
      userId: verified.userId,
    };
  } catch {
    return null;
  }
}
