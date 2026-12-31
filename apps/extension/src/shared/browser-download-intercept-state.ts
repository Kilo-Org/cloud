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

/**
 * A deterministic encoding of the whole record for comparing snapshots: armed tabs ordered by id, late-stop session
 * keys sorted, and only schema fields kept. Two records that restore the same interception encode identically.
 */
export const serializeResponseInterceptState = (state: PersistedResponseInterceptState): string => {
  const late: Record<string, readonly InterceptedStop[]> = {};

  for (const session of Object.keys(state.late).sort()) {
    const stops = state.late[session];

    if (stops !== undefined) {
      late[session] = stops.map(stop => ({
        filename: stop.filename,
        url: stop.url,
      }));
    }
  }

  const armed = state.armed
    .map(tab =>
      tab.ownerSession === undefined
        ? { tabId: tab.tabId }
        : { ownerSession: tab.ownerSession, tabId: tab.tabId }
    )
    .sort((left, right) => left.tabId - right.tabId);

  return JSON.stringify({ armed, late });
};

const pendingWriteFailures = new WeakMap<ResponseInterceptPersistence, boolean>();

/** Whether the last write through a storage adapter failed without surfacing the storage error. */
export const responseInterceptWriteFailed = (persistence: ResponseInterceptPersistence): boolean =>
  pendingWriteFailures.get(persistence) === true;

/** `storage.session` as the record needs it: the same area the tab leases and the download hold live in. */
export const createStorageSessionResponseInterceptPersistence = (storageArea: {
  // oxlint-disable-next-line anti-slop/no-unknown-returns -- storage hands back whatever an earlier write left; `read` parses it with the record schema.
  readonly getItem: (key: typeof RESPONSE_INTERCEPT_STATE_KEY) => unknown;
  readonly setItem: (
    key: typeof RESPONSE_INTERCEPT_STATE_KEY,
    value: PersistedResponseInterceptState
  ) => Promise<void> | void;
}): ResponseInterceptPersistence => {
  /** The normalized snapshot last successfully read or written, so an identical rewrite is skipped. */
  let lastSnapshot: string | undefined;
  /** Serializes writes so an older snapshot can never settle after and replace a newer one. */
  let writeTail: Promise<void> = Promise.resolve();

  const persistence: ResponseInterceptPersistence = {
    read: async () => {
      const parsed = stateSchema.safeParse(await storageArea.getItem(RESPONSE_INTERCEPT_STATE_KEY));

      if (!parsed.success) {
        lastSnapshot = undefined;

        return undefined;
      }

      lastSnapshot = serializeResponseInterceptState(parsed.data);

      return parsed.data;
    },
    write: state => {
      const run = async (): Promise<void> => {
        const snapshot = serializeResponseInterceptState(state);

        if (snapshot === lastSnapshot) {
          return;
        }

        const late: Record<string, InterceptedStop[]> = {};

        for (const [session, stops] of Object.entries(state.late)) {
          late[session] = stops.map(stop => ({ filename: stop.filename, url: stop.url }));
        }

        const record: PersistedResponseInterceptState = {
          armed: state.armed.map(tab => ({ ...tab })),
          late,
        };

        try {
          await storageArea.setItem(RESPONSE_INTERCEPT_STATE_KEY, record);
          lastSnapshot = snapshot;
          pendingWriteFailures.delete(persistence);
        } catch {
          pendingWriteFailures.set(persistence, true);
          // A write that fails leaves the previous record and the cached snapshot: a later persist retries it.
        }
      };

      const result = writeTail.then(run);

      writeTail = result.catch(() => undefined);

      return result;
    },
  };

  return persistence;
};
