import { CONTROL_PLANE_DEADLINE_MS, withDeadline } from '@kilocode/event-service';
import { type SessionDiffFile, sessionDiffReadSchema } from '@kilocode/session-ingest-contracts';
import { queryOptions } from '@tanstack/react-query';
import { fetch } from 'expo/fetch';
import { z } from 'zod';

import { currentAuthEpoch, isCurrentAuthEpoch } from './auth/auth-epoch';
import { isSignOutTeardownActive } from './auth/auth-transition-state';
import { MobileUtsError } from './auth/uts-error';

/** The change view's payload: the stored files, or the one oversized answer. */
export type PersonalSessionDiff =
  | { kind: 'files'; files: SessionDiffFile[] }
  | { kind: 'too_large' }
  | { kind: 'unavailable' };

/** The stored diff is not published yet; a later read may succeed. */
export class SessionDiffRetryableError extends Error {
  constructor() {
    super('Session diff read failed: retryable_failure');
  }
}

/**
 * The restored grant predates `session-ingest:sessions.diff`. Retrying cannot fix it: the user
 * must authorize again so the issuer mints a grant that includes the scope.
 */
export class SessionDiffReauthorizationRequiredError extends Error {
  constructor() {
    super('Session diff read requires a new authorization');
    this.name = 'SessionDiffReauthorizationRequiredError';
  }
}

const sessionDiffResponseSchema = z.object({
  success: z.literal(true),
  kiloSessionId: z.string(),
  diff: sessionDiffReadSchema,
});

export function personalSessionDiffQuery(userId: string | undefined, sessionId: string) {
  return queryOptions({
    queryKey: ['session-changes', 'session-ingest-diff', userId, sessionId] as const,
    queryFn: ({ signal }) => fetchPersonalSessionDiff(sessionId, signal),
    enabled: userId !== undefined,
    staleTime: 0,
    retry: (failureCount, error) =>
      !(error instanceof SessionDiffReauthorizationRequiredError) && failureCount < 3,
  });
}

export function fetchPersonalSessionDiff(
  sessionId: string,
  signal?: AbortSignal
): Promise<PersonalSessionDiff> {
  const epoch = currentAuthEpoch();
  return withDeadline(
    CONTROL_PLANE_DEADLINE_MS,
    async deadline => {
      // The credential store is a native module. A build or test that never reads a diff must
      // not load it, so the import stays lazy by design.
      const { mobileSessionIngestDiffCredential } = await import('./auth/uts-session-ingest');
      let credential: { origin: string; token: string };
      try {
        credential = await mobileSessionIngestDiffCredential(epoch);
      } catch (error) {
        if (error instanceof MobileUtsError && error.code === 'invalid_scope') {
          throw new SessionDiffReauthorizationRequiredError();
        }
        throw error;
      }
      const { origin, token } = credential;
      const path = `${origin}/api/session/${encodeURIComponent(sessionId)}/diff`;
      const init = {
        credentials: 'omit',
        redirect: 'error',
        headers: { Accept: 'application/json', Authorization: `Bearer ${token}` },
        signal: deadline,
      } as const;
      if (deadline.aborted) {
        throw deadline.reason;
      }
      if (!isCurrentAuthEpoch(epoch) || isSignOutTeardownActive()) {
        throw new MobileUtsError('superseded');
      }
      const response = await fetch(path, init);
      if (response.status === 404) {
        return { kind: 'unavailable' };
      }
      if (!response.ok) {
        throw new Error(`Session diff read failed: ${response.status}`);
      }
      const parsed = sessionDiffResponseSchema.safeParse(await response.json());
      if (!parsed.success || parsed.data.kiloSessionId !== sessionId) {
        throw new Error('Session diff read returned an unexpected response');
      }
      const { diff } = parsed.data;
      if (diff.kind === 'value') {
        return { kind: 'files', files: diff.files };
      }
      if (diff.kind === 'too_large') {
        return { kind: 'too_large' };
      }
      if (diff.kind === 'retryable_failure') {
        throw new SessionDiffRetryableError();
      }
      throw new Error(`Session diff read failed: ${diff.kind}`);
    },
    signal
  );
}
