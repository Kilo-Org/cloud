import type {
  SecretCrudChallengeLookupRequest,
  SecretCrudChallengeLookupResult,
} from '@kilocode/sts-contracts';
import type { UtsConfig } from '../env';
import type { SignInMethods } from './flows';
import type { SignInAccess } from './store';

/** What the sign-in pages and their JSON calls need. */
export type SignInDeps = {
  config: UtsConfig;
  signIn: SignInAccess;
  /** The provider, SSO and email sign-in the sign-in page offers beside the passkey. */
  methods: SignInMethods;
  /**
   * The canonical secret-CRUD change behind one approval-challenge nonce, read from STS
   * over the `STS` broker binding; null when STS has no live challenge for it.
   */
  secretCrudChallenge?: (
    request: SecretCrudChallengeLookupRequest,
    options?: { includeContext?: boolean }
  ) => Promise<SecretCrudChallengeLookupResult>;
  /**
   * Runs `work` in the request's identity-store reuse scope so consecutive statements share one
   * pg.Client. Absent for standalone callers, which keep dedicated connections.
   */
  withStoreScope?: <Result>(work: () => Promise<Result>) => Promise<Result>;
  /** Ends the request's held identity-store connection before an external HTTP read. */
  releaseStore?: () => void;
};
