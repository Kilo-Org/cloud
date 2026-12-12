/**
 * The request's Hono execution context, or undefined outside one (the way unit tests call the
 * routes). A missing context only costs the `waitUntil` keep-alive for a background renewal or
 * bundle revalidation; it never changes which credential or secret a read returns.
 */
export { honoExecutionCtx as requestContext } from '@kilocode/worker-utils/sts-sender';
