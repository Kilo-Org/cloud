import { z } from 'zod';

/**
 * A chat stream ticket request that got no HTTP answer. A refusal the route sent
 * is already in its own request log; only the client can report this case.
 */
export const chatStreamTicketFailureSchema = z.strictObject({
  code: z.literal('request_failed'),
});

export type ChatStreamTicketFailureCode = z.infer<typeof chatStreamTicketFailureSchema>['code'];
