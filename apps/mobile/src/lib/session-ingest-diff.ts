import { CONTROL_PLANE_DEADLINE_MS, withDeadline } from '@kilocode/event-service';
import { sessionDiffReadSchema, type SessionDiffFile } from '@kilocode/session-ingest-contracts';
import { fetch } from 'expo/fetch';
import { z } from 'zod';

import { currentAuthEpoch, isCurrentAuthEpoch } from './auth/auth-epoch';
import { MobileUtsError } from './auth/uts-error';

/** The change view's payload: the stored files, or the one oversized answer. */
export type PersonalSessionDiff =
  | { kind: 'files'; files: SessionDiffFile[] }
  | { kind: 'too_large' }
  | { kind: 'unavailable' };

const sessionDiffResponseSchema = z.object({
  success: z.literal(true),
  kiloSessionId: z.string(),
  diff: sessionDiffReadSchema,
});

const personalAvailabilitySchema = z.object({ kind: z.literal('personal') });

export async function fetchPersonalSessionDiff(
  sessionId: string,
  signal?: AbortSignal
): Promise<PersonalSessionDiff> {
  const epoch = currentAuthEpoch();
  return withDeadline(
    CONTROL_PLANE_DEADLINE_MS,
    async deadline => {
      // The native credential store must not load in legacy-only consumers.
      const { mobileSessionIngestDiffCredential } = await import('./auth/uts-session-ingest');
      const { origin, token } = await mobileSessionIngestDiffCredential(epoch);
      const path = `${origin}/api/session/${encodeURIComponent(sessionId)}/diff`;
      const init = {
        credentials: 'omit',
        redirect: 'error',
        headers: { Accept: 'application/json', Authorization: `Bearer ${token}` },
        signal: deadline,
      } as const;
      if (deadline.aborted) throw deadline.reason;
      if (!isCurrentAuthEpoch(epoch)) throw new MobileUtsError('superseded');
      const availability = await fetch(`${path}?view=availability`, init);
      if (availability.status === 404) return { kind: 'unavailable' };
      if (!availability.ok) {
        throw new Error(`Session diff availability failed: ${availability.status}`);
      }
      personalAvailabilitySchema.parse(await availability.json());
      if (deadline.aborted) throw deadline.reason;
      if (!isCurrentAuthEpoch(epoch)) throw new MobileUtsError('superseded');
      const response = await fetch(path, init);
      if (response.status === 404) return { kind: 'unavailable' };
      if (!response.ok) throw new Error(`Session diff read failed: ${response.status}`);
      const parsed = sessionDiffResponseSchema.safeParse(await response.json());
      if (!parsed.success || parsed.data.kiloSessionId !== sessionId) {
        throw new Error('Session diff read returned an unexpected response');
      }
      const { diff } = parsed.data;
      if (diff.kind === 'value') return { kind: 'files', files: diff.files };
      if (diff.kind === 'too_large') return { kind: 'too_large' };
      throw new Error(`Session diff read failed: ${diff.kind}`);
    },
    signal
  );
}
