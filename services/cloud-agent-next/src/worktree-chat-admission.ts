import {
  createRuntimeAuthorizationForAdmission,
  type RuntimeAuthorization,
} from '@kilocode/worker-utils/runtime-authorization';
import type {
  RuntimeEnvironment,
  RuntimeTokenAudienceMode,
  RuntimeTokens,
} from '@kilocode/worker-utils/runtime-authorization-contract';

/**
 * The verified browser admission of one worktree chat create. It carries no credential: the
 * account, its current pepper and the proved organization stay inside this closure, and only the
 * exact handler can seal the destination runtime authority from them. There is never a bearer to
 * replay against another procedure.
 */
export type WorktreeChatAdmission = {
  readonly kind: 'worktree-chat-browser';
  readonly userId: string;
  readonly organizationId: string | null;
  sealRuntimeAuthorization(input: {
    secret: string;
    connectionString: string;
    resourceId: string;
    organizationId?: string;
    environment: RuntimeEnvironment;
    lifetimeMs?: number;
    audienceMode?: RuntimeTokenAudienceMode;
    now?: Date;
  }): Promise<{ authorization: RuntimeAuthorization; tokens: RuntimeTokens; expiresAt: string }>;
};

export function createWorktreeChatAdmission(input: {
  userId: string;
  pepper: string | null;
  organizationId: string | null;
}): WorktreeChatAdmission {
  return {
    kind: 'worktree-chat-browser',
    userId: input.userId,
    organizationId: input.organizationId,
    async sealRuntimeAuthorization(seal) {
      return await createRuntimeAuthorizationForAdmission({
        secret: seal.secret,
        connectionString: seal.connectionString,
        resourceKind: 'cloud-agent-next',
        resourceId: seal.resourceId,
        organizationId: seal.organizationId,
        environment: seal.environment,
        lifetimeMs: seal.lifetimeMs,
        audienceMode: seal.audienceMode,
        now: seal.now,
        admission: {
          userId: input.userId,
          pepper: input.pepper,
          ...(input.organizationId === null ? {} : { organizationId: input.organizationId }),
          tokenSource: 'cloud-agent',
        },
      });
    },
  };
}
