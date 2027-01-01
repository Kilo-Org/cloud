import { type QueryClient, type QueryKey } from '@tanstack/react-query';
import { z } from 'zod';

import { type useTRPC } from '@/lib/trpc';

type AgentProfilesTrpc = ReturnType<typeof useTRPC>['agentProfiles'];

type AgentProfileAgentsQueryInput = {
  profileId?: string;
};

const agentProfileAgentsInputSchema = z.object({
  profileId: z.string().optional(),
});

const queryKeyRecordSchema = z.record(z.string(), z.unknown());

/**
 * The input carried by an `agentProfiles.agents` query key. tRPC stores it
 * under the nested args object; the mounted test harness keys it directly.
 * Matching a key without a readable input means treating its `profileId` as
 * omitted.
 */
function agentProfileAgentsQueryInput(queryKey: QueryKey): AgentProfileAgentsQueryInput | null {
  for (const part of queryKey) {
    const record = queryKeyRecordSchema.safeParse(part);
    if (record.success) {
      const hasInput = 'input' in record.data;
      // Parse only the nested input: sibling args fields such as `type` or a
      // null `organizationId` must not decide whether the profile id is read.
      const input = agentProfileAgentsInputSchema.safeParse(
        hasInput ? record.data.input : record.data
      );
      if (input.success) {
        return input.data;
      }
      if (hasInput) {
        return null;
      }
    }
  }
  return null;
}

/**
 * Invalidate the agents reads a profile change can affect. Every
 * omitted-`profileId` read resolves the effective default server-side, so any
 * profile or default change can alter it. An explicit-profile read is included
 * only when `profileId` names that profile: this keeps unrelated profiles'
 * cached agents fresh and, on delete, leaves the deleted profile's own screens
 * untouched (their only possible answer is NOT_FOUND).
 */
export function invalidateAgentProfileAgents(
  queryClient: QueryClient,
  trpc: AgentProfilesTrpc,
  { profileId }: { profileId?: string } = {}
): void {
  void queryClient.invalidateQueries({
    ...trpc.agents.pathFilter(),
    predicate: query => {
      const queryProfileId = agentProfileAgentsQueryInput(query.queryKey)?.profileId;
      if (queryProfileId === undefined) {
        return true;
      }
      return profileId !== undefined && queryProfileId === profileId;
    },
  });
}
