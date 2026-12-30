import { type QueryClient } from '@tanstack/react-query';
import * as z from 'zod';

import { type useTRPC } from '@/lib/trpc';

type AgentProfilesTrpc = ReturnType<typeof useTRPC>['agentProfiles'];

// The tRPC query key is `[path, { input, type }]`, with an optional leading
// prefix segment. The meta segment at the tail carries the procedure input.
const agentsQueryInputSchema = z.object({
  input: z.object({ profileId: z.string().optional() }),
});

function agentsQueryProfileId(queryKey: readonly unknown[]): string | undefined | null {
  const meta = queryKey.at(-1);
  const parsed = agentsQueryInputSchema.safeParse(meta);
  return parsed.success ? parsed.data.input.profileId : null;
}

/**
 * Invalidate every `agentProfiles.agents` read, explicit or effective-default.
 * The default resolver may currently point at a mutated profile.
 */
export function invalidateAgentProfileAgents(
  queryClient: QueryClient,
  trpc: AgentProfilesTrpc,
  profileId: string
): void {
  void queryClient.invalidateQueries({
    ...trpc.agents.pathFilter(),
    predicate: query => {
      const queryProfileId = agentsQueryProfileId(query.queryKey);
      return queryProfileId === undefined || queryProfileId === profileId;
    },
  });
}

/**
 * Invalidate the omitted-`profileId` agents reads, which the server resolves to
 * each context's effective default profile. Explicit-profile reads stay
 * untouched, so a deleted profile's mounted screen is not refetched.
 */
export function invalidateEffectiveDefaultProfileAgents(
  queryClient: QueryClient,
  trpc: AgentProfilesTrpc
): void {
  void queryClient.invalidateQueries({
    ...trpc.agents.pathFilter(),
    predicate: query => agentsQueryProfileId(query.queryKey) === undefined,
  });
}
