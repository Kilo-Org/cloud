import type { z } from 'zod';
import { sessionResumeHref } from '@/lib/cloud-agent/session-resume-target';
import type {
  organizationPrepareSessionNextSchema,
  personalPrepareSessionNextSchema,
} from '@/routers/cloud-agent-next-schemas';

type PersonalSessionInput = z.input<typeof personalPrepareSessionNextSchema>;
type OrganizationSessionInput = z.input<typeof organizationPrepareSessionNextSchema>;

type OwnerScopedSessionCaller = {
  cloudAgentNext: {
    prepareSession: (input: PersonalSessionInput) => Promise<{ kiloSessionId: string }>;
  };
  organizations: {
    cloudAgentNext: {
      prepareSession: (input: OrganizationSessionInput) => Promise<{ kiloSessionId: string }>;
    };
  };
};

/**
 * Prepares a cloud agent session in the owner's scope and returns the chat URL
 * that opens it.
 */
export async function launchOwnerScopedSession({
  caller,
  sessionInput,
  organizationId,
}: {
  caller: OwnerScopedSessionCaller;
  sessionInput: PersonalSessionInput;
  organizationId: string | null | undefined;
}): Promise<string> {
  const session = organizationId
    ? await caller.organizations.cloudAgentNext.prepareSession({
        ...sessionInput,
        organizationId,
      })
    : await caller.cloudAgentNext.prepareSession(sessionInput);

  return sessionResumeHref(
    { session_id: session.kiloSessionId, organization_id: organizationId ?? null },
    null
  );
}
