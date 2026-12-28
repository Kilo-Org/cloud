import { z } from 'zod';

import { buildAuthHeaders } from '@/lib/auth/auth-header';
import { currentAuthEpoch, isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import { isSignOutActive } from '@/lib/auth/sign-out-state';
import { kiloApiAccessToken, kiloApiOrigin } from '@/lib/auth/uts-api';
import { PROFILE_SCOPE } from '@/lib/auth/uts-config';
import { buildClientMetadataHeaders } from '@/lib/client-metadata';

const profileResponseSchema = z.object({
  user: z.object({
    id: z.string(),
    name: z.string(),
  }),
});

/**
 * Reads the signed-in account's display name from `GET /api/profile`, the
 * endpoint that already returns the stored `google_user_name`. The request is
 * tied to the auth epoch captured before minting its token, so an answer that
 * lands after a sign-in/sign-out transition is rejected instead of published
 * into the previous account's screen.
 */
export async function readProfileDisplayName(signal: AbortSignal): Promise<string> {
  const epoch = currentAuthEpoch();
  if (isSignOutActive() || !isCurrentAuthEpoch(epoch)) {
    throw new Error('Profile read cancelled');
  }
  const token = await kiloApiAccessToken(PROFILE_SCOPE, epoch);
  if (isSignOutActive() || !isCurrentAuthEpoch(epoch)) {
    throw new Error('Profile read cancelled');
  }
  const response = await fetch(`${kiloApiOrigin()}/api/profile`, {
    method: 'GET',
    headers: {
      Accept: 'application/json',
      ...buildAuthHeaders(token),
      ...buildClientMetadataHeaders(),
    },
    signal,
  });
  if (!response.ok) {
    throw new Error(`Profile request failed with status ${response.status}`);
  }
  const parsed = profileResponseSchema.safeParse(await response.json());
  if (!parsed.success) {
    throw new Error('Profile response was malformed');
  }
  if (isSignOutActive() || !isCurrentAuthEpoch(epoch)) {
    throw new Error('Profile read cancelled');
  }
  return parsed.data.user.name;
}
