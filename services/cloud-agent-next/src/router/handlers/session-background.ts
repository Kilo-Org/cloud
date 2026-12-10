import { z } from 'zod';
import { backgroundActivityInventorySchema } from '@kilocode/session-ingest-contracts';
import { protectedProcedure } from '../auth.js';
import { sessionIdSchema } from '../schemas.js';
import { requireCurrentSessionAccess } from '../../session-access.js';
import { expectedSessionOrganizationId } from '../../hosted-tenant.js';
import { readPassiveSession } from './passive-session-read.js';

export const getBackgroundActivity = protectedProcedure
  .input(z.object({ cloudAgentSessionId: sessionIdSchema }).strict())
  .output(backgroundActivityInventorySchema.nullable())
  .query(async ({ input, ctx }) => {
    await requireCurrentSessionAccess({
      env: ctx.env,
      kiloUserId: ctx.userId,
      cloudAgentSessionId: input.cloudAgentSessionId,
      expectedOrganizationId: expectedSessionOrganizationId(ctx),
    });
    return readPassiveSession(
      ctx,
      input.cloudAgentSessionId,
      'getBackgroundActivity',
      backgroundActivityInventorySchema,
      {
        unavailable: 'Background activity status is unavailable',
        temporarilyUnavailable: 'Background activity status is temporarily unavailable',
      }
    );
  });
