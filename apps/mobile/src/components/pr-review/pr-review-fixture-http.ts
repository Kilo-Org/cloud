import { type MobileRouter } from '@kilocode/trpc/mobile';
import { createTRPCClient, httpLink } from '@trpc/client';

/** A GET responder for the fake tRPC http link transport. */
export type FixtureResponder = (url: string) => Response;

const fixtureUrl = (input: RequestInfo | URL): string =>
  input instanceof Request ? input.url : input.toString();

/**
 * The fake tRPC http link fetch shared by the PR-review fixtures. Reads settle
 * asynchronously and never touch global fetch; a non-GET request rejects
 * before the responder runs, so no fixture write can reach a read handler.
 */
export function createFixtureFetch(
  writeError: string,
  respond: FixtureResponder
): (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> {
  return async (input, init) => {
    await Promise.resolve();
    const url = fixtureUrl(input);
    if (init?.method !== 'GET') {
      throw new Error(writeError);
    }
    return respond(url);
  };
}

/**
 * A fake tRPC client whose http link answers reads through `respond` and
 * refuses writes with `writeError` before the responder runs.
 */
export function createFixtureTrpcClient(options: {
  url: string;
  writeError: string;
  respond: FixtureResponder;
}) {
  return createTRPCClient<MobileRouter>({
    links: [
      httpLink({
        url: options.url,
        fetch: createFixtureFetch(options.writeError, options.respond),
      }),
    ],
  });
}

/** A fixture read answered with the tRPC http link's success envelope. */
export function fixtureResponse(data: unknown): Response {
  // eslint-disable-next-line unicorn/prefer-response-static-json -- React Native's fetch polyfill has no static Response.json.
  return new Response(JSON.stringify({ result: { data } }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

/** A read failure in the shape the tRPC http link raises as its error. */
export function fixtureErrorResponse(args: {
  path: string;
  message: string;
  code: string;
  httpStatus: number;
}): Response {
  const body = JSON.stringify({
    error: {
      message: args.message,
      code: -32603,
      data: { code: args.code, httpStatus: args.httpStatus, path: args.path, stack: '' },
    },
  });
  return new Response(body, {
    status: args.httpStatus,
    headers: { 'content-type': 'application/json' },
  });
}
