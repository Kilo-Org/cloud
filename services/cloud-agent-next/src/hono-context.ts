import type { Env, ValidatedSessionAccess } from './types.js';
import type { CloudAgentAuthority } from '@kilocode/worker-utils/cloud-agent-authority';
import type { PersonalRuntimeControlAuthority } from './personal-runtime-control.js';

export type HonoContext = {
  Bindings: Env;
  Variables: {
    cloudAgentAuthority?: CloudAgentAuthority;
    utsSessionReaderUserId?: string;
    /** The token's organization, for a scoped read that named one. */
    utsSessionReaderOrganizationId?: string;
    utsWriteBearer?: string;
    utsAdmittedModelId?: string;
    utsEnvironmentBuildReadUserId?: string;
    utsAllocationOffersUserId?: string;
    utsAllocationOffersOrganizationId?: string;
    utsSoleWorktreeDeleteUserId?: string;
    personalRuntimeControl?: PersonalRuntimeControlAuthority;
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
