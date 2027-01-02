import type { Page, Request, Route } from '@playwright/test';

export type RpcResult =
  | { result: { data: unknown } }
  | { error: { message: string; code: number; data: { code: string; httpStatus: number } } };

export function rpcSuccess(data: unknown): RpcResult {
  return { result: { data } };
}

export function rpcFailure(
  message: string,
  options: { code: string; httpStatus: number; jsonRpcCode?: number }
): RpcResult {
  return {
    error: {
      message,
      code: options.jsonRpcCode ?? -32603,
      data: { code: options.code, httpStatus: options.httpStatus },
    },
  };
}

export const staticTrpcResults = {
  'cliSessionsV2.recentRepositories': rpcSuccess({ repositories: [] }),
  'activeSessions.list': rpcSuccess({ sessions: [] }),
  'activeSessions.createWebTicket': rpcSuccess({ token: 'controlled-web-ticket' }),
  'kiloPass.getSidebarPromoEligibility': rpcSuccess({ showPromoBanner: false }),
  'cloudAgentNext.getPreviewOptions': rpcSuccess({ enabled: false }),
  'cloudAgentNext.listWorkspaceArtifacts': rpcSuccess({ revision: 0, entries: [] }),
  'cloudAgentNext.listPreviewServices': rpcSuccess({ status: 'running', services: [] }),
  'cloudAgentNextFeedback.list': rpcSuccess([]),
} as const satisfies Record<string, RpcResult>;

export type StaticTrpcProcedure = keyof typeof staticTrpcResults;
export type TrpcDefaultMatcher = StaticTrpcProcedure | `*.${StaticTrpcProcedure}`;

export interface TrpcRouteContext<Args> {
  procedure: string;
  args: Args;
  request: Request;
  route: Route;
  fetchUpstream: () => Promise<RpcResult>;
}

export interface MockTrpcRouteOptions<Args> {
  handler: (
    context: TrpcRouteContext<Args>
  ) => RpcResult | undefined | Promise<RpcResult | undefined>;
  defaults?: readonly TrpcDefaultMatcher[];
  onUpstreamError?: (
    context: TrpcRouteContext<Args>,
    error: unknown
  ) => RpcResult | Promise<RpcResult>;
}

export async function mockTrpcRoute<Args = Record<string, unknown>>(
  page: Page,
  options: MockTrpcRouteOptions<Args>
) {
  const defaults = [...(options.defaults ?? [])];
  await page.route('**/api/trpc/**', async route => {
    const request = route.request();
    const url = new URL(request.url());
    const procedures = url.pathname.split('/api/trpc/')[1].split(',');
    const batch = url.searchParams.get('batch') === '1';
    const input =
      request.method() === 'GET'
        ? JSON.parse(url.searchParams.get('input') ?? '{}')
        : request.postDataJSON();
    const results = await Promise.all(
      procedures.map(async (procedure, index) => {
        const args = ((batch ? input?.[index] : input) ?? {}) as Args;
        const fetchUpstream = async (): Promise<RpcResult> => {
          try {
            const upstream = new URL(`/api/trpc/${procedure}`, url.origin);
            if (request.method() === 'GET') {
              upstream.searchParams.set('input', JSON.stringify(args));
            }
            const response = await route.fetch({
              url: upstream.toString(),
              ...(request.method() === 'POST' ? { postData: JSON.stringify(args) } : {}),
            });
            return (await response.json()) as RpcResult;
          } catch (error) {
            if (!options.onUpstreamError) throw error;
            return options.onUpstreamError(context, error);
          }
        };
        const context: TrpcRouteContext<Args> = {
          procedure,
          args,
          request,
          route,
          fetchUpstream,
        };
        const handled = await options.handler(context);
        if (handled !== undefined) return handled;
        const defaultResult = matchStaticResult(procedure, defaults);
        if (defaultResult) return defaultResult;
        return fetchUpstream();
      })
    );
    await route.fulfill({ json: batch ? results : results[0] });
  });
}

function matchStaticResult(procedure: string, matchers: readonly TrpcDefaultMatcher[]) {
  for (const matcher of matchers) {
    if (matcher.startsWith('*.')) {
      const name = matcher.slice(2) as StaticTrpcProcedure;
      if (procedure.endsWith(name)) return staticTrpcResults[name];
    } else if (procedure === matcher) {
      return staticTrpcResults[matcher as StaticTrpcProcedure];
    }
  }
  return undefined;
}
