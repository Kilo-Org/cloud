import { CONTROL_PLANE_DEADLINE_MS, withDeadline } from '@kilocode/event-service';
import { z } from 'zod';

import { buildAuthHeaders } from '@/lib/auth/auth-header';
import { currentAuthEpoch, isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import { isSignOutActive } from '@/lib/auth/sign-out-state';
import { kiloApiAccessToken } from '@/lib/auth/uts-api';
import { PROFILE_SCOPE } from '@/lib/auth/uts-config';
import { buildClientMetadataHeaders } from '@/lib/client-metadata';
import { WEB_BASE_URL } from '@/lib/config';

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
export function readProfileDisplayName(signal: AbortSignal): Promise<string> {
  const epoch = currentAuthEpoch();
  return withDeadline(
    CONTROL_PLANE_DEADLINE_MS,
    async deadline => {
      if (isSignOutActive() || !isCurrentAuthEpoch(epoch)) {
        throw new Error('Profile read cancelled');
      }
      const token = await kiloApiAccessToken(PROFILE_SCOPE, epoch);
      if (deadline.aborted) {
        throw deadline.reason;
      }
      if (isSignOutActive() || !isCurrentAuthEpoch(epoch)) {
        throw new Error('Profile read cancelled');
      }
      const response = await fetch(`${WEB_BASE_URL}/api/profile`, {
        method: 'GET',
        credentials: 'omit',
        redirect: 'error',
        headers: {
          Accept: 'application/json',
          ...buildAuthHeaders(token),
          ...buildClientMetadataHeaders(),
        },
        signal: deadline,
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
    },
    signal
  );
}
