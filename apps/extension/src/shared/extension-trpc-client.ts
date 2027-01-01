import { createTRPCClient, httpLink } from '@trpc/client';
import type { MobileRouter } from '@kilocode/trpc/mobile';
import { trpcScopeFor } from './account-credential';
import type { AccountCredential } from './account-credential';
import type { FetchLike } from './kilo-api-url';

/** The client type the panel's Agents surface consumes. */
export type ExtensionTrpcClient = ReturnType<typeof createTRPCClient<MobileRouter>>;

const trimTrailingSlash = (value: string): string => value.replace(/\/+$/, '');

/* The tRPC FetchEsque passes `signal: undefined` where DOM RequestInit allows only null. */
type TrpcFetchInit = Omit<RequestInit, 'signal'> & {
  readonly signal?: AbortSignal | null | undefined;
};

const toFetchUrl = (input: RequestInfo | URL): string => {
  if (input instanceof URL) {
    return input.href;
  }
  return input instanceof Request ? input.url : input;
};

const toFetchInit = (init: TrpcFetchInit | undefined): RequestInit | undefined => {
  if (init === undefined) {
    return undefined;
  }
  const { signal, ...rest } = init;
  return signal === undefined ? rest : { ...rest, signal };
};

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
  readonly fetch?: FetchLike;
}): ExtensionTrpcClient => {
  const trpcUrl = `${trimTrailingSlash(apiBaseUrl)}/api/trpc`;

  return createTRPCClient<MobileRouter>({
    links: [
      httpLink({
        ...(fetch === undefined
          ? {}
          : {
              fetch: (input: RequestInfo | URL, init?: TrpcFetchInit) =>
                Promise.resolve(fetch(toFetchUrl(input), toFetchInit(init))),
            }),
        headers: async ({ op }) => ({
          Accept: 'application/json',
          Authorization: `Bearer ${await credential.tokenFor(trpcScopeFor(op.path), op.path)}`,
        }),
        url: trpcUrl,
      }),
    ],
  });
};
