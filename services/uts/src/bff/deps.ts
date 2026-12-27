import { KILO_WEB_CLIENT_ID } from '@kilocode/uts-contracts';
import type { WaitUntil } from '../db/client';
import type { Env, UtsConfig } from '../env';
import type { SealKey } from '../oauth/pushed-request';
import type { FeedPublish } from '../revocation/publish';
import type { MintClient, ScopeRegistry } from '../scopes/policy';
import type { EmailHashKey } from '../signin/providers/config';
import type { AuthorityPorts } from '../sso-authority/ports';
import type { SignerAccess } from '../token/mint';
import { type WebClientKeys, webClientKeys } from './client-auth';
import { browserSessionWindows, type HandleWindows } from './limits';
import { type WebSessionAccess, webSessionAccess } from './store';

/** `kilo-web` as the scope registry's `allowedClients` names it. */
export const WEB_MINT_CLIENT: MintClient = {
  kind: 'confidential_web',
  clientId: KILO_WEB_CLIENT_ID,
};

/** What the `kilo-web` token grants and the browser-session API need. */
export type WebClientDeps = {
  config: UtsConfig;
  /** The public keys of `KILO_WEB_CLIENT_JWKS` (`webClientKeys`). */
  keys: () => Promise<WebClientKeys>;
  sessions: WebSessionAccess;
  sign: SignerAccess;
  scopes: ScopeRegistry;
  publish: FeedPublish;
  /** Per-isolate call windows of each session handle (src/bff/limits.ts). */
  windows: HandleWindows;
  /** Milliseconds since the epoch. */
  now: () => number;
  /**
   * The server seal key (`SIGNIN_EMAIL_HASH_KEY`) that seals a `method-add` link-start handoff,
   * read only by that call; undefined where the key is not configured, so method-add is not served.
   */
  sealKey?: () => Promise<SealKey | undefined>;
};

/**
 * Builds the `kilo-web` deps the browser-session API needs. The per-isolate handle windows and
 * clock are shared; the caller supplies the authority ports (lazy on the BFF path) and its own
 * lazy seal-key read, so each entrypoint keeps its fast path.
 */
export function createWebClientDeps(input: {
  env: Pick<Env, 'KILO_WEB_CLIENT_JWKS'>;
  config: UtsConfig;
  connectionString: string;
  ctx: WaitUntil;
  ports: AuthorityPorts;
  sign: SignerAccess;
  scopes: ScopeRegistry;
  publish: FeedPublish;
  sealKey: () => Promise<SealKey | undefined>;
}): WebClientDeps {
  return {
    config: input.config,
    keys: () => webClientKeys(input.env),
    sessions: webSessionAccess(input.connectionString, input.ctx, input.ports, {
      personalDomainSsoMode: input.config.personalDomainSsoMode,
    }),
    sign: input.sign,
    scopes: input.scopes,
    publish: input.publish,
    sealKey: input.sealKey,
    windows: browserSessionWindows,
    now: Date.now,
  };
}

/**
 * Maps the email-hash-key setting and its parsed key to the server seal key. A supplied key wins
 * even when the setting is off (test overrides set `methods.emailHashKey` directly); without a
 * key only an unavailable secret bundle yields `unavailable`.
 */
export function sealKeyFromStatus(
  status: EmailHashKey['status'],
  key: Uint8Array | undefined
): SealKey | undefined {
  if (key !== undefined) return { status: 'on', key };
  return status === 'unavailable' ? { status: 'unavailable' } : undefined;
}
