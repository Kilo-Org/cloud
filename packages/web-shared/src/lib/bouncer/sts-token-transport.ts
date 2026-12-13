import 'server-only';
import {
  createHttpServiceTokens,
  type HeldServiceToken,
  type HeldServiceTokens,
  type IdentityTokenSource,
  type ServiceTokensExecutionContext,
} from '@kilocode/service-token-client';
import { STS_ISSUERS } from '@kilocode/sts-contracts';
import {
  BouncerStsConfigError,
  type BouncerScope,
  type BouncerTransport,
  type BouncerTransportHooks,
} from '@kilocode/web-shared/lib/bouncer/sts-auth-contract';
import { STS_URL } from '@kilocode/web-shared/lib/config.server';
import { deploymentStsIdentity } from '@kilocode/web-shared/lib/sts-deployment-identity';
import { stsEnvironmentOfRuntime } from '@kilocode/web-shared/lib/sts-deployment';

/**
 * The transport `sts-auth.ts` loads, plus the synchronous held-token read the auth checks first
 * on every call. `getHeld` answers from the token client's held tokens with no timer or I/O,
 * and starts the renewal in the background when a held token is past its renewal point.
 */
export type BouncerTransportWithHeld = BouncerTransport & {
  getHeld(
    target: { audience: 'bouncer'; scope: BouncerScope },
    ctx?: ServiceTokensExecutionContext
  ): HeldServiceToken;
};

/**
 * The token client of the shared Bouncer client, loaded by `sts-auth.ts` at install (and on the
 * next call when that load failed). One client per process: it holds the
 * Bouncer tokens in memory, starts a token's renewal on a read after 80 % of its lifetime, and
 * batches concurrent reads into one attempt (one STS call per scope: the client sends one token per
 * audience per call).
 */

/** Design 3.1: a deployment's first mint is jittered by up to 2 s after its first exchange. */
export const BOUNCER_FIRST_MINT_JITTER_MS = 2_000;
/** A readiness check that found no exchanged token is not repeated for this long. */
export const BOUNCER_NOT_HELD_MEMORY_MS = 250;

type Connection = {
  tokens: HeldServiceTokens;
  exchangeReady: () => Promise<boolean>;
  skipJitter: () => void;
};

/**
 * Builds the transport, or throws `BouncerStsConfigError` unless this is a Vercel production
 * deployment whose `stsUrl` is the production STS issuer. Bouncer runs in production only and
 * accepts only production STS tokens, and only production STS grants them
 * (`services/sts/policy/web.yaml`, `ai-gateway.yaml`): a preview or staging deployment makes no
 * STS call at all (it calls no Bouncer either, `BOUNCER_URL`), and no deployment presents its
 * identity to another environment's STS.
 */
export function createBouncerTransportFor(options: {
  runtime: Readonly<Record<string, string | undefined>>;
  stsUrl: string;
  connect: (stsIssuer: string) => Connection;
}): BouncerTransportWithHeld {
  const environment = stsEnvironmentOfRuntime(options.runtime);
  if (environment === null) {
    throw new BouncerStsConfigError('This deployment environment has no STS environment');
  }
  if (environment !== 'production') {
    throw new BouncerStsConfigError('Bouncer accepts STS tokens from production deployments only');
  }
  if (options.stsUrl !== STS_ISSUERS.production) {
    throw new BouncerStsConfigError('STS_URL is not the production STS issuer');
  }
  const { tokens, exchangeReady, skipJitter } = options.connect(STS_ISSUERS.production);
  return {
    read: async (target, ctx) => await tokens.get(target, ctx),
    getHeld: (target, ctx) => tokens.getHeld(target, ctx),
    exchangeReady,
    skipJitter,
  };
}

/**
 * The token client over `identity`, with the readiness check, the first-mint jitter and the mint
 * counter.
 *
 * - Identity step: every STS call of an attempt (one per scope) shares one step, so a first mint
 *   runs one exchange and one jitter for all scopes. The step starts the readiness check and the
 *   identity side by side, so a scale-out mint pays for one Runtime Cache round trip, not two in a
 *   row.
 * - Readiness: `exchangeHeld` (memory, else the Runtime Cache) runs one check at a time; every
 *   caller during a check shares it, and a check that finds nothing is remembered for
 *   `BOUNCER_NOT_HELD_MEMORY_MS`. While an identity step has not yet seen a held exchanged token
 *   (`firstMintPending`, set before the step's first await), readiness is false, so no call waits
 *   through an exchange or a jitter.
 * - Jitter: when the step finds no held exchanged token, this instance exchanges or polls for the
 *   deployment's first one; the mint then waits a random 0 to `BOUNCER_FIRST_MINT_JITTER_MS`
 *   before it goes to STS, so a deployment's instances spread out. `skipJitter` is a one-shot
 *   request: the next jitter decision skips the jitter (or a running one ends), however long the
 *   exchange before it took, and the request clears with that decision or when the mint settles.
 *   Only an admission call asks for it, so background renewals keep the jitter. A deployment's
 *   first mints are then spread only by the exchange step itself (one instance exchanges, the
 *   others poll the Runtime Cache with backoff for its token).
 * - Counter: every STS answer reaches `hooks.mint`: `true` only for an answer that issued a token,
 *   `false` for a denial, any other answer, or a request that failed.
 */
export function connectBouncerSts(options: {
  stsIssuer: string;
  hooks: BouncerTransportHooks;
  identity: IdentityTokenSource;
  exchangeHeld: () => Promise<boolean>;
  fetch?: typeof fetch;
  random?: () => number;
  now?: () => number;
}): Connection {
  const now = options.now ?? Date.now;
  const random = options.random ?? Math.random;
  const fetchFn = options.fetch ?? fetch;
  let checking: Promise<boolean> | null = null;
  let notHeldUntil = 0;
  let firstMintPending = false;
  let step: Promise<string> | null = null;
  /** One-shot: the next jitter decision skips the jitter; cleared by it or when the mint settles. */
  let jitterSkipRequested = false;
  let endJitter: (() => void) | null = null;

  function held(): Promise<boolean> {
    checking ??= options
      .exchangeHeld()
      .catch(() => false)
      .then(found => {
        checking = null;
        if (!found) notHeldUntil = now() + BOUNCER_NOT_HELD_MEMORY_MS;
        return found;
      });
    return checking;
  }

  async function exchangeReady(): Promise<boolean> {
    if (firstMintPending || now() < notHeldUntil) return false;
    const found = await held();
    return found && !firstMintPending;
  }

  function skipJitter(): void {
    jitterSkipRequested = true;
    endJitter?.();
  }

  async function identityStep(): Promise<string> {
    firstMintPending = true;
    try {
      const identity = Promise.resolve(options.identity());
      // Rejections surface through the `await identity` below; this keeps an early one handled.
      void identity.catch(() => undefined);
      if (await held()) {
        firstMintPending = false;
        return await identity;
      }
      const token = await identity;
      if (jitterSkipRequested) {
        jitterSkipRequested = false;
      } else {
        const jitter = Promise.withResolvers<void>();
        endJitter = jitter.resolve;
        const timer = setTimeout(
          jitter.resolve,
          Math.floor(random() * BOUNCER_FIRST_MINT_JITTER_MS)
        );
        await jitter.promise;
        clearTimeout(timer);
        endJitter = null;
      }
      return token;
    } finally {
      firstMintPending = false;
      // A request that arrived after this step's decision (its jitter ended above) is spent here.
      jitterSkipRequested = false;
    }
  }

  const getIdentityToken: IdentityTokenSource = Object.assign(
    async () => {
      step ??= identityStep().finally(() => {
        step = null;
      });
      return await step;
    },
    { invalidate: options.identity.invalidate }
  );

  return {
    tokens: createHttpServiceTokens({
      stsUrl: options.stsIssuer,
      getIdentityToken,
      fetch: fetchFn,
      // Every token is for audience `bouncer`, one per STS call, so a batch window only delays a
      // cold mint; reads of one synchronous run still share the attempt and its identity step.
      batchWindowMs: 0,
      // The HTTP client already parsed the answer: counting a mint must not clone and re-parse
      // the body. A skip asked for while this mint was already past its identity step ends with
      // the answer, as it did when the counting fetch settled.
      onMintResult: outcome => {
        jitterSkipRequested = false;
        options.hooks.mint(outcome.issued);
      },
    }),
    exchangeReady,
    skipJitter,
  };
}

/**
 * The shipped transport: the mint presents the deployment's shared STS identity — the same source
 * the secret read and the other STS service tokens use (`deploymentStsIdentity`), so Bouncer
 * shares its exchanged token in memory and in the `sts-exchange` Runtime Cache instead of
 * allocating a second identity and a second readiness source. Readiness is that source's
 * read-only probe: a token in its memory answers at once, one in the cache costs one read
 * (then memory), and a miss never exchanges, claims, writes or joins the pending acquisition.
 *
 * The token client itself stays Bouncer's own: its first-mint jitter and one-shot skip, its
 * zero batch window and its breaker mint counter are Bouncer-only behavior. Routing Bouncer
 * scopes through the other senders' client would jitter their first mints, spend a Bouncer
 * admission call's jitter skip on their mints, and count their answers toward the Bouncer
 * breaker. What must be shared — the exchanged identity — is shared.
 */
export function createBouncerTransport(hooks: BouncerTransportHooks): BouncerTransportWithHeld {
  return createBouncerTransportFor({
    runtime: process.env,
    stsUrl: STS_URL,
    connect: stsIssuer => {
      const identity = deploymentStsIdentity(stsIssuer);
      return connectBouncerSts({
        stsIssuer,
        hooks,
        identity,
        exchangeHeld: async () =>
          identity.isExchangedTokenHeld === undefined
            ? false
            : await identity.isExchangedTokenHeld(),
      });
    },
  });
}
