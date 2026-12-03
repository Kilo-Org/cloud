import type { Env, ValidatedSessionAccess } from './types.js';
import type { CloudAgentAuthority } from '@kilocode/worker-utils/cloud-agent-authority';
import type { BotWorkGrant } from './bot-work-grant.js';
import type { PersonalRuntimeControlAuthority } from './personal-runtime-control.js';
import type { HostedTenant } from './hosted-tenant.js';

export type HonoContext = {
  Bindings: Env;
  Variables: {
    cloudAgentAuthority?: CloudAgentAuthority;
    botWorkGrant?: BotWorkGrant;
    utsSessionReaderUserId?: string;
    /** The token's organization, for a scoped read that named one. */
    utsSessionReaderOrganizationId?: string;
    utsWriteBearer?: string;
    utsPrepareBearer?: string;
    utsAdmittedModelId?: string;
    utsEnvironmentBuildReadUserId?: string;
    utsAllocationOffersUserId?: string;
    utsAllocationOffersOrganizationId?: string;
    utsSoleWorktreeDeleteUserId?: string;
    /** Set only for a Worktree chat create admitted from the exact browser scope; the verified
     * organization is `null` for a personal create. */
    utsWorktreeChatUserId?: string;
    utsWorktreeChatOrganizationId?: string | null;
    personalRuntimeControl?: PersonalRuntimeControlAuthority;
    utsSessionDeleteUserId?: string;
    utsHostedWorkspaceDeleteUserId?: string;
    userId?: string;
    authToken?: string;
    /** The organization a verified legacy Kilo bearer is bound to; absent for a personal one. */
    legacyTokenOrganizationId?: string;
    botId?: string;
    /** Set only for a hosted CLI token; handlers enforce it against inputs and resources. */
    hostedTenant?: HostedTenant;
    validatedSessionAccess?: ValidatedSessionAccess;
    codeReviewBindingAction?: 'prepareSession' | 'updateSession';
    codeReviewBindingBypass?: true;
  };
};
