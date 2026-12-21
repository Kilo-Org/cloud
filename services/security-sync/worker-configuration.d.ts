/* eslint-disable */
// Wrangler-generated binding table for `wrangler.jsonc`. Config-backed string vars are widened to
// `string` so local and test values stay assignable.
interface SecuritySyncBindings {
  INTERNAL_API_SECRET?: SecretsStoreSecret;
  STS?: Service /* entrypoint SecretsBroker from sts */;
  SYNC_QUEUE: Queue<unknown>;
  DISMISS_QUEUE: Queue<unknown>;
  HYPERDRIVE: Hyperdrive;
  GIT_TOKEN_SERVICE: Service /* entrypoint GitTokenRPCEntrypoint from git-token-service */;
  ENVIRONMENT: string;
  GITHUB_EGRESS_ORIGIN?: string;
  GITHUB_EGRESS_ORG_IDS?: string;
  STS_ENVIRONMENT?: string;
  STS_RESOURCE_ORIGIN?: string;
  BACKEND_API_URL: string;
}

declare namespace Cloudflare {
  interface GlobalProps {
    mainModule: typeof import('./src/index');
  }
  interface Env extends SecuritySyncBindings {}
}
