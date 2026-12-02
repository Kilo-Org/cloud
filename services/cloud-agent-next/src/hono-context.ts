import type { Env, ValidatedSessionAccess } from './types.js';
import type { CloudAgentAuthority } from '@kilocode/worker-utils/cloud-agent-authority';

export type HonoContext = {
  Bindings: Env;
  Variables: {
    cloudAgentAuthority?: CloudAgentAuthority;
    utsSessionReaderUserId?: string;
    utsEnvironmentBuildReadUserId?: string;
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
