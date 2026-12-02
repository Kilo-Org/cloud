// The personal session change view, read from Session Ingest with the app's own credential.
//
// The same route answers the Web's `cliSessionsV2.getSessionDiff` for legacy clients; a build
// that holds `session-ingest:sessions.diff` reads it directly, so the change view of a personal
// session needs neither a Web credential nor the message pages the read scope also opens.

import { CONTROL_PLANE_DEADLINE_MS, withDeadline } from '@kilocode/event-service';
import { sessionDiffReadSchema, type SessionDiffFile } from '@kilocode/session-ingest-contracts';
import { fetch } from 'expo/fetch';
import { z } from 'zod';

import { currentAuthEpoch } from './auth/auth-epoch';

/** The change view's payload: the stored files, or the one oversized answer. */
export type PersonalSessionDiff =
  | { kind: 'files'; files: SessionDiffFile[] }
  | { kind: 'too_large' };

const sessionDiffResponseSchema = z.object({
  success: z.literal(true),
  kiloSessionId: z.string(),
  diff: sessionDiffReadSchema,
});

/**
 * One read of a personal session's cumulative diff, bounded by the control-plane deadline like
 * every other read the app makes. A session that is missing, or that belongs to an organization,
 * answers 404: this credential reads personal sessions only.
 */
export async function fetchPersonalSessionDiff(
  sessionId: string,
  signal?: AbortSignal
): Promise<PersonalSessionDiff> {
  // The native credential store is a native module: a build or a test that never reads a diff
  // must not load it just to import this module.
  const { mobileSessionIngestDiffCredential } = await import('./auth/uts-session-ingest');
  const { origin, token } = await mobileSessionIngestDiffCredential(currentAuthEpoch());
  const response = await withDeadline(
    CONTROL_PLANE_DEADLINE_MS,
    deadline =>
      fetch(`${origin}/api/session/${encodeURIComponent(sessionId)}/diff`, {
        credentials: 'omit',
        redirect: 'error',
        headers: { Accept: 'application/json', Authorization: `Bearer ${token}` },
        signal: deadline,
      }),
    signal
  );
  if (response.status === 404) {
    throw new Error('Session not found');
  }
  if (!response.ok) {
    throw new Error(`Session diff read failed: ${response.status}`);
  }
  const parsed = sessionDiffResponseSchema.safeParse(await response.json());
  if (!parsed.success) {
    throw new Error('Session diff read returned an unexpected response');
  }
  const { diff } = parsed.data;
  if (diff.kind === 'value') {
    return { kind: 'files', files: diff.files };
  }
  if (diff.kind === 'too_large') {
    return { kind: 'too_large' };
  }
  throw new Error(`Session diff read failed: ${diff.kind}`);
}
