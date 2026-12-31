/**
 * The record a woken service worker restores its persistent response interception from: the tabs whose agent session
 * still wants Document pauses answered, and the downloads stopped while no intercept call was active.
 *
 * Session storage dies with the browser session, which is exactly the lifetime of both facts. A worker that stops
 * while an interceptor was armed leaves no watcher behind; the next worker restores the armed tabs before any call
 * runs, so a delayed response is not left paused with nobody to answer it. A worker that sleeps after an idle disarm
 * keeps the tabs as dormant entries and arms them again when it wakes.
 */
import { z } from 'zod';

/** One stopped response, ready to report: the file's name and the url it was going to. */
export interface InterceptedStop {
  readonly filename: string;
  readonly url: string;
}

/** Where the record lives, under one key, so a reader sees one whole value. The prefix selects `storage.session`. */
export const RESPONSE_INTERCEPT_STATE_KEY = 'session:kiloBrowserResponseInterceptState' as const;

const stopSchema = z.object({
  filename: z.string(),
  url: z.string(),
});

const armedTabSchema = z.object({
  ownerSession: z.string().optional(),
  tabId: z.number().int(),
});

const stateSchema = z.object({
  armed: z.array(armedTabSchema),
  late: z.record(z.string(), z.array(stopSchema)),
});

export type PersistedResponseInterceptState = z.infer<typeof stateSchema>;

export interface ResponseInterceptPersistence {
  /** `undefined` when storage held nothing usable: no interceptor survives. */
  readonly read: () => Promise<PersistedResponseInterceptState | undefined>;
  readonly write: (state: PersistedResponseInterceptState) => Promise<void>;
}

const normalizeState = (state: PersistedResponseInterceptState) => ({
  armed: state.armed.map(tab =>
    tab.ownerSession === undefined
      ? { tabId: tab.tabId }
      : { ownerSession: tab.ownerSession, tabId: tab.tabId }
  ),
  late: Object.fromEntries(
    Object.entries(state.late)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([session, stops]) => [
        session,
        stops.map(stop => ({ filename: stop.filename, url: stop.url })),
      ])
  ),
});

const fingerprintState = (state: PersistedResponseInterceptState): string =>
  JSON.stringify(normalizeState(state));

/** `storage.session` as the record needs it: the same area the tab leases and the download hold live in. */
export const createStorageSessionResponseInterceptPersistence = (storageArea: {
  // oxlint-disable-next-line anti-slop/no-unknown-returns -- storage hands back whatever an earlier write left; `read` parses it with the record schema.
  readonly getItem: (key: typeof RESPONSE_INTERCEPT_STATE_KEY) => unknown;
  readonly setItem: (
    key: typeof RESPONSE_INTERCEPT_STATE_KEY,
    value: PersistedResponseInterceptState
  ) => Promise<void> | void;
}): ResponseInterceptPersistence => {
  let lastFingerprint: string | undefined;

  return {
    read: async () => {
      const parsed = stateSchema.safeParse(await storageArea.getItem(RESPONSE_INTERCEPT_STATE_KEY));

      if (!parsed.success) {
        lastFingerprint = undefined;
        return undefined;
      }

      lastFingerprint = fingerprintState(parsed.data);
      return parsed.data;
    },
    write: async state => {
      const nextFingerprint = fingerprintState(state);

      if (nextFingerprint === lastFingerprint) {
        return;
      }

      try {
        const late: Record<string, InterceptedStop[]> = {};

        for (const [session, stops] of Object.entries(state.late)) {
          late[session] = stops.map(stop => ({ filename: stop.filename, url: stop.url }));
        }

        await storageArea.setItem(RESPONSE_INTERCEPT_STATE_KEY, {
          armed: state.armed.map(tab => ({ ...tab })),
          late,
        });
        lastFingerprint = nextFingerprint;
      } catch {
        // A write that fails leaves the previous record: a woken worker owns no more tabs, never fewer.
      }
    },
  };
};
