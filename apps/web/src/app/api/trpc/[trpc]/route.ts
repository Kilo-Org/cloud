import { TRPCError, getErrorShape, transformTRPCResponse, type ProcedureType } from '@trpc/server';
import { fetchRequestHandler } from '@trpc/server/adapters/fetch';
import { UtsBrowserSessionRefusal, createTRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { KILO_API_UTS_REFUSAL_HEADERS } from '@kilocode/web-shared/lib/trpc/transport';
import {
  SessionCheckUnavailableError,
  sessionCheckResponseHeaders,
} from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { sessionIngestResponseHeaders } from '@/lib/session-ingest-client';
import { rootRouter } from '@/routers/root-router';
import {
  kiloApiUtsRequestPolicy,
  kiloApiUtsResponseMeta,
} from '@/lib/trpc/kilo-api-uts-procedures';
import { orgPendingInteractionsUtsPolicy } from '@/lib/trpc/org-pending-interactions-policy';

export const maxDuration = 800;

/**
 * Procedures whose answers no shared cache may keep: `factory.uiAccess`, and
 * `autoRoutingAnalytics.getDailySavings` and `getSavingsBreakdown`, whose baseline model name
 * depends on the caller's staff admission. A batch that contains one of them is marked as a whole.
 */
const PRIVATE_NO_STORE_PATHS: ReadonlySet<string> = new Set([
  'factory.uiAccess',
  'autoRoutingAnalytics.getDailySavings',
  'autoRoutingAnalytics.getSavingsBreakdown',
]);

/** The context creation that refused one request, and how the adapter answered it. */
type ContextFailure = {
  error: TRPCError;
  accept: string | null;
  type: ProcedureType | 'unknown';
};

/**
 * The status and headers a context refusal sets on the whole request, or null when the adapter's
 * own answer stands. The JSONL adapter calls `responseMeta` with `errors: []` even after context
 * creation refused, so these come from the context's error, not from `errors`: the UTS bearer
 * gate's answer, the discovery challenge, and every final answer of a selected UTS browser session
 * (its own status, `no-store`, and `Retry-After` when it could not be checked).
 */
function contextRefusalMeta(
  contextError: TRPCError | null
): { status?: number; headers: Record<string, string> } | null {
  if (!(contextError instanceof UtsBrowserSessionRefusal)) {
    if (contextError?.cause instanceof SessionCheckUnavailableError) {
      return {
        status: 503,
        headers: { 'cache-control': 'no-store', ...sessionCheckResponseHeaders([contextError]) },
      };
    }
    return kiloApiUtsResponseMeta(contextError);
  }
  const headers: Record<string, string> = {};
  for (const name of KILO_API_UTS_REFUSAL_HEADERS) {
    const value = contextError.response.headers.get(name);
    if (value !== null) headers[name] = value;
  }
  return { status: contextError.response.status, headers };
}

/**
 * `httpBatchStreamLink` asks for `application/jsonl` and, on a non-2xx answer, reads
 * `res.json()`. tRPC 11.19 answers a JSONL request whose context creation refused with a
 * stream of per-call errors even though no procedure ran, so the stock client cannot read the
 * refusal. A request-level context refusal (`contextRefusalMeta`) has its status and headers
 * already set, and one standard error body is what the adapter sends for the same context failure
 * on a non-streaming request. Send that body through the router's own formatter and transformer,
 * and release the stream it replaces. Context creation is not run again. A successful JSONL
 * answer, and every other context refusal, keeps the adapter's stream.
 */
async function replaceJsonlContextRefusal(
  failure: ContextFailure | undefined,
  response: Response
): Promise<Response | null> {
  if (failure === undefined || failure.accept !== 'application/jsonl') return null;
  if (response.ok) return null;
  if (contextRefusalMeta(failure.error) === null) return null;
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
        // The adapter's `info` names the calls but not the raw HTTP method; the MCP invoke policy
        // needs both, and the method override decides whether a call may take that scope.
        const info =
          opts.info === undefined
            ? undefined
            : {
                ...opts.info,
                method: req.method,
                methodOverride: req.headers.get('x-http-method-override'),
              };
        const uts =
          orgPendingInteractionsUtsPolicy(req, opts.info) ??
          (await kiloApiUtsRequestPolicy(info, req.headers.get('authorization')));
        const ctx = await createTRPCContext({ ...opts, uts });
        if (ctx.credential === 'uts_session' && ctx.scopedUtsBrowserSession === true) {
          ctx.interactiveUtsBrowser = true;
        }
        return ctx;
      } catch (error) {
        if (error instanceof TRPCError) {
          contextFailures.push({ error, accept: opts.info.accept, type: opts.info.type });
        }
        throw error;
      }
    },
    // Context refusals set their own status and headers; any other error caused by an unchecked
    // browser session keeps its Retry-After.
    responseMeta: ({ errors, info }) =>
      contextRefusalMeta(contextFailures.at(-1)?.error ?? null) ?? {
        headers: {
          ...sessionCheckResponseHeaders(errors),
          ...sessionIngestResponseHeaders(errors),
          ...(info?.calls.some(call => PRIVATE_NO_STORE_PATHS.has(call.path)) && {
            'cache-control': 'private, no-store',
          }),
        },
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
