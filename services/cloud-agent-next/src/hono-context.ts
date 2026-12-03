import type { Env, ValidatedSessionAccess } from './types.js';
import type { CloudAgentAuthority } from '@kilocode/worker-utils/cloud-agent-authority';
import type { BotWorkGrant } from './bot-work-grant.js';

export type HonoContext = {
  Bindings: Env;
  Variables: {
    cloudAgentAuthority?: CloudAgentAuthority;
    botWorkGrant?: BotWorkGrant;
    utsSessionReaderUserId?: string;
    /** The token's organization, for a scoped read that named one. */
    utsSessionReaderOrganizationId?: string;
    utsWriteBearer?: string;
    utsAdmittedModelId?: string;
    utsEnvironmentBuildReadUserId?: string;
    utsAllocationOffersUserId?: string;
    utsAllocationOffersOrganizationId?: string;
    utsSoleWorktreeDeleteUserId?: string;
    utsSessionDeleteUserId?: string;
    utsHostedWorkspaceDeleteUserId?: string;
    userId?: string;
    authToken?: string;
    botId?: string;
    validatedSessionAccess?: ValidatedSessionAccess;
    codeReviewBindingAction?: 'prepareSession' | 'updateSession';
    codeReviewBindingBypass?: true;
  };
};
