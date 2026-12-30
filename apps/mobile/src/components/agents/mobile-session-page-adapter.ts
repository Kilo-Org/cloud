import {
  type KiloSdkMessageHistory,
  type KiloSessionId,
  type SessionSnapshotPageOutcome,
} from '@kilocode/cloud-agent-sdk';
import { sessionSnapshotPageOutcomeFromMessagesPage } from '@kilocode/cloud-agent-sdk/snapshot-page';
import { trpcClient } from '@/lib/trpc';

/** A page read plus the parent id the same payload carried. */
export type MobileSessionSnapshotRead = {
  outcome: SessionSnapshotPageOutcome;
  /** `null` is an answer — a root session; `undefined` means the payload lacks it. */
  parentSessionId: string | null | undefined;
};

/**
 * Read a bounded page of session messages for the mobile client.
 *
 * Maps the shared `KiloSdkMessageHistory` union to the SDK's
 * `SessionSnapshotPageOutcome`:
 * - Page variant → success outcome with messages, cursor, omitted count,
 *   and the Cloud Agent event-log watermark
 * - Failure variants → passed through verbatim (retryable, too_large, invalid_data)
 * - Null history → empty success page (existing session with zero messages). A genuine
 *   NOT_FOUND is returned as a thrown/rejected TRPCError, never as `history === null`.
 *
 * Both success arms also carry the page's preparation rows, which are not part
 * of the message history: a run whose sandbox preparation failed has zero
 * messages, and opening it shows its own failed stage and reason (with the
 * question row's Retry and Copy) instead of an empty transcript.
 *
 * The adapter does not re-validate the tRPC response; it trusts the shared
 * contract and uses structural narrowing to distinguish page from failure.
 *
 * The parent id is returned beside the outcome rather than folded into its
 * `info`: the transport replays that `info` as `session.created`, and a page
 * that reports a parent there would enter the SDK's root-session bookkeeping as
 * a child, which is not what the opened session is.
 */
export async function readMobileSessionSnapshotPage(
  kiloSessionId: KiloSessionId,
  options: { cursor?: string; signal?: AbortSignal }
): Promise<MobileSessionSnapshotRead> {
  const input = {
    session_id: kiloSessionId,
    ...(options.cursor ? { cursor: options.cursor } : {}),
  };
  const result =
    options.signal === undefined
      ? await trpcClient.cliSessionsV2.getSessionMessagesPage.query(input)
      : await trpcClient.cliSessionsV2.getSessionMessagesPage.query(input, {
          signal: options.signal,
        });
  // The router always projects the parent id, but mobile ships independently of
  // the API: an older server omits the field, so it is read as optional here.
  // The assignment widens `result` structurally; it is not an assertion.
  const payload: { parentSessionId?: string | null } = result;
  const parentSessionId = payload.parentSessionId;
  const history = result.history as KiloSdkMessageHistory | null;

  return {
    parentSessionId,
    outcome: sessionSnapshotPageOutcomeFromMessagesPage({ ...result, history }),
  };
}

/** The page outcome alone, for callers that do not read the parent id. */
export async function fetchMobileSessionSnapshotPage(
  kiloSessionId: KiloSessionId,
  options: { cursor?: string; signal?: AbortSignal }
): Promise<SessionSnapshotPageOutcome> {
  const { outcome } = await readMobileSessionSnapshotPage(kiloSessionId, options);
  return outcome;
}
