/**
 * The record a woken service worker restores its download hold from: the one
 * `storage.session` value, its schema, and the two functions that read and
 * write it whole.
 *
 * Session storage dies with the browser session, which is exactly the lifetime
 * of every fact in it: an approval a human gave for one file, and the reports a
 * session still owes its model.
 */
import { z } from 'zod';
import {
  approvalNeedSchema,
  downloadHoldReportSchema,
  downloadHoldTabSchema,
} from './browser-download-hold';
import type { DownloadHold, DownloadHoldReport } from './browser-download-hold';

/** Where the record lives, under one key, so a reader sees one whole value. The prefix selects `storage.session`. */
export const DOWNLOAD_HOLD_STATE_KEY = 'session:kiloDownloadHoldState' as const;

const sessionStateSchema = z.object({
  need: approvalNeedSchema.optional(),
  owed: z.array(downloadHoldReportSchema),
  tabs: z.array(downloadHoldTabSchema),
});

const stateSchema = z.record(z.string(), sessionStateSchema);

export type HoldState = z.infer<typeof stateSchema>;

/**
 * One session's stored record merged with what this worker already knows about it.
 *
 * The live entry is what this worker has seen since it woke — a call's tab registered before the tool ran, the
 * approval it armed, the report it queued — so it wins every fact both carry. The record is the only copy of
 * everything else the session had before the worker slept. A tab detached since then survives in neither.
 */
export const mergeSession = ({
  detached,
  existing,
  stored,
}: {
  readonly detached: ReadonlySet<number>;
  readonly existing: HoldState[string] | undefined;
  readonly stored: HoldState[string];
}): HoldState[string] => {
  const recorded = stored.tabs.filter(
    tab =>
      !detached.has(tab.tabId) && existing?.tabs.some(entry => entry.tabId === tab.tabId) !== true
  );
  const live = (existing?.tabs ?? []).filter(tab => !detached.has(tab.tabId));

  return {
    need: existing?.need ?? stored.need,
    owed: [...stored.owed, ...(existing?.owed ?? [])],
    tabs: [...recorded, ...live],
  };
};

/**
 * Applies a stored record to a session's live mirror and the hold. Each session's record is merged into what the
 * worker already knows (see {@link mergeSession}), a closed session is dropped whole, and only the facts the record
 * alone carried reach the hold: a tab it does not have, and an approval it has no need for. What a waking call
 * registered and armed before this read is therefore never replaced by the older record.
 */
export const restoreSessions = ({
  closed,
  detached,
  hold,
  state,
  stored,
}: {
  readonly closed: ReadonlySet<string>;
  readonly detached: ReadonlySet<number>;
  readonly hold: Pick<DownloadHold, 'arm' | 'needOf' | 'tab'>;
  readonly state: HoldState;
  readonly stored: HoldState;
}): void => {
  for (const [session, record] of Object.entries(stored)) {
    // A session closed before the record was read is gone for good: its tabs and its need died with it.
    if (!closed.has(session)) {
      const existing = state[session];
      const merged = mergeSession({ detached, existing, stored: record });

      state[session] = merged;

      // The live mirror is the authority for the tabs this worker registered: one it already holds keeps its page
      // And step, and the record's older copy of the same tab id is not put back over it.
      for (const tab of merged.tabs) {
        if (existing?.tabs.some(entry => entry.tabId === tab.tabId) !== true) {
          hold.tab({
            page: tab.page,
            session: tab.session,
            step: tab.step === undefined ? undefined : { ...tab.step },
            tabId: tab.tabId,
          });
        }
      }

      // The hold itself answers an approval the waking call armed: the record's is only the tie when it has none. A
      // Mirror alone would say nothing, because the call's need is in both by then while the hold may have dropped an
      // Older token as expired.
      if (record.need !== undefined && hold.needOf(session) === undefined) {
        hold.arm({
          ...record.need,
          step: record.need.step === undefined ? undefined : { ...record.need.step },
        });
      }
    }
  }
};

/**
 * One session's reports as the model reads them: the mirror's owed reports first, then the ones the live hold
 * drained, deduplicated by `(filename, tabId)` — the same download is queued by whichever side saw it, and a session
 * that reads its reports needs it once. The first occurrence stands unless a later one says the file may be saved:
 * a stopped file's report must never hide one that escaped.
 */
export const mergeReports = (
  live: readonly DownloadHoldReport[],
  owed: HoldState[string]['owed']
): HoldState[string]['owed'] => {
  const merged = new Map<string, HoldState[string]['owed'][number]>();

  for (const report of [...owed, ...live]) {
    const key = JSON.stringify([report.filename, report.tabId]);
    const first = merged.get(key);

    if (first === undefined || (report.kept && !first.kept)) {
      merged.set(key, report);
    }
  }

  return [...merged.values()];
};

/** The `storage.session` slice the record needs: the same area the tab leases live in. */
export interface SessionStorageApi {
  // oxlint-disable-next-line anti-slop/no-unknown-returns -- storage hands back whatever an earlier write left; `readState` parses it with the record schema.
  readonly getItem: (key: typeof DOWNLOAD_HOLD_STATE_KEY) => Promise<unknown>;
  readonly setItem: (key: typeof DOWNLOAD_HOLD_STATE_KEY, value: unknown) => Promise<void> | void;
}

/** Whether the record was read; a failed read must not be mistaken for an empty one. */
export type HoldStateRead =
  | { readonly ok: true; readonly state: HoldState }
  | { readonly ok: false };

/**
 * Reads the record and tells a storage failure apart from one that is missing or malformed, so a waking worker never
 * replaces a record it could not read with its partial view.
 */
export const readStateResult = async (
  api: SessionStorageApi | undefined
): Promise<HoldStateRead> => {
  if (api === undefined) {
    return { ok: true, state: {} };
  }

  try {
    const parsed = stateSchema.safeParse(await api.getItem(DOWNLOAD_HOLD_STATE_KEY));

    return { ok: true, state: parsed.success ? parsed.data : {} };
  } catch {
    return { ok: false };
  }
};

export const readState = async (api: SessionStorageApi | undefined): Promise<HoldState> => {
  const result = await readStateResult(api);

  return result.ok ? result.state : {};
};

/** The record without its approvals: a restarted worker still guards every tab and owes every report, and arms nothing. */
const withoutNeeds = (state: HoldState): HoldState =>
  Object.fromEntries(
    Object.entries(state).map(([session, { owed, tabs }]) => [session, { owed, tabs }])
  );

/**
 * Writes the whole record. A write that fails leaves the previous record, which may still arm an approval this
 * worker has spent, so the last attempt drops the approvals. It keeps the tabs: a restarted worker that knew none
 * would let every download of the agent through.
 */
export const writeState = async (
  api: SessionStorageApi | undefined,
  state: HoldState
): Promise<void> => {
  if (api === undefined) {
    return;
  }

  for (const record of [state, state, withoutNeeds(state)]) {
    try {
      // eslint-disable-next-line no-await-in-loop -- each attempt runs only after the previous one failed
      await api.setItem(DOWNLOAD_HOLD_STATE_KEY, record);

      return;
    } catch {
      // The next attempt writes again, and the last one writes a smaller record.
    }
  }
};
