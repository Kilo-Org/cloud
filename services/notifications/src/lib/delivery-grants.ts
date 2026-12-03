import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import type { MintBinding } from '@kilocode/service-token-client';
import {
  GrantsLiveAnswerSchema,
  UTS_GRANTS_LIVE_MAX_PAIRS,
  UTS_GRANTS_LIVE_PATH,
  UTS_GRANTS_LIVE_SCOPE,
  type GrantPair,
} from '@kilocode/uts-contracts';
import { readStsToken } from '@kilocode/worker-utils/sts-sender';
import { z } from 'zod';

/**
 * A delivery registration (`user_push_tokens` or `user_activity_tokens` row) written by a verified
 * `kilo-mobile` UTS delivery grant carries that grant's `sid` in `uts_sid`. Such a row is sent to
 * only while UTS answers its exact (user, sid) pair live (`POST /internal/grants/live`). A row
 * with `uts_sid` null (a legacy bearer or WidgetKit) delivers exactly as before and costs no call.
 * When UTS cannot answer, every stamped row is skipped and every null row still sends.
 */

export const GRANTS_LIVE_READ = { audience: 'uts', scope: UTS_GRANTS_LIVE_SCOPE } as const;

export type DeliveryGrantRow = { userId: string; utsSid: string | null };

/**
 * The live subset of `pairs` as `pairKey`s, or null when UTS did not give a complete, well-formed
 * answer. Never throws.
 */
export type GrantLiveness = (pairs: readonly GrantPair[]) => Promise<ReadonlySet<string> | null>;

const SidSchema = z.uuid();

export function pairKey(userId: string, sid: string): string {
  return `${userId}\u0000${sid}`;
}

/** The UTS mint Worker's default entrypoint; the host is never resolved. */
const GRANTS_LIVE_URL = `https://uts${UTS_GRANTS_LIVE_PATH}`;

export type DeliveryGrantsEnv = { STS?: MintBinding; UTS?: Fetcher };

/** One UTS call per invocation, with a `uts:grants.live.read` STS token. */
export function utsGrantLiveness(
  env: DeliveryGrantsEnv,
  ctx: SecretsExecutionContext
): GrantLiveness {
  return async pairs => {
    const uts = env.UTS;
    if (uts === undefined) {
      console.warn('delivery_grants_unavailable', { reason: 'uts_unbound' });
      return null;
    }
    try {
      const read = await readStsToken(env.STS, GRANTS_LIVE_READ, ctx);
      if (read.kind !== 'token') {
        console.warn('delivery_grants_unavailable', { reason: read.reason });
        return null;
      }
      const response = await uts.fetch(GRANTS_LIVE_URL, {
        method: 'POST',
        headers: { authorization: `Bearer ${read.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ pairs }),
        redirect: 'manual',
      });
      if (response.status !== 200) {
        console.warn('delivery_grants_unavailable', { reason: 'status', status: response.status });
        return null;
      }
      const parsed = GrantsLiveAnswerSchema.safeParse(await response.json().catch(() => null));
      if (!parsed.success) {
        console.warn('delivery_grants_unavailable', { reason: 'malformed' });
        return null;
      }
      const asked = new Set(pairs.map(pair => pairKey(pair.user_id, pair.sid)));
      const live = new Set<string>();
      for (const pair of parsed.data.live) {
        const key = pairKey(pair.user_id, pair.sid);
        // An answer naming a pair it was not asked about is not trusted at all.
        if (!asked.has(key)) {
          console.warn('delivery_grants_unavailable', { reason: 'unasked_pair' });
          return null;
        }
        live.add(key);
      }
      return live;
    } catch {
      console.warn('delivery_grants_unavailable', { reason: 'error' });
      return null;
    }
  };
}

/**
 * `liveness` for one delivery pass: each answered pair is reused for the rest of the pass, an
 * unanswered pair (UTS down) is asked again by the next read of that pass. A pass is one dispatch
 * or one glanceable refresh, never longer.
 */
export function perPassLiveness(liveness: GrantLiveness): GrantLiveness {
  const answered = new Map<string, boolean>();
  return async pairs => {
    const unknown = pairs.filter(pair => !answered.has(pairKey(pair.user_id, pair.sid)));
    if (unknown.length > 0) {
      const live = await liveness(unknown);
      if (live === null) return null;
      for (const pair of unknown) {
        const key = pairKey(pair.user_id, pair.sid);
        answered.set(key, live.has(key));
      }
    }
    return new Set(
      pairs
        .map(pair => pairKey(pair.user_id, pair.sid))
        .filter(key => answered.get(key) === true)
    );
  };
}

/**
 * The rows that may be sent to: every row with `utsSid` null, and every stamped row whose exact
 * (userId, utsSid) pair UTS answers live. At most `UTS_GRANTS_LIVE_MAX_PAIRS` distinct pairs are
 * asked; a stamped row beyond them, or with a malformed sid, is skipped.
 */
export async function deliverableRows<Row extends DeliveryGrantRow>(
  rows: readonly Row[],
  liveness: GrantLiveness
): Promise<Row[]> {
  const asked = new Map<string, GrantPair>();
  for (const row of rows) {
    if (row.utsSid === null || !SidSchema.safeParse(row.utsSid).success) continue;
    const key = pairKey(row.userId, row.utsSid);
    if (!asked.has(key) && asked.size < UTS_GRANTS_LIVE_MAX_PAIRS) {
      asked.set(key, { user_id: row.userId, sid: row.utsSid });
    }
  }
  const live = asked.size === 0 ? new Set<string>() : await liveness([...asked.values()]);
  return rows.filter(
    row => row.utsSid === null || live?.has(pairKey(row.userId, row.utsSid)) === true
  );
}
