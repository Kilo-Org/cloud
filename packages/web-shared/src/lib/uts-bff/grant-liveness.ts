import 'server-only';
import {
  GrantsLiveAnswerSchema,
  UTS_ENDPOINTS,
  UTS_GRANTS_LIVE_MAX_PAIRS,
  UTS_GRANTS_LIVE_PATH,
  UTS_GRANTS_LIVE_SCOPE,
  UTS_INTERNAL_AUDIENCE,
  type GrantPair,
  type UtsEnvironment,
} from '@kilocode/uts-contracts';
import { stsServiceToken } from '@kilocode/web-shared/lib/sts-service-tokens';
import { utsDeploymentEnvironment } from '@kilocode/web-shared/lib/user/uts-environment-transport';
import { readBoundedAuthorityJson } from './web-authority-transport';

/**
 * Which of the exact (user, sid) pairs name a live `kilo-mobile` grant, from UTS
 * (`POST /internal/grants/live`, scope `uts:grants.live.read`). `null` means UTS gave no complete,
 * trustworthy answer: an outage, a refusal, a malformed body, an answer naming a pair it was not
 * asked about, more pairs than one call may ask, or a deployment that is not production (only
 * production is granted the scope, and its tokens are verified against the production UTS; any
 * other deployment mints nothing and asks nowhere). `signal` is the caller's deadline; an abort is
 * also `null`. Nothing is cached.
 */
export type GrantLiveness = (
  pairs: readonly GrantPair[],
  signal: AbortSignal
) => Promise<ReadonlySet<string> | null>;

export function grantPairKey(pair: GrantPair): string {
  return `${pair.user_id}\u0000${pair.sid}`;
}

export function createUtsGrantLiveness({
  environment,
  issuer,
  mint,
  fetchImpl = fetch,
}: {
  /** This deployment's UTS environment, read on every call. */
  environment: () => UtsEnvironment | null;
  issuer: string;
  mint: (request: {
    audience: typeof UTS_INTERNAL_AUDIENCE;
    scope: typeof UTS_GRANTS_LIVE_SCOPE;
  }) => Promise<string>;
  fetchImpl?: typeof fetch;
}): GrantLiveness {
  return async (pairs, signal) => {
    if (pairs.length === 0) return new Set();
    if (pairs.length > UTS_GRANTS_LIVE_MAX_PAIRS) return null;
    if (environment() !== 'production') return null;
    try {
      const token = await mint({ audience: UTS_INTERNAL_AUDIENCE, scope: UTS_GRANTS_LIVE_SCOPE });
      const response = await fetchImpl(new URL(UTS_GRANTS_LIVE_PATH, issuer), {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ pairs }),
        redirect: 'error',
        signal,
      });
      if (response.status !== 200) {
        void response.body?.cancel().catch(() => undefined);
        return null;
      }
      const parsed = GrantsLiveAnswerSchema.safeParse(await readBoundedAuthorityJson(response));
      if (!parsed.success) return null;
      const asked = new Set(pairs.map(grantPairKey));
      const live = new Set<string>();
      for (const pair of parsed.data.live) {
        const key = grantPairKey(pair);
        if (!asked.has(key)) return null;
        live.add(key);
      }
      return live;
    } catch {
      return null;
    }
  };
}

export const utsGrantLiveness = createUtsGrantLiveness({
  environment: () => utsDeploymentEnvironment(),
  issuer: UTS_ENDPOINTS.production.issuer,
  mint: request => stsServiceToken('production', request),
});
