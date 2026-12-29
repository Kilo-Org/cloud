import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { captureException } from '@sentry/nextjs';
import {
  createTRPCContext,
  UtsBrowserSessionRefusal,
  type TRPCContext,
} from '@kilocode/web-shared/lib/trpc/init';
import { AuthContextError, KiloApiUtsRefusal } from '@kilocode/web-shared/lib/trpc/transport';
import type { KiloApiUtsRoute } from '@kilocode/web-shared/lib/user/kilo-api-bearer';
import { TRPCError } from '@trpc/server';
import { StepUpRequiredError } from '@kilocode/web-shared/lib/admin/privileged-access';
import { stepUpRefusalPayload } from '@kilocode/web-shared/lib/admin/step-up-guard';
import { getHTTPStatusCodeFromError } from '@trpc/server/http';
import { logTRPCError } from '@kilocode/web-shared/lib/trpc/error-utils';
import {
  SessionCheckUnavailableError,
  sessionCheckResponseHeaders,
} from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import type { ModelStatsLoadClient } from '@kilocode/web-shared/lib/model-stats/model-stats-cache';
import {
  legacyGatewaySsoRequiredRefusal,
  legacyGatewaySsoUnavailableRefusal,
} from '@kilocode/web-shared/lib/ai-gateway/handlers/gateway-bearer';

type ErrorResponse = { error: string; message?: string };

/**
 * Creates `handleTRPCRequest` for the router behind `createCaller`, so an app
 * only pulls in the routers its API routes call.
 */
export function createTRPCRouteHandler<TCaller>(
  createCaller: (ctx: TRPCContext) => TCaller,
  options?: {
    fromDb?: ModelStatsLoadClient;
    mapError?: (error: unknown) => NextResponse<ErrorResponse> | undefined;
  }
) {
  /**
   * Wraps a tRPC procedure call with standard error handling for Next.js API routes
   * @param request - The Next.js request object
   * @param handler - A function that receives the tRPC caller and returns the result
   * @param uts - The UTS route scope this REST route accepts, from route code only; absent, the
   *   route takes the legacy bearer only
   * @returns A NextResponse with either the result or an error
   */
  return async function handleTRPCRequest<TResult>(
    request: NextRequest,
    handler: (caller: TCaller) => Promise<TResult>,
    uts?: KiloApiUtsRoute
  ): Promise<NextResponse<ErrorResponse | TResult>> {
    let context: TRPCContext | undefined;
    try {
      context = await createTRPCContext({
        req: request,
        fromDb: options?.fromDb,
        ...(uts !== undefined && { uts }),
      });
      const caller = createCaller(context);

      const result = await handler(caller);
      return NextResponse.json(result);
    } catch (error) {
      const mapped = options?.mapError?.(error);
      if (mapped !== undefined) return mapped;
      if (
        error instanceof TRPCError &&
        context?.authViaToken === true &&
        context.userBearerFamily !== 'uts'
      ) {
        if (
          error.code === 'FORBIDDEN' &&
          error.message === 'This organization requires SSO sign-in'
        ) {
          return legacyGatewaySsoRequiredRefusal().authFailedResponse;
        }
        if (
          error.code === 'SERVICE_UNAVAILABLE' &&
          error.message === 'Organization SSO policy is unavailable'
        ) {
          return legacyGatewaySsoUnavailableRefusal().authFailedResponse;
        }
      }
      // A selected UTS browser session's final answer goes out as it is: its status, body,
      // `no-store` and Retry-After. It is no server error, so it is not logged.
      if (error instanceof UtsBrowserSessionRefusal) return error.response;
      if (error instanceof TRPCError) {
        // The UTS gate's answer goes out as it is, with its challenge and Retry-After.
        if (error.cause instanceof KiloApiUtsRefusal) return error.cause.response;
        if (error.cause instanceof SessionCheckUnavailableError) {
          return NextResponse.json(
            { error: error.message, message: error.message },
            {
              status: 503,
              headers: { 'cache-control': 'no-store', ...sessionCheckResponseHeaders([error]) },
            }
          );
        }
        if (error.cause instanceof StepUpRequiredError) {
          return NextResponse.json(
            {
              error: error.cause.code,
              message: error.cause.code,
              stepUp: stepUpRefusalPayload(error.cause),
            },
            { status: 403 }
          );
        }
        logTRPCError(error, {
          extra: {
            url: request.url,
            method: request.method,
          },
        });
        const statusCode = getHTTPStatusCodeFromError(error);
        const challenge =
          error.cause instanceof AuthContextError ? error.cause.challenge : undefined;
        return NextResponse.json(
          { error: error.message, message: error.message },
          {
            status: statusCode,
            ...(challenge !== undefined && {
              headers: { 'www-authenticate': challenge, 'cache-control': 'no-store' },
            }),
          }
        );
      } else {
        captureException(error);

        return NextResponse.json(
          {
            error: 'Internal Server Error',
            message: 'An error occurred while processing the request',
          },
          { status: 500 }
        );
      }
    }
  };
}
