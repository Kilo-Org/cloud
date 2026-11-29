import { TRPCError, getErrorShape, transformTRPCResponse, type ProcedureType } from '@trpc/server';
import { fetchRequestHandler } from '@trpc/server/adapters/fetch';
import { createTRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { sessionCheckResponseHeaders } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { rootRouter } from '@/routers/root-router';
import {
  kiloApiUtsProcedurePolicy,
  kiloApiUtsResponseMeta,
} from '@/lib/trpc/kilo-api-uts-procedures';

export const maxDuration = 800;

/** The context creation that refused one request, and how the adapter answered it. */
type ContextFailure = {
  error: TRPCError;
  accept: string | null;
  type: ProcedureType | 'unknown';
};

/**
 * `httpBatchStreamLink` asks for `application/jsonl` and, on a non-2xx answer, reads
 * `res.json()`. tRPC 11.19 answers a JSONL request whose context creation refused with a
 * stream of per-call errors even though no procedure ran, so the stock client cannot read the
 * refusal. A UTS gate refusal is a request-level answer: its status and headers are already
 * set, and one standard error body is what the adapter sends for the same context failure on a
 * non-streaming request. Send that body through the router's own formatter and transformer, and
 * release the stream it replaces. A successful JSONL answer keeps the adapter's stream.
 */
async function replaceJsonlContextRefusal(
  failure: ContextFailure | undefined,
  response: Response
): Promise<Response | null> {
  if (failure === undefined || failure.accept !== 'application/jsonl') return null;
  if (response.ok) return null;
  if (kiloApiUtsResponseMeta(failure.error) === null) return null;
  const config = rootRouter._def._config;
  const shape = getErrorShape({
    config,
    error: failure.error,
    type: failure.type,
    path: undefined,
    input: undefined,
    ctx: undefined,
  });
  const body = JSON.stringify(transformTRPCResponse(config, { error: shape }));
  const headers = new Headers(response.headers);
  headers.delete('transfer-encoding');
  headers.delete('content-length');
  const replacement = new Response(body, { status: response.status, headers });
  await response.body?.cancel();
  return replacement;
}

const handler = async (req: Request): Promise<Response> => {
  const contextFailures: ContextFailure[] = [];
  const response = await fetchRequestHandler({
    endpoint: '/api/trpc',
    req,
    router: rootRouter,
    createContext: async opts => {
      try {
        return await createTRPCContext({ ...opts, uts: kiloApiUtsProcedurePolicy(opts.info) });
      } catch (error) {
        if (error instanceof TRPCError) {
          contextFailures.push({ error, accept: opts.info.accept, type: opts.info.type });
        }
        throw error;
      }
    },
    // Keep the browser session's Retry-After as well as selected bearer refusals.
    responseMeta: ({ errors }) =>
      kiloApiUtsResponseMeta(contextFailures.at(-1)?.error ?? null) ?? {
        headers: sessionCheckResponseHeaders(errors),
      },
    allowMethodOverride: true,
    // A batched call answers 207 when one procedure fails, and folds the failure
    // into the response body. Without this the server log shows only the 207, so
    // nobody can tell which of a dozen batched procedures raised, or why.
    // Development only: production reporting is unchanged.
    onError:
      process.env.NODE_ENV === 'development'
        ? ({ path, type, error }) => {
            console.error(`[trpc] ${type} ${path ?? '<no path>'} failed: ${error.code}`);
          }
        : undefined,
  });
  return (await replaceJsonlContextRefusal(contextFailures.at(-1), response)) ?? response;
};

export { handler as GET, handler as POST };
