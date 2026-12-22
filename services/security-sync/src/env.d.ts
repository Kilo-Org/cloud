import type { BundleBinding } from '@kilocode/secrets-client';
import type { WebInternalAuthEnv } from '@kilocode/worker-utils/web-internal-credential';
import type { GitTokenReadService } from '@kilocode/worker-utils/github-authorization';
import type { SecurityDismissMessage, SecuritySyncQueueMessage } from './index';

declare global {
  /** Every method takes the `git-token-service:rpc.tokens.read` STS token as its trailing `auth`. */
  type GitTokenService = Pick<GitTokenReadService, 'getToken'>;

  /** The dismissal path also mints tokens restricted to one repository ID. */
  type DismissTokenService = Pick<GitTokenReadService, 'getToken' | 'getRepositoryToken'>;

  /**
   * The Worker environment derives every deployment binding from Wrangler's generated
   * `SecuritySyncBindings` table, then refines the queue, RPC, and STS bindings to the payload
   * shapes this Worker actually calls. Feature env slices pick their config-backed keys from this
   * type, so deleting a configured var or binding fails typechecking instead of leaving an
   * untyped runtime read.
   */
  type CloudflareEnv = Omit<
    SecuritySyncBindings,
    'INTERNAL_API_SECRET' | 'STS' | 'SYNC_QUEUE' | 'DISMISS_QUEUE' | 'GIT_TOKEN_SERVICE'
  > & {
    INTERNAL_API_SECRET?: SecretBinding;
    /**
     * Production and the isolated local renderer bind STS; raw `env.dev` does not. The binding
     * serves runtime bundle reads and the optional Web service-token mints.
     */
    STS?: BundleBinding & NonNullable<WebInternalAuthEnv['STS']>;
    SYNC_QUEUE: Queue<SecuritySyncQueueMessage>;
    DISMISS_QUEUE: Queue<SecurityDismissMessage>;
    GIT_TOKEN_SERVICE: DismissTokenService;
    /** Local-only selector; not declared in `wrangler.jsonc`. */
    SECRETS_SOURCE?: string;
    /** Worker secret for `SecretsBroker` caller proofs; not declared in `wrangler.jsonc`. */
    STS_BROKER_CALLER_HMAC_KEY?: string;
  };
}
