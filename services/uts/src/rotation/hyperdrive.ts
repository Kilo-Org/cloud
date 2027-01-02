import { fetchWithTimeout } from '@kilocode/worker-utils';
import { z } from 'zod';
import { readBoundedText } from '../request-body';
import type { DirectTarget } from './postgres';

const FETCH_TIMEOUT_MS = 10_000;

/**
 * https://developers.cloudflare.com/api/resources/hyperdrive/subresources/configs/methods/get/:
 * the fields of a config's origin the job reads, and the names of any other origin fields (such as
 * an Access client id), which a PATCH of the origin would drop.
 */
const OriginSchema = z
  .object({
    scheme: z.enum(['postgres', 'postgresql']),
    host: z.string().min(1),
    port: z.number().int().positive(),
    database: z.string().min(1),
    user: z.string().min(1),
  })
  .loose()
  .transform(({ scheme, host, port, database, user, ...rest }) => ({
    scheme,
    host,
    port,
    database,
    user,
    otherFields: Object.keys(rest),
  }));

const ConfigResponseSchema = z.object({
  success: z.literal(true),
  result: z.object({ id: z.string(), origin: OriginSchema }),
});

export type HyperdriveOrigin = z.infer<typeof OriginSchema>;

export type HyperdriveFailure =
  /** A timeout, a transport failure, 429 or 5xx: the next run tries again. */
  | { status: 'unreachable'; detail: string }
  /** A refused token, a missing config or a malformed answer: a configuration error. */
  | { status: 'refused'; detail: string };

export type HyperdriveRead = { status: 'ok'; origin: HyperdriveOrigin } | HyperdriveFailure;

export type HyperdriveSwitch = { status: 'switched' } | HyperdriveFailure;

/** The origin's direct endpoint, which the `ALTER` connects to. */
export function directTarget(origin: HyperdriveOrigin): DirectTarget {
  return { host: origin.host, port: origin.port, database: origin.database };
}

/** A timeout or transport failure, preserving whether the request timed out. */
function transportFailure(error: unknown): HyperdriveFailure {
  const timedOut =
    (error instanceof Error || error instanceof DOMException) && error.name === 'TimeoutError';
  return {
    status: 'unreachable',
    detail: timedOut ? 'cloudflare request timed out' : 'cloudflare request failed',
  };
}

/**
 * Reads and switches the identity-store Hyperdrive configs through the Cloudflare API, with a
 * token that holds Hyperdrive edit rights only (design 5.2). The token and the password stay in
 * this instance; failures keep the status only, because a body can echo the request.
 */
export class HyperdriveClient {
  constructor(
    private readonly options: {
      baseUrl: string;
      accountId: string;
      token: () => Promise<string>;
      /** Override for deterministic tests; production keeps the shared fetch bound. */
      timeoutMs?: number;
    },
    // The arrow keeps the global receiver; workerd refuses `fetch` called as a method.
    private readonly fetcher: typeof fetch = (input, init) => fetch(input, init)
  ) {}

  async read(configId: string): Promise<HyperdriveRead> {
    const answer = await this.#call(configId, { method: 'GET' });
    return answer.status === 'answered' ? await this.#origin(answer.response) : answer;
  }

  /**
   * Points the config at `user` with `password`, keeping its scheme, host, port and database, then
   * reads the config back with a GET and checks the user. It refuses an origin with fields it does
   * not rebuild, which the PATCH would drop. Cloudflare documents that an edit keeps the open pool
   * and opens new connections with the new login; that is unverified here until a real PATCH under
   * load passes (README, "Login rotation", precondition 2).
   */
  async switchLogin(
    configId: string,
    current: HyperdriveOrigin,
    user: string,
    password: string
  ): Promise<HyperdriveSwitch> {
    if (current.otherFields.length > 0) {
      return {
        status: 'refused',
        detail: `config origin holds fields the switch does not rebuild: ${current.otherFields.join(', ')}`,
      };
    }
    // https://developers.cloudflare.com/api/resources/hyperdrive/subresources/configs/methods/edit/
    const patched = await this.#call(configId, {
      method: 'PATCH',
      body: JSON.stringify({
        origin: {
          scheme: current.scheme,
          host: current.host,
          port: current.port,
          database: current.database,
          user,
          password,
        },
      }),
    });
    if (patched.status !== 'answered') return patched;
    await patched.response.body?.cancel().catch(() => undefined);
    const after = await this.read(configId);
    if (after.status !== 'ok') return after;
    if (after.origin.user !== user) {
      return { status: 'refused', detail: 'config did not report the new login after the PATCH' };
    }
    return { status: 'switched' };
  }

  async #origin(response: Response): Promise<HyperdriveRead> {
    let text: string | null;
    try {
      text = await readBoundedText(response.body, 64 * 1024);
    } catch (error) {
      // A read error after a 2xx means the config answer was lost in transit, not refused:
      // the next run retries shortly instead of backing off for an hour.
      return transportFailure(error);
    }
    if (text === null) return { status: 'refused', detail: 'config response did not match' };
    let body: unknown;
    try {
      body = JSON.parse(text) as unknown;
    } catch {
      return { status: 'unreachable', detail: 'config response truncated' };
    }
    const parsed = ConfigResponseSchema.safeParse(body);
    if (!parsed.success) return { status: 'refused', detail: 'config response did not match' };
    return { status: 'ok', origin: parsed.data.result.origin };
  }

  async #call(
    configId: string,
    init: RequestInit
  ): Promise<{ status: 'answered'; response: Response } | HyperdriveFailure> {
    let token: string;
    try {
      token = await this.options.token();
    } catch {
      return { status: 'refused', detail: 'switch token unavailable' };
    }
    const url = `${this.options.baseUrl}/client/v4/accounts/${this.options.accountId}/hyperdrive/configs/${encodeURIComponent(configId)}`;
    let response: Response;
    try {
      response = await fetchWithTimeout(
        this.fetcher,
        url,
        {
          ...init,
          // Never follow a redirect with the bearer token: a 3xx arrives as an answer and is
          // refused below, as the manager client already does.
          redirect: 'manual',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        },
        this.options.timeoutMs ?? FETCH_TIMEOUT_MS
      );
    } catch (error) {
      return transportFailure(error);
    }
    if (response.ok) return { status: 'answered', response };
    await response.body?.cancel().catch(() => undefined);
    const detail = `cloudflare ${init.method} answered ${response.status}`;
    return response.status === 429 || response.status >= 500
      ? { status: 'unreachable', detail }
      : { status: 'refused', detail };
  }
}
