import { stsBrokerProof, type StsBrokerEnv } from '../secrets';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import type { MintBinding } from '@kilocode/service-token-client';
import {
  GrantPairSchema,
  GrantsLiveAnswerSchema,
  UTS_ENDPOINTS,
  UTS_GRANTS_LIVE_MAX_PAIRS,
  UTS_GRANTS_LIVE_PATH,
  UTS_GRANTS_LIVE_SCOPE,
  type GrantPair,
} from '@kilocode/uts-contracts';
import { fetchWithTimeout } from '@kilocode/worker-utils';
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
 * UTS's answer as `pairKey`s. `held` names grants a prepared hold masks, which delivery skips
 * without retiring anything; `heldReported` is false when the answer omitted the field, so a
 * stamped row that is not live cannot be classified.
 */
export type GrantLivenessAnswer = {
  live: ReadonlySet<string>;
  held: ReadonlySet<string>;
  heldReported: boolean;
};

/**
 * The answer for `pairs`, or null when UTS did not give a complete, well-formed answer, which a
 * later attempt may get. An environment that asks nowhere answers empty sets: none of its stamped
 * rows can ever be sent to. Never throws.
 */
export type GrantLiveness = (pairs: readonly GrantPair[]) => Promise<GrantLivenessAnswer | null>;

/** The answer the route gives when asked for `held`; an earlier producer omits the field. */
const GrantsLiveAnswer = GrantsLiveAnswerSchema.extend({
  held: z.array(GrantPairSchema).max(UTS_GRANTS_LIVE_MAX_PAIRS).optional(),
});

const SidSchema = z.uuid();

export function pairKey(userId: string, sid: string): string {
  return `${userId}\u0000${sid}`;
}

/**
 * The UTS custom domain a same-zone fetch reaches, for production and local development. Every
 * other `WORKER_ENV` asks nowhere, so every stamped row is skipped there for good.
 */
const PRODUCTION_GRANTS_LIVE_URL = `${UTS_ENDPOINTS.production.issuer}${UTS_GRANTS_LIVE_PATH}`;
const DEVELOPMENT_GRANTS_LIVE_URL = `${UTS_ENDPOINTS.development.issuer}${UTS_GRANTS_LIVE_PATH}`;

/** How long each UTS request may take before its stamped rows are skipped. */
const GRANTS_LIVE_TIMEOUT_MS = 5_000;

export type DeliveryGrantsEnv = StsBrokerEnv & { STS?: MintBinding; WORKER_ENV?: string };

/**
 * One UTS call per invocation, with a `uts:grants.live.read` STS token. Nothing is cached: a
 * caller asks right before each provider submission, so a grant ended between two submissions
 * stops the later one.
 */
export function utsGrantLiveness(
  env: DeliveryGrantsEnv,
  ctx: SecretsExecutionContext
): GrantLiveness {
  return async pairs => {
    const url =
      env.WORKER_ENV === 'production'
        ? PRODUCTION_GRANTS_LIVE_URL
        : env.WORKER_ENV === 'development'
          ? DEVELOPMENT_GRANTS_LIVE_URL
          : undefined;
    if (url === undefined) {
      console.warn('delivery_grants_unavailable', { reason: 'environment' });
      return { live: new Set<string>(), held: new Set<string>(), heldReported: true };
    }
    try {
      const read = await readStsToken(env.STS, GRANTS_LIVE_READ, ctx, {
        brokerProof: stsBrokerProof(env),
      });
      if (read.kind !== 'token') {
        console.warn('delivery_grants_unavailable', { reason: read.reason });
        return null;
      }
      const send = (body: unknown) =>
        fetchWithTimeout(
          fetch,
          url,
          {
            method: 'POST',
            headers: { authorization: `Bearer ${read.token}`, 'content-type': 'application/json' },
            body: JSON.stringify(body),
            redirect: 'manual',
          },
          GRANTS_LIVE_TIMEOUT_MS
        );
      // Ask for the hold separation so a prepared credential removal suppresses delivery
      // instead of retiring a registration that resumes when the hold aborts. A UTS of an
      // earlier release parses its body strictly and rejects the unknown field with 400, so ask
      // once more in its own shape: its answer names no holds, which leaves a skipped stamped
      // row retryable rather than retired.
      let response = await send({ pairs, held: true });
      if (response.status === 400) {
        void response.body?.cancel().catch(() => undefined);
        response = await send({ pairs });
      }
      if (response.status !== 200) {
        void response.body?.cancel().catch(() => undefined);
        console.warn('delivery_grants_unavailable', { reason: 'status', status: response.status });
        return null;
      }
      const parsed = GrantsLiveAnswer.safeParse(await response.json().catch(() => null));
      if (!parsed.success) {
        console.warn('delivery_grants_unavailable', { reason: 'malformed' });
        return null;
      }
      const asked = new Set(pairs.map(pair => pairKey(pair.user_id, pair.sid)));
      const live = new Set<string>();
      const held = new Set<string>();
      // An answer naming a pair it was not asked about is not trusted at all.
      for (const [answer, into] of [
        [parsed.data.live, live],
        [parsed.data.held ?? [], held],
      ] as const) {
        for (const pair of answer) {
          const key = pairKey(pair.user_id, pair.sid);
          if (!asked.has(key)) {
            console.warn('delivery_grants_unavailable', { reason: 'unasked_pair' });
            return null;
          }
          into.add(key);
        }
      }
      return { live, held, heldReported: parsed.data.held !== undefined };
    } catch {
      console.warn('delivery_grants_unavailable', { reason: 'error' });
      return null;
    }
  };
}

/**
 * The rows that may be sent to: every row with `utsSid` null, and every stamped row whose exact
 * (userId, utsSid) pair UTS answers live. At most `UTS_GRANTS_LIVE_MAX_PAIRS` distinct pairs are
 * asked; a stamped row beyond them, or with a malformed sid, is skipped. `unknown` is true when a
 * stamped row was skipped only because UTS gave no complete answer, so a later attempt may send
 * it; `held` is true when a row was skipped because a prepared hold masks its grant, which the
 * caller must not record as terminal. A complete answer that names nothing live leaves both false.
 */
export async function deliverableRows<Row extends DeliveryGrantRow>(
  rows: readonly Row[],
  liveness: GrantLiveness
): Promise<{ rows: Row[]; unknown: boolean; held: boolean }> {
  const asked = new Map<string, GrantPair>();
  for (const row of rows) {
    if (row.utsSid === null || !SidSchema.safeParse(row.utsSid).success) continue;
    const key = pairKey(row.userId, row.utsSid);
    if (!asked.has(key) && asked.size < UTS_GRANTS_LIVE_MAX_PAIRS) {
      asked.set(key, { user_id: row.userId, sid: row.utsSid });
    }
  }
  // Nothing to ask about: a malformed stamped sid (or a batch of only legacy rows) is never a
  // target of its own, and only a null sid row may be sent to.
  if (asked.size === 0) {
    return { rows: rows.filter(row => row.utsSid === null), unknown: false, held: false };
  }
  const answer = await liveness([...asked.values()]);
  if (answer === null) {
    const rowsKept = rows.filter(row => row.utsSid === null);
    return { rows: rowsKept, unknown: true, held: false };
  }
  let held = false;
  let unclassified = false;
  for (const row of rows) {
    if (row.utsSid === null) continue;
    const key = pairKey(row.userId, row.utsSid);
    // A malformed sid and a pair past the bound were never asked about.
    if (!asked.has(key) || answer.live.has(key)) continue;
    if (answer.held.has(key)) held = true;
    else if (!answer.heldReported) unclassified = true;
  }
  return {
    rows: rows.filter(
      row => row.utsSid === null || answer.live.has(pairKey(row.userId, row.utsSid))
    ),
    // A producer that cannot name held grants cannot tell a hold from an ended grant: retry.
    unknown: unclassified,
    held,
  };
}
