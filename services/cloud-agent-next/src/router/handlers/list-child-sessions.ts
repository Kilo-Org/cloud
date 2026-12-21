import { TRPCError } from '@trpc/server';
import {
  cloudAgentListChildSessionsOutputSchema,
  cloudAgentListChildSessionsSessionSchema,
} from '@kilocode/session-ingest-contracts';
import { z } from 'zod';
import { listCloudAgentChildSessions } from '../../cloud-agent-child-management.js';
import { cloudAgentAuthorityProcedure } from '../auth.js';

export const listChildSessionsInput = z
  .object({
    limit: z.number().int().min(1).max(50).default(20),
    cursor: z.uuid().optional(),
    organizationId: z.string().min(1).optional(),
  })
  .strict();

export const listChildSessionsOutput = cloudAgentListChildSessionsOutputSchema
  .extend({
    sessions: z.array(cloudAgentListChildSessionsSessionSchema.strict()),
  })
  .strict();

export const listChildSessions = cloudAgentAuthorityProcedure
  .input(listChildSessionsInput)
  .output(listChildSessionsOutput)
  .query(async ({ input, ctx }) => {
    if (!ctx.cloudAgentAuthority) {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'Cloud Agent authority required',
      });
    }
    return listCloudAgentChildSessions({
      env: ctx.env,
      authority: ctx.cloudAgentAuthority,
      limit: input.limit,
      ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
    });
  });
