import { createTRPCClient, httpLink } from '@trpc/client';
import type { HTTPLinkOptions } from '@trpc/client';
import type { MobileRouter } from '@kilocode/trpc/mobile';
import { trpcScopeFor } from './account-credential';
import type { AccountCredential } from './account-credential';

/** The client type the panel's Agents surface consumes. */
export type ExtensionTrpcClient = ReturnType<typeof createTRPCClient<MobileRouter>>;

type ExtensionTrpcFetch = NonNullable<
  HTTPLinkOptions<MobileRouter['_def']['_config']['$types']>['fetch']
>;

const trimTrailingSlash = (value: string): string => value.replace(/\/+$/, '');

/**
 * Creates a tRPC client scoped to the MobileRouter type, with one request per procedure so each
 * carries the one UTS access token its scope needs; the credential decides that token.
 *
 * Use this instead of a hand-rolled fetch client for server-proxied
 * tRPC calls. Import `MobileRouter` **only as a type** — the import
 * is erased at build time and server-only code never enters the bundle.
 */
export const createExtensionTrpcClient = ({
  apiBaseUrl,
  credential,
  fetch,
}: {
  readonly apiBaseUrl: string;
  readonly credential: AccountCredential;
  readonly fetch?: ExtensionTrpcFetch;
}): ExtensionTrpcClient => {
  const trpcUrl = `${trimTrailingSlash(apiBaseUrl)}/api/trpc`;

  return createTRPCClient<MobileRouter>({
    links: [
      httpLink({
        headers: async ({ op }) => ({
          Authorization: `Bearer ${await credential.tokenFor(trpcScopeFor(op.path), op.path)}`,
        }),
        ...(fetch === undefined ? {} : { fetch }),
        url: trpcUrl,
      }),
    ],
  });
};
