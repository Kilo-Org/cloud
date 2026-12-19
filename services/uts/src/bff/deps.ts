import { KILO_WEB_CLIENT_ID } from '@kilocode/uts-contracts';
import type { UtsConfig } from '../env';
import type { SealKey } from '../oauth/pushed-request';
import type { FeedPublish } from '../revocation/publish';
import type { MintClient, ScopeRegistry } from '../scopes/policy';
import type { SignerAccess } from '../token/mint';
import type { WebClientKeys } from './client-auth';
import type { HandleWindows } from './limits';
import type { WebSessionAccess } from './store';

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
