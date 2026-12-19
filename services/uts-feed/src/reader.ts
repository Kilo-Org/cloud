import type {
  FeedReaderBinding,
  FeedReaderBootstrap,
  FeedReaderHead,
  FeedReaderJwks,
  FeedReaderList,
  FeedReaderLists,
} from '@kilocode/uts-contracts';
import {
  FEED_SHARD_COUNT,
  FeedListHashSchema,
  UTS_FEED_READ_SCOPE,
  UTS_FEED_WIDGET_SCOPE,
  WidgetGrantRevocationsSchema,
  WidgetGrantStatusOptionsSchema,
  WidgetGrantStatusSidsSchema,
} from '@kilocode/uts-contracts';
import { WorkerEntrypoint } from 'cloudflare:workers';
import { z } from 'zod';
import { serveBootstrap } from './bootstrap';
import { readConfig, type Env } from './env';
import { verifyFeedToken } from './https-auth';
import { KEY_SET_READ_GUARD_MS, serveKeySet } from './jwks';
import {
  FEED_RETRY_AFTER_SECONDS,
  inlineHeldListBytes,
  serveHead,
  serveList,
  serveLists,
} from './revocation';
import { callWithFeedRpcProof, timedRpcCall } from './rpc';

/**
 * A widget-grant status read gives up after this long: twice a feed object's answer window
 * (`FEED_OBJECT_TIMEOUT_MS` in `./revocation`), since the read runs one primary-store lookup,
 * never a second object. A result that lands later is only disposed.
 */
export const WIDGET_READ_GUARD_MS = 2_000;

/**
 * The key set this isolate holds (reading the mint Worker's `SignerKeys` as the key-set route
 * does) with its two ages, for `FeedReader.jwks()`. No feed object or list is read. With no
 * signer key held the answer is `unavailable`, never a set that verifies no token. A deploy error
 * also answers `unavailable` here; the HTTPS key-set route reports it as 500. The incomplete
 * signers are named only when the caller asks for them, so a verifier of an earlier release that
 * parses the answer strictly keeps accepting it.
 */
export async function readerJwks(
  env: Env,
  ctx: ExecutionContext,
  withIncompleteSigners = false
): Promise<FeedReaderJwks> {
  const read = await serveKeySet(env.UTS_MINT, readConfig(env), ctx);
  if (read.status !== 'ok') {
    return { status: 'unavailable', retryAfterSeconds: KEY_SET_READ_GUARD_MS / 1000 };
  }
  return {
    status: 'ok',
    jwks: read.jwks,
    keyAges: {
      newest: Math.floor(read.ageMs / 1000),
      oldest: Math.floor(read.oldestAgeMs / 1000),
    },
    ...(withIncompleteSigners && read.incompleteSigners.length > 0
      ? { incompleteSigners: read.incompleteSigners }
      : {}),
  };
}

// Repository checks tie this prop to the deployed name; it is not a platform attestation.
const CallerPropsSchema = z.strictObject({ caller: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/) });
const PRODUCTION_READERS: Record<string, true> = {
  'auto-routing': true,
  'cloud-agent-next': true,
  'event-service': true,
  'git-token-service': true,
  'kilo-chat': true,
  'latency-ingest': true,
  'kilo-mcp': true,
  notifications: true,
  'session-ingest': true,
  'session-sync': true,
  'user-data-export': true,
};

// Verifier-only callers are limited to `VERIFIER_ONLY_METHODS` (`jwks`, `head`, `list`, `lists`,
// `bootstrap`) and never reach `widgetRevocations`: `kilo-ai-attribution` and `sts` in every
// environment, `sts-local` outside production, `internal-read-proxy` in production only, and
// `internal-read-proxy-local` in development only. They are restricted before non-production
// fallback admission.
const VERIFIER_ONLY_METHODS: Record<string, true> = {
  jwks: true,
  head: true,
  list: true,
  lists: true,
  bootstrap: true,
};
const VERIFIER_ONLY_CALLERS: Record<string, true> = {
  'kilo-ai-attribution': true,
  sts: true,
  'sts-local': true,
  'internal-read-proxy': true,
  'internal-read-proxy-local': true,
};
const PRODUCTION_VERIFIER_ONLY_CALLERS: Record<string, true> = {
  'kilo-ai-attribution': true,
  sts: true,
};

// Only the notifications Worker asks for widget-grant revocation status, and every batch reads the
// primary identity store, so no other production reader may ask.
const WIDGET_REVOCATION_CALLERS: Record<string, true> = { notifications: true };

const UNAVAILABLE = { status: 'unavailable', retryAfterSeconds: FEED_RETRY_AFTER_SECONDS } as const;

/**
 * The mint Worker's `WidgetGrantReads.status` answer during an ordinary outage: a plain
 * `unavailable` with no `retryAfterSeconds`, which `WidgetGrantRevocationsSchema` refuses. The
 * feed Worker normalizes it to `UNAVAILABLE` below instead of logging it as an invalid answer.
 */
const MintWidgetGrantRevocationsSchema = z.union([
  WidgetGrantRevocationsSchema,
  z.strictObject({ status: z.literal('unavailable') }),
]);

/**
 * Whether a `jwks()` or `bootstrap()` call asked for the incomplete signers. The request crosses
 * a deploy boundary, so a missing, malformed or other value keeps them out: an answer without
 * them is what every earlier reader release parses.
 */
const IncompleteSignersOptionsSchema = z.object({ incompleteSigners: z.boolean().optional() });

function askedForIncompleteSigners(options: unknown): boolean {
  return IncompleteSignersOptionsSchema.safeParse(options).data?.incompleteSigners === true;
}

/**
 * The held list hash a `head` call asked with, when it is a well-formed list hash. The request
 * crosses a deploy boundary, so a missing or malformed value answers head-only: an answer
 * without the inline list is what every earlier reader release parses.
 */
const HeldListHashOptionsSchema = z.object({ heldListHash: FeedListHashSchema.optional() });

/** The batched list read's input: one to `FEED_SHARD_COUNT` hash strings; each is checked per entry. */
const ListHashesInputSchema = z.array(z.string()).min(1).max(FEED_SHARD_COUNT);

function askedHeldListHash(options: unknown): string | undefined {
  return HeldListHashOptionsSchema.safeParse(options).data?.heldListHash;
}

const AuthTokenSchema = z.string().min(1).max(8192);

type ReaderGate = { status: 'admitted' } | { status: 'refused' } | { status: 'unavailable' };

/**
 * The named entrypoint Worker verifiers bind for the revocation feed and the bootstrap
 * (`UTS_FEED_READER_ENTRYPOINT`), the transport of `feedReaderSources` in
 * `@kilocode/uts-contracts`. Every caller must name itself; production restricts that name to
 * the receiver lists above. Any failure to read answers `unavailable` with the 5-second wait, as
 * the HTTPS routes answer 503 (design 7: a missing feed blocks only requests that need it).
 */
export class FeedReader extends WorkerEntrypoint<Env> implements FeedReaderBinding {
  /** The admitted caller's workload name, charged with per-caller fill occupancy. */
  #caller(): string {
    const props = CallerPropsSchema.safeParse(this.ctx.props);
    return props.success ? props.data.caller : 'unknown';
  }

  #admitted(method: string): boolean {
    const props = CallerPropsSchema.safeParse(this.ctx.props);
    if (!props.success) {
      console.warn(JSON.stringify({ event: 'uts_feed.reader.refused', method }));
      return false;
    }
    const { caller } = props.data;
    if (Object.hasOwn(VERIFIER_ONLY_CALLERS, caller)) {
      const envMatch =
        caller === 'internal-read-proxy'
          ? this.env.UTS_ENVIRONMENT === 'production'
          : caller === 'internal-read-proxy-local'
            ? this.env.UTS_ENVIRONMENT === 'development'
            : this.env.UTS_ENVIRONMENT !== 'production' ||
              Object.hasOwn(PRODUCTION_VERIFIER_ONLY_CALLERS, caller);
      const allowed = envMatch && Object.hasOwn(VERIFIER_ONLY_METHODS, method);
      if (allowed) return true;
      console.warn(JSON.stringify({ event: 'uts_feed.reader.refused', method, caller }));
      return false;
    }
    if (
      this.env.UTS_ENVIRONMENT !== 'production' ||
      (Object.hasOwn(PRODUCTION_READERS, caller) &&
        (method !== 'widgetRevocations' || Object.hasOwn(WIDGET_REVOCATION_CALLERS, caller)))
    ) {
      return true;
    }
    console.warn(JSON.stringify({ event: 'uts_feed.reader.refused', method, caller }));
    return false;
  }

  /**
   * The `ctx.props.caller` admission always runs, and every call must present `auth`: an STS
   * token for `requiredScope` whose workload is byte-identical to `ctx.props.caller`, so a
   * token can never widen or impersonate the binding's caller. A tokenless call is refused in
   * production; outside production (development, local dev) it keeps the props admission alone,
   * as non-production workers mint no feed token.
   */
  async #gate(method: string, requiredScope: string, auth: unknown): Promise<ReaderGate> {
    if (!this.#admitted(method)) return { status: 'refused' };
    const caller = this.#caller();
    // Structured auth refusals: method, caller and reason only — never the token.
    const authRefused = (
      reason: 'missing_token' | 'malformed_auth' | 'workload_mismatch' | 'token_refused'
    ) => {
      console.warn(
        JSON.stringify({ event: 'uts_feed.reader.auth_refused', method, caller, reason })
      );
      return { status: 'refused' } as const;
    };
    if (auth === undefined) {
      return this.env.UTS_ENVIRONMENT === 'production'
        ? authRefused('missing_token')
        : { status: 'admitted' };
    }
    const parsed = AuthTokenSchema.safeParse(auth);
    if (!parsed.success) return authRefused('malformed_auth');
    const verified = await verifyFeedToken(
      parsed.data,
      readConfig(this.env),
      this.ctx,
      requiredScope
    );
    if (!verified.ok) {
      // A 503-class verifier failure stays the retryable `unavailable` answer, not a refusal.
      return verified.kind === 'unavailable'
        ? { status: 'unavailable' }
        : authRefused('token_refused');
    }
    return verified.workload === caller ? { status: 'admitted' } : authRefused('workload_mismatch');
  }

  async jwks(options?: unknown, auth?: unknown): Promise<FeedReaderJwks> {
    const gate = await this.#gate('jwks', UTS_FEED_READ_SCOPE, auth);
    if (gate.status === 'refused') return { status: 'refused' };
    if (gate.status === 'unavailable') return UNAVAILABLE;
    return await readerJwks(this.env, this.ctx, askedForIncompleteSigners(options));
  }

  async head(options?: unknown, auth?: unknown): Promise<FeedReaderHead> {
    const gate = await this.#gate('head', UTS_FEED_READ_SCOPE, auth);
    if (gate.status === 'refused') return { status: 'refused' };
    if (gate.status === 'unavailable') return UNAVAILABLE;
    const config = readConfig(this.env);
    const read = await serveHead(this.env.UTS_FEED_READS, config, this.ctx, undefined, {
      owner: this.#caller(),
    });
    if (read.status !== 'ok') return UNAVAILABLE;
    // The changed list rides beside the head only for a caller that named the list it
    // holds and only from bytes this isolate already holds verified: no list read happens
    // here, so a caller that asked for nothing, or against an earlier verifier that never
    // asks, receives the exact head-only answer it always has.
    const list = inlineHeldListBytes(config, read, askedHeldListHash(options));
    return list === undefined
      ? { status: 'ok', head: read.head }
      : { status: 'ok', head: read.head, list };
  }

  async list(listHash: unknown, auth?: unknown): Promise<FeedReaderList> {
    const gate = await this.#gate('list', UTS_FEED_READ_SCOPE, auth);
    if (gate.status === 'refused') return { status: 'refused' };
    if (gate.status === 'unavailable') return UNAVAILABLE;
    const read = await serveList(
      this.env.UTS_FEED_READS,
      readConfig(this.env),
      listHash,
      this.ctx,
      undefined,
      this.#caller()
    );
    if (read.status === 'ok') return { status: 'ok', list: read.bytes };
    return read.status === 'not_found' ? { status: 'not_found' } : UNAVAILABLE;
  }

  async lists(listHashes: unknown, auth?: unknown): Promise<FeedReaderLists> {
    const gate = await this.#gate('lists', UTS_FEED_READ_SCOPE, auth);
    if (gate.status === 'refused') return { status: 'refused' };
    if (gate.status === 'unavailable') return UNAVAILABLE;
    const parsed = ListHashesInputSchema.safeParse(listHashes);
    if (!parsed.success) return { status: 'refused' };
    const read = await serveLists(
      this.env.UTS_FEED_READS,
      readConfig(this.env),
      parsed.data,
      this.ctx,
      undefined,
      this.#caller()
    );
    if (read.status === 'too_large') return { status: 'too_large' };
    if (read.status !== 'ok') return UNAVAILABLE;
    return {
      status: 'ok',
      lists: read.lists.map(entry =>
        entry.status === 'ok'
          ? { status: 'ok' as const, list: entry.bytes }
          : { status: 'not_found' as const }
      ),
    };
  }

  async widgetRevocations(sids: unknown, options?: unknown, auth?: unknown): Promise<unknown> {
    const gate = await this.#gate('widgetRevocations', UTS_FEED_WIDGET_SCOPE, auth);
    if (gate.status === 'refused') return { status: 'refused' };
    if (gate.status === 'unavailable') return UNAVAILABLE;
    const parsed = WidgetGrantStatusSidsSchema.safeParse(sids);
    if (!parsed.success) return { status: 'refused' };
    const binding = this.env.UTS_WIDGET_GRANTS;
    if (binding === undefined) return UNAVAILABLE;
    const withHeld = WidgetGrantStatusOptionsSchema.safeParse(options).data?.held === true;
    const config = readConfig(this.env);
    const timed = await timedRpcCall(
      () =>
        callWithFeedRpcProof(
          config,
          { entrypoint: 'WidgetGrantReads', method: 'status' },
          (...auth) => binding.status(parsed.data, withHeld ? { held: true } : undefined, ...auth)
        ),
      MintWidgetGrantRevocationsSchema,
      WIDGET_READ_GUARD_MS,
      'uts_feed.widget_revocations'
    );
    if (timed.status !== 'ok') return UNAVAILABLE;
    // The mint's plain `unavailable` (no `retryAfterSeconds`) normalizes to `UNAVAILABLE`; an
    // `unavailable` carrying `retryAfterSeconds`, like every other validated answer, passes through.
    return timed.data.status === 'unavailable' && !('retryAfterSeconds' in timed.data)
      ? UNAVAILABLE
      : timed.data;
  }

  async bootstrap(options?: unknown, auth?: unknown): Promise<FeedReaderBootstrap> {
    const gate = await this.#gate('bootstrap', UTS_FEED_READ_SCOPE, auth);
    if (gate.status === 'refused') return { status: 'refused' };
    if (gate.status === 'unavailable') return UNAVAILABLE;
    const withIncompleteSigners = askedForIncompleteSigners(options);
    const read = await serveBootstrap(
      this.env,
      readConfig(this.env),
      this.ctx,
      undefined,
      this.#caller()
    );
    return read.status === 'ok'
      ? {
          status: 'ok',
          jwks: read.jwks,
          keyAges: read.keyAges,
          head: read.head,
          list: read.list,
          ...(withIncompleteSigners && read.incompleteSigners.length > 0
            ? { incompleteSigners: read.incompleteSigners }
            : {}),
        }
      : UNAVAILABLE;
  }
}
