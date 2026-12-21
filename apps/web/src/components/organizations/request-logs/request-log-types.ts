import type { inferRouterOutputs } from '@trpc/server';
import type { RootRouter } from '@/routers/root-router';

type RequestLogsOutputs = inferRouterOutputs<RootRouter>['organizations']['requestLogs'];
export type RequestLogRow = RequestLogsOutputs['list'][number];
export type RequestLogDetails = RequestLogsOutputs['getDetails'];
