import { createTRPCClient, httpLink } from '@trpc/client';
import type { MobileRouter } from '@kilocode/trpc/mobile';
import { trpcScopeFor } from './account-credential';
import type { AccountCredential } from './account-credential';

/** The client type the panel's Agents surface consumes. */
export type ExtensionTrpcClient = ReturnType<typeof createTRPCClient<MobileRouter>>;

const trimTrailingSlash = (value: string): string => value.replace(/\/+$/, '');

/*
 * The tRPC client parses every response as JSON before it inspects the HTTP status, so an error
 * response with an empty body or an HTML proxy page would discard the status. Replace only those
 * bodies with a tRPC error envelope so the status stays on `meta.response` for classification.
 */
const normalizeErrorResponse = async (response: Response): Promise<Response> => {
  if (response.ok || response.status < 200 || response.status === 304) {
    return response;
  }

  try {
    await response.clone().json();
    return response;
  } catch {
    return Response.json(
      { error: { code: -32_000, message: `Request failed: ${response.status}` } },
      {
        headers: { 'content-type': 'application/json' },
        status: response.status,
        statusText: response.statusText,
      }
    );
  }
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
}: {
  readonly apiBaseUrl: string;
  readonly credential: AccountCredential;
}): ExtensionTrpcClient => {
  const trpcUrl = `${trimTrailingSlash(apiBaseUrl)}/api/trpc`;

  return createTRPCClient<MobileRouter>({
    links: [
      httpLink({
        fetch: async (input, init) => {
          const requestInit: RequestInit | undefined =
            init === undefined ? undefined : { ...init, signal: init.signal ?? null };
          return normalizeErrorResponse(await fetch(input, requestInit));
        },
        headers: async ({ op }) => ({
          Authorization: `Bearer ${await credential.tokenFor(trpcScopeFor(op.path), op.path)}`,
        }),
        url: trpcUrl,
      }),
    ],
  });
};
