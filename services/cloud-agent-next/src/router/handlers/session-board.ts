import { z } from 'zod';
import { agentBoardSchema } from '@kilocode/session-ingest-contracts';
import { protectedProcedure } from '../auth.js';
import { sessionIdSchema } from '../schemas.js';
import { requireCurrentSessionAccess } from '../../session-access.js';
import { expectedSessionOrganizationId } from '../../hosted-tenant.js';
import { readPassiveSession } from './passive-session-read.js';

export const getAgentBoard = protectedProcedure
  .input(z.object({ cloudAgentSessionId: sessionIdSchema }).strict())
  .output(agentBoardSchema.nullable())
  .query(async ({ input, ctx }) => {
    await requireCurrentSessionAccess({
      env: ctx.env,
      kiloUserId: ctx.userId,
      cloudAgentSessionId: input.cloudAgentSessionId,
      expectedOrganizationId: expectedSessionOrganizationId(ctx),
    });
    return readPassiveSession(ctx, input.cloudAgentSessionId, 'getAgentBoard', agentBoardSchema, {
      unavailable: 'Agent board is unavailable',
      temporarilyUnavailable: 'Agent board is temporarily unavailable',
    });
  });
