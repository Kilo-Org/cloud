import { type MobileRouter } from '@kilocode/trpc/mobile';
import { MutationCache, QueryClient } from '@tanstack/react-query';
import { createTRPCClient, httpLink } from '@trpc/client';

export type InvoicesFixtureState = 'listed' | 'empty' | 'error';

const FIXTURE_STATES: readonly InvoicesFixtureState[] = ['listed', 'empty', 'error'];

/** The fixture state a `?state=` value names; anything else opens `listed`. */
export function parseInvoicesFixtureState(value: string | undefined): InvoicesFixtureState {
  return FIXTURE_STATES.find(state => state === value) ?? 'listed';
}

export function invoicesFixtureResponse(data: unknown): Response {
  // eslint-disable-next-line unicorn/prefer-response-static-json -- React Native's fetch polyfill has no static Response.json.
  return new Response(JSON.stringify({ result: { data } }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

export function createReadOnlyInvoicesFixtureQueryClient(writeError: string): QueryClient {
  return new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    mutationCache: new MutationCache({
      onMutate: () => {
        throw new Error(writeError);
      },
    }),
  });
}

export function createReadOnlyInvoicesFixtureClient(options: {
  url: string;
  writeError: string;
  read: (url: string) => Response;
}) {
  return createTRPCClient<MobileRouter>({
    links: [
      httpLink({
        url: options.url,
        fetch: async (input, init) => {
          await Promise.resolve();
          const url = input instanceof Request ? input.url : input.toString();
          if (init?.method !== 'GET') {
            throw new Error(options.writeError);
          }
          return options.read(url);
        },
      }),
    ],
  });
}
