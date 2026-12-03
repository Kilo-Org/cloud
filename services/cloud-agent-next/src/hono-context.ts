import type { Env, ValidatedSessionAccess } from './types.js';
import type { CloudAgentAuthority } from '@kilocode/worker-utils/cloud-agent-authority';
import type { BotWorkGrant } from './bot-work-grant.js';

export type HonoContext = {
  Bindings: Env;
  Variables: {
    cloudAgentAuthority?: CloudAgentAuthority;
    botWorkGrant?: BotWorkGrant;
    utsSessionReaderUserId?: string;
    utsAllocationOffersUserId?: string;
    utsAllocationOffersOrganizationId?: string;
    utsSoleWorktreeDeleteUserId?: string;
    userId?: string;
    authToken?: string;
    botId?: string;
    validatedSessionAccess?: ValidatedSessionAccess;
    codeReviewBindingAction?: 'prepareSession' | 'updateSession';
    codeReviewBindingBypass?: true;
  };
};
